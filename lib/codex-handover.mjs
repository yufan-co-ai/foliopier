// A web answer to a question Codex is still waiting on, when no live connection to Codex exists. The ChatGPT App keeps its
// Codex process to itself, so nothing outside can send to it. But Codex runs FolioPier AI's hooks during the turn, and a turn
// that waits keeps calling a tool (its timer). So the server puts the answer in a file, the hook (bin/agent-state.mjs) that
// runs after the next tool call, or when the turn is about to stop, takes it and gives it to Codex, and Codex's own
// conversation log proves that it arrived.
//
// One file per answer: state/codex-answers/<session>.<prompt>.<delivery>.json. The hook claims it by renaming it to .taken, so it
// is handed over at most once; the server takes it back by deleting it, which works only while it is unclaimed. The delivery id
// in the name means that a hook which has just read one answer can never claim the one that replaced it. The folder exists only
// while an answer waits, so the hook command can tell without starting node.
// Below, `a` names one such answer: { session, id (of the prompt), clientId (of the delivery) }.
//
// Also loaded by the hook, which must stay quick: node's own modules and the small log reader only.
import fs from 'node:fs';
import path from 'node:path';
import { asyncQuestionResult } from './codex-question-result.mjs';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const PROMPT = /^p[0-9a-f]{10}$/;
// Codex cuts the middle out of hook output above 2,500 tokens, counted as four bytes each
export const TEXT_LIMIT = 9_000;
const CHUNK = 1024 * 1024;
const RECEIPT_MS = 60_000;
const STALL_MS = 25_000;

export const handoverDir = home => path.join(home, 'state', 'codex-answers');
export const answerKey = a => `${a.session}.${a.id}.${a.clientId}`;
const fileOf = (home, a, ext) => {
  if (!UUID.test(a.session) || !PROMPT.test(a.id) || !UUID.test(a.clientId)) throw Error('not an answer to a prompt');
  return path.join(handoverDir(home), `${answerKey(a)}.${ext}`);
};
const removeIfEmpty = home => { try { fs.rmdirSync(handoverDir(home)); } catch {} };

