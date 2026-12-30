import fs from 'node:fs';
import { createInterface } from 'node:readline';

function asyncResultLine(line, callId) {
  if (!callId || !line.includes(callId)) return null;
  try {
    const row = JSON.parse(line), p = row.payload;
    if (row.type !== 'response_item' || p?.type !== 'function_call_output' || p.call_id !== callId) return null;
    const output = Array.isArray(p.output) ? p.output.find(item => item.type === 'input_text')?.text : p.output;
    if (typeof output !== 'string') return null;
    if (/^failed to parse function arguments:/i.test(output.trim())) return { accepted: false };
    const result = JSON.parse(output);
    return typeof result?.accepted === 'boolean' ? { accepted: result.accepted } : null;
  } catch { return null; }
}

export function asyncQuestionResult(text, callId) {
  for (const line of text.split('\n')) {
    const result = asyncResultLine(line, callId);
    if (result) return result;
  }
  return null;
}

export async function readAsyncQuestionResult(file, callId) {
  if (!file || !callId) return null;
  const stream = fs.createReadStream(file);
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      const result = asyncResultLine(line, callId);
      if (result) return result;
    }
  } catch {} finally { stream.destroy(); }
  return null;
}

export function cliQuestionResult(text, callId, turnId) {
  let cancelled = false;
  for (const line of text.split('\n')) {
    if (!line.includes(callId) && !line.includes(turnId)) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch { continue; }
    const p = row?.payload;
    if (row?.type === 'response_item' && p?.type === 'function_call_output' && p.call_id === callId) {
      const output = Array.isArray(p.output) ? p.output.find(x => x.type === 'input_text')?.text : p.output;
      try {
        const answers = JSON.parse(output)?.answers;
        if (answers && typeof answers === 'object') return { answers };
      } catch {}
      return { cancelled: true };
    }
    if (row?.type === 'event_msg' && p?.turn_id === turnId && ['task_complete', 'turn_aborted'].includes(p.type))
      cancelled = true;
  }
  return cancelled ? { cancelled: true } : null;
}

export function readCliQuestionResult(file, callId, turnId) {
  if (!file) return null;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size, length = Math.min(size, 2 * 1024 * 1024);
      const buffer = Buffer.alloc(length);
      const read = fs.readSync(fd, buffer, 0, length, size - length);
      return cliQuestionResult(buffer.toString('utf8', 0, read), callId, turnId);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

// One watcher per accepted App call, starting at its pre-tool transcript offset.
// Turn completion alone still permits a delayed answer. Close the reminder only
// after a normal user message AND a turn boundary, or an explicit interruption.
export function watchAsyncQuestion(callId, count, turnId) {
  const answered = new Set();
  let partial = '', accepted = false, continued = false, ended = false, aborted = false;
  return chunk => {
    const lines = (partial + chunk).split('\n');
    partial = lines.pop().slice(-2 * 1024 * 1024);
    for (const line of lines) {
      if (!accepted) {
        accepted = asyncResultLine(line, callId)?.accepted === true;
        continue;
      }
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const p = row?.payload;
      if (row?.type === 'event_msg') {
        if (p?.type === 'task_started' && p.turn_id && p.turn_id !== turnId) ended = true;
        if (!turnId || !p?.turn_id || p.turn_id === turnId) {
          if (p?.type === 'task_complete') ended = true;
          if (p?.type === 'turn_aborted') aborted = true;
        }
        continue;
      }
      if (row?.type !== 'response_item' || p?.type !== 'message' || p.role !== 'user' || !Array.isArray(p.content)) continue;
      const text = p.content.filter(x => x?.type === 'input_text' || x?.type === 'text').map(x => x.text || '').join('\n').trim();
      const match = /^<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>$/.exec(text);
      if (!match) {
        // Hook feedback, environment context and injected instructions are not user choices.
        if (text && !/^(?:<|# AGENTS\.md instructions)/.test(text)) continued = true;
        continue;
      }
      let replies;
      try { replies = JSON.parse(match[1]); } catch { continue; }
      for (const r of Array.isArray(replies) ? replies : [replies]) {
        try {
          const id = JSON.parse(r.questionItemId);
          if (Array.isArray(id) && id[0] === 'request_user_input_async' && id[1] === callId &&
              Number.isInteger(id[2]) && id[2] >= 0 && id[2] < count && typeof r.answer === 'string') answered.add(id[2]);
        } catch {}
      }
    }
    if (answered.size === count) return { reason: 'terminal' };
    if (aborted || (ended && continued && !answered.size)) return { reason: 'moved_on' };
    return null;
  };
}