// ---------- the server's side ----------
export function offerAnswer(home, answer) {
  const file = fileOf(home, answer, 'json');
  fs.mkdirSync(handoverDir(home), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(answer), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
// true: the answer was still unclaimed, and nobody can take it any more
export function withdrawAnswer(home, a) {
  try { fs.unlinkSync(fileOf(home, a, 'json')); } catch { return false; }
  removeIfEmpty(home);
  return true;
}
export function answerState(home, a) {
  if (fs.existsSync(fileOf(home, a, 'json'))) return 'waiting';
  return fs.existsSync(fileOf(home, a, 'taken')) ? 'taken' : null;
}
export function forgetAnswer(home, a) {
  for (const ext of ['json', 'taken']) fs.rmSync(fileOf(home, a, ext), { force: true });
  removeIfEmpty(home);
}
// At start-up: files no open prompt stands behind (keep: their answerKey)
export function sweepAnswers(home, keep) {
  let names; try { names = fs.readdirSync(handoverDir(home)); } catch { return; }
  for (const name of names) if (!/\.(json|taken)$/.test(name) || !keep.has(name.replace(/\.\w+$/, ''))) fs.rmSync(path.join(handoverDir(home), name), { force: true });
  removeIfEmpty(home);
}

const short = s => { const line = String(s).replace(/\s+/g, ' ').trim(); return line.length > 300 ? line.slice(0, 299) + '…' : line; };
const marker = clientId => `[FolioPier AI answer ${clientId}]`;
// What Codex reads. The delivery id stands first: the log is searched for it, and the start survives any cut
export function answerText(clientId, questions, strings) {
  const many = questions.length > 1;
  return [`${marker(clientId)} The user has just answered your open request_user_input_async question on the FolioPier AI page. This is the choice of the user, given there instead of on the card in Codex. The question is settled: stop waiting for it, do not ask it again, and carry on with this answer.`,
    ...questions.map((q, i) => `Question${many ? ' ' + (i + 1) : ''}: ${short(q.question)}\nAnswer${many ? ' ' + (i + 1) : ''}: ${strings[i]}`)].join('\n\n');
}

// ---------- the hook's side ----------
// The text to hand over now, or null. Never throws
export function takeAnswer(home, input) {
  try {
    const session = input?.session_id;
    if (typeof session !== 'string' || !UUID.test(session) || input.agent_id) return null; // a helper's tool call is not the turn that asked
    const dir = handoverDir(home);
    for (const name of fs.readdirSync(dir).sort()) {
      if (!name.startsWith(session + '.') || !name.endsWith('.json')) continue;
      const file = path.join(dir, name);
      try {
        const x = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (x?.session !== session || `${answerKey(x)}.json` !== name || typeof x.text !== 'string' || !x.text) continue;
        if (!x.turnId || x.turnId !== input.turn_id) continue; // only the turn that asked
        if (answeredInCodex(x)) continue; // the server sees it too, and takes this one back
        fs.renameSync(file, file.replace(/json$/, 'taken')); // fails if another hook, or the server, was quicker
        return x.text;
      } catch {}
    }
  } catch {}
  return null;
}
// Everything Codex logged since the user answered on the page. Throws when that cannot be read: then nothing is handed over
function answeredInCodex({ log, offset, callId }) {
  const fd = fs.openSync(log, 'r');
  try {
    const size = fs.fstatSync(fd).size, buf = Buffer.alloc(CHUNK);
    if (!callId || !Number.isInteger(offset) || offset > size) throw Error('not the log this answer was checked against');
    let parts = [];
    for (let position = offset, n; position < size && (n = fs.readSync(fd, buf, 0, CHUNK, position)); position += n) {
      let from = 0;
      for (let at; (at = buf.subarray(0, n).indexOf(10, from)) >= 0; from = at + 1) {
        if (nativeReplies(Buffer.concat([...parts, buf.subarray(from, at)]), callId).length) return true;
        parts = [];
      }
      if (from < n) parts.push(Buffer.from(buf.subarray(from, n)));
    }
    return false;
  } finally { fs.closeSync(fd); }
}

// ---------- Codex's conversation log ----------
// Kind of a record, from the start of its line: most lines are large and none of our business
function kindOf(line) {
  const m = /"type":"(\w+)","payload":\{"type":"(\w+)"/.exec(line.subarray(0, 400).toString('latin1'));
  return m ? `${m[1]}/${m[2]}` : '';
}
const payloadOf = line => { try { return JSON.parse(line.toString('utf8')).payload || {}; } catch { return {}; } };
const textOf = p => (Array.isArray(p.content) ? p.content : []).filter(x => x?.type === 'input_text' || x?.type === 'text').map(x => x.text || '').join('\n').trim();
// Which parts of the question this record answers, when it is the reply Codex's own card sends
function nativeReplies(line, callId) {
  if (!line.includes('send_user_message_question_reply') || !line.includes(callId)) return [];
  let row; try { row = JSON.parse(line); } catch { return []; }
  if (row?.type !== 'response_item' || row.payload?.type !== 'message' || row.payload.role !== 'user') return [];
  const m = /^<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>$/.exec(textOf(row.payload));
  if (!m) return [];
  try {
    return [].concat(JSON.parse(m[1])).flatMap(r => {
      try { const id = JSON.parse(r.questionItemId); return id[0] === 'request_user_input_async' && id[1] === callId && Number.isInteger(id[2]) && typeof r.answer === 'string' ? [id[2]] : []; } catch { return []; }
    });
  } catch { return []; }
}
const ENDS = ['event_msg/task_complete', 'event_msg/turn_aborted'];

async function readAt(handle, buf, position) {
  let done = 0;
  while (done < buf.length) {
    const { bytesRead } = await handle.read(buf, done, buf.length - done, position + done);
    if (!bytesRead) break;
    done += bytesRead;
  }
  return buf.subarray(0, done);
}

// Where a question stands, read backwards from the end of the log (a log can be close to a gigabyte, the turn that waits is at
// its end). → { turnId, asked, ended, replies, offset } (asked: the questions as Codex asked them; offset: the end of the last
// whole line), or null when the log does not show that Codex accepted the question
export async function readQuestion(file, { callId, count }) {
  let handle; try { handle = await fs.promises.open(file, 'r'); } catch { return null; }
  try {
    let position = (await handle.stat()).size, tail = [], offset = null, accepted = false, turnId = null, asked = null;
    const replies = new Set(), finished = [], later = [];
    const see = line => { // → true once the start of the question's turn is found
      const kind = kindOf(line);
      if (kind === 'event_msg/task_started') {
        const id = payloadOf(line).turn_id || null;
        if (accepted) { turnId = id; return true; }
        later.push(id);
      } else if (accepted) {
        if (!asked && kind === 'response_item/function_call' && line.includes(callId)) {
          const call = payloadOf(line);
          if (call.call_id === callId && call.name === 'request_user_input_async') try { asked = JSON.parse(call.arguments).questions; } catch {}
        }
        return false;
      }
      else if (ENDS.includes(kind)) finished.push(payloadOf(line).turn_id || null);
      else if (kind === 'response_item/function_call_output' && line.includes(callId)) {
        const result = asyncQuestionResult(line.toString('utf8'), callId);
        if (result && !result.accepted) return null;
        accepted = Boolean(result);
      } else if (kind === 'response_item/message') for (const i of nativeReplies(line, callId)) if (i >= 0 && i < count) replies.add(i);
      return false;
    };
    let state = false;
    while (position > 0 && state === false) {
      const buf = await readAt(handle, Buffer.alloc(Math.min(CHUNK, position)), position - Math.min(CHUNK, position));
      position -= Math.min(CHUNK, position);
      let to = buf.length;
      while (to > 0 && state === false) {
        const at = buf.lastIndexOf(10, to - 1);
        if (at < 0) break;
        if (offset === null) offset = position + at + 1; // what follows is still being written
        else { const line = Buffer.concat([buf.subarray(at + 1, to), ...tail]); if (line.length) state = see(line); }
        tail = []; to = at;
      }
      if (state === false && to > 0) tail.unshift(buf.subarray(0, to));
    }
    if (state === false && offset !== null && tail.length) state = see(Buffer.concat(tail));
    if (state === null || !accepted) return null;
    const ended = later.some(id => !turnId || id !== turnId) || finished.some(id => !turnId || !id || id === turnId);
    return { turnId, asked, ended, replies: replies.size, offset };
  } catch { return null; } finally { await handle.close().catch(() => {}); }
}

// Follows each handed-over answer in the log, from where the log ended when the user answered.
// look(prompt) → 'received'   Codex has it
//                'native'     answered on Codex's own card
//                'partial'    some parts answered there; ours still unclaimed
//                'ended'      the turn is over and never saw it
//                'waiting' | 'stalled' (Codex keeps calling tools and no hook of ours comes) | 'taken'
//                'uncertain'  claimed by the hook, but no trace of it in the log
//                'lost'       no file, though it was never claimed
export class HandoverWatch {
  constructor(home, { now = Date.now } = {}) { this.home = home; this.now = now; this.seen = new Map(); }

  async look(p) {
    const d = p.nativeDelivery;
    let s = this.seen.get(p.id);
    if (s?.clientId !== d.clientId) this.seen.set(p.id, s = { clientId: d.clientId, position: d.offset, parts: [], replies: new Set(), calls: 0, received: false, ended: false, takenAt: 0 });
    await this.read(s, d, p).catch(() => {}); // unreadable now: what is known so far still counts
    const file = answerState(this.home, { session: p.session, id: p.id, clientId: d.clientId });
    if (file === 'waiting') s.received = false; // the marker was only quoted: nobody has been given the answer yet
    if (s.received) return this.done(p, 'received');
    if (s.replies.size >= p.questions.length) return this.done(p, 'native');
    if (s.ended) return this.done(p, 'ended');
    if (file === 'waiting') {
      if (s.replies.size) return this.done(p, 'partial');
      return s.calls >= 3 && this.now() - d.at >= STALL_MS ? 'stalled' : 'waiting';
    }
    if (d.state === 'uncertain') return 'uncertain';
    if (!file) return this.done(p, 'lost');
    s.takenAt ||= this.now();
    return this.now() - s.takenAt >= RECEIPT_MS ? 'uncertain' : 'taken';
  }
  done(p, state) { this.seen.delete(p.id); return state; }

  async read(s, d, p) {
    const handle = await fs.promises.open(d.log, 'r');
    try {
      const { size } = await handle.stat();
      while (s.position < size) {
        const buf = await readAt(handle, Buffer.alloc(Math.min(CHUNK, size - s.position)), s.position);
        if (!buf.length) break;
        let from = 0;
        for (let at; (at = buf.indexOf(10, from)) >= 0; from = at + 1) {
          this.line(s, d, p, s.parts.length ? Buffer.concat([...s.parts, buf.subarray(from, at)]) : buf.subarray(from, at));
          s.parts = [];
        }
        if (from < buf.length) s.parts.push(buf.subarray(from)); // a line still being written: its rest is read next time
        s.position += buf.length;
      }
    } finally { await handle.close(); }
  }

  line(s, d, p, line) {
    const kind = kindOf(line);
    if (kind === 'response_item/message') {
      if (!s.ended && line.includes(marker(d.clientId))) {
        const m = payloadOf(line);
        if ((m.role === 'developer' || m.role === 'user') && textOf(m).includes(marker(d.clientId))) s.received = true;
      }
      for (const i of nativeReplies(line, p.native.callId)) if (i >= 0 && i < p.questions.length) s.replies.add(i);
    } else if (ENDS.includes(kind)) {
      const id = payloadOf(line).turn_id;
      if (!d.turnId || !id || id === d.turnId) s.ended = true;
    } else if (kind === 'event_msg/task_started') {
      if (payloadOf(line).turn_id !== d.turnId) s.ended = true;
    } else if (/^response_item\/\w+_call_output$/.test(kind)) s.calls++;
  }
}
