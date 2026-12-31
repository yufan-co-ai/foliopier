// A web answer to a question Codex is waiting on, handed over by FolioPier AI's own Codex hook (lib/codex-handover.mjs).
// No desktop socket exists here: that is how the ChatGPT App runs Codex now.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const skip = process.platform === 'win32' && 'the hand-over needs a POSIX shell';
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const sid = '33333333-3333-4333-8333-333333333333';
const client = '44444444-4444-4444-8444-444444444444', client2 = '66666666-6666-4666-8666-666666666666';
const temp = (t, name) => {
  const dir = fs.mkdtempSync(path.join(process.platform === 'darwin' ? '/tmp' : os.tmpdir(), name));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const row = (type, payload) => JSON.stringify({ timestamp: '2026-12-31T00:00:00.000Z', type, payload }) + '\n';
const started = turn => row('event_msg', { type: 'task_started', turn_id: turn });
const finished = turn => row('event_msg', { type: 'task_complete', turn_id: turn });
const output = (call, text = 'ok') => row('response_item', { type: 'function_call_output', call_id: call, output: text });
const accepted = call => output(call, '{"accepted":true}');
const asks = (call, questions = [{ title: 'Which colour?', options: ['teal', 'plum'] }]) => row('response_item', { type: 'function_call', name: 'request_user_input_async', arguments: JSON.stringify({ questions }), call_id: call });
const message = (role, text) => row('response_item', { type: 'message', role, content: [{ type: 'input_text', text }] });
const nativeReply = (call, answers) => message('user', '<send_user_message_question_reply>\n' + JSON.stringify(answers.map((answer, i) =>
  ({ questionItemId: JSON.stringify(['request_user_input_async', call, i]), question: 'Which colour?', answer }))) + '\n</send_user_message_question_reply>');

const handover = () => import('../lib/codex-handover.mjs');
const named = { session: sid, id: 'p1234567890', clientId: client };
const offer = (home, extra = {}) => {
  const log = path.join(home, 'offer.jsonl');
  if (!extra.log) fs.writeFileSync(log, started('turn-1') + accepted('call_a'));
  return { ...named, callId: 'call_a', turnId: 'turn-1', text: `[FolioPier AI answer ${extra.clientId || client}] teal`, log, offset: 0, at: 1, ...extra };
};

test('the hook hands an answer over once, only to the waiting turn of its own conversation', { skip }, async t => {
  const { offerAnswer, takeAnswer, withdrawAnswer, answerState, forgetAnswer, handoverDir } = await handover();
  const home = temp(t, 'md-ho-');
  const input = { session_id: sid, turn_id: 'turn-1', hook_event_name: 'PostToolUse' };
  assert.equal(takeAnswer(home, input), null, 'nothing waits');
  offerAnswer(home, offer(home));
  assert.equal(fs.statSync(path.join(handoverDir(home), `${sid}.p1234567890.${client}.json`)).mode & 0o077, 0, 'private to the user');
  for (const other of [{ ...input, session_id: '55555555-5555-4555-8555-555555555555' }, { ...input, turn_id: 'turn-2' }, { ...input, turn_id: undefined },
    { ...input, agent_id: 'helper-1' }, { ...input, session_id: '../' + sid }, {}, null])
    assert.equal(takeAnswer(home, other), null, JSON.stringify(other));
  assert.equal(answerState(home, named), 'waiting');
  assert.match(takeAnswer(home, input), /teal/);
  assert.equal(answerState(home, named), 'taken');
  assert.equal(takeAnswer(home, input), null, 'never twice');
  assert.equal(withdrawAnswer(home, named), false, 'too late to take back');
  forgetAnswer(home, named);
  assert.equal(fs.existsSync(handoverDir(home)), false, 'no folder means nothing waits');

  offerAnswer(home, offer(home, { turnId: null }));
  assert.equal(takeAnswer(home, input), null, 'whose turn it is must be known');
  assert.equal(withdrawAnswer(home, named), true);
  assert.equal(takeAnswer(home, input), null);
  assert.equal(fs.existsSync(handoverDir(home)), false);

  // two questions of one conversation: one per tool call
  offerAnswer(home, offer(home)); offerAnswer(home, offer(home, { id: 'p2234567890', text: 'second' }));
  assert.deepEqual([takeAnswer(home, input), takeAnswer(home, input), takeAnswer(home, input)].map(x => x && (x.includes('teal') ? 'first' : x)), ['first', 'second', null]);
});

test('an answer replaced at the last moment is never the one handed over', { skip }, async t => {
  const { offerAnswer, takeAnswer, withdrawAnswer, answerState } = await handover();
  const home = temp(t, 'md-ho-'), input = { session_id: sid, turn_id: 'turn-1' };
  const second = offer(home, { clientId: client2, text: `[FolioPier AI answer ${client2}] plum` });
  offerAnswer(home, offer(home));
  // the user takes the first answer back and gives another one between the hook's reading and its claim
  const rename = fs.renameSync; let swapped = false;
  fs.renameSync = (from, to) => {
    if (!swapped && to.endsWith('.taken')) { swapped = true; assert.equal(withdrawAnswer(home, named), true); offerAnswer(home, second); }
    return rename(from, to);
  };
  let got; try { got = takeAnswer(home, input); } finally { fs.renameSync = rename; }
  assert.equal(swapped, true);
  assert.equal(got, null);
  assert.equal(answerState(home, second), 'waiting', 'still there for the next tool call');
  assert.match(takeAnswer(home, input), /plum/);
});

test('an answer given in Codex in the meantime wins over the waiting one, and damaged files stay silent', { skip }, async t => {
  const { offerAnswer, takeAnswer, handoverDir } = await handover();
  const home = temp(t, 'md-ho-'), log = path.join(home, 'rollout.jsonl');
  const input = { session_id: sid, turn_id: 'turn-1' };
  const before = started('turn-1') + accepted('call_a');
  offerAnswer(home, offer(home, { log, offset: Buffer.byteLength(before) }));
  assert.equal(takeAnswer(home, input), null, 'nothing is handed over while the log cannot be read');
  fs.writeFileSync(log, before.slice(0, 40));
  assert.equal(takeAnswer(home, input), null, 'nor when it is no longer the log that was checked');
  fs.writeFileSync(log, before + nativeReply('call_a', ['red']));
  assert.equal(takeAnswer(home, input), null);
  fs.writeFileSync(log, before + output('call_y', '测'.repeat(900_000)) + nativeReply('call_a', ['red']) + output('call_z', 'x'.repeat(3_000_000)));
  assert.equal(takeAnswer(home, input), null, 'however much Codex logged around it');
  // the reply to another question, and one only quoted in a command's output, do not count
  fs.writeFileSync(log, before + nativeReply('call_b', ['red']) + output('call_c', nativeReply('call_a', ['red'])));
  assert.match(takeAnswer(home, input), /teal/);
  const file = path.join(handoverDir(home), `${sid}.p3234567890.${client}.json`);
  for (const bad of ['', '{', 'null', '[]', '{"text":5}', JSON.stringify(offer(home, { session: 'someone-else' })), JSON.stringify(offer(home, { id: 'p4234567890' })), JSON.stringify(offer(home, { id: 'p3234567890', clientId: client2 }))]) {
    fs.writeFileSync(file, bad);
    assert.equal(takeAnswer(home, input), null, bad);
  }
});

test('the text says whose answer it is, stays below the limit where Codex cuts, and can be found again', { skip }, async () => {
  const { answerText, TEXT_LIMIT } = await handover();
  const text = answerText(client, [{ question: 'Which colour?' }, { question: 'x'.repeat(5000) }], ['teal', 'a\nb']);
  assert.ok(text.indexOf(client) < 80, 'the marker survives a cut in the middle');
  assert.match(text, /Which colour\?[\s\S]*teal/);
  assert.match(text, /a\nb/);
  assert.ok(text.length < 1500, 'a long question is shortened');
  assert.ok(TEXT_LIMIT < 10_000);
  assert.equal(/[<>&"]/.test(answerText(client, [{ question: 'Q' }], ['A'])), false, 'nothing Codex escapes when a Stop hook hands it over');
});

test('the conversation log decides whether a question can still be answered', { skip }, async t => {
  const { readQuestion } = await handover();
  const file = path.join(temp(t, 'md-ho-'), 'rollout.jsonl');
  const read = (text, extra = {}) => { fs.writeFileSync(file, text); return readQuestion(file, { callId: 'call_a', count: 1, ...extra }); };
  let q = await read(started('turn-0') + finished('turn-0') + started('turn-1') + accepted('call_a') + output('call_z'));
  assert.deepEqual([q.turnId, q.ended, q.replies, q.offset], ['turn-1', false, 0, fs.statSync(file).size]);
  assert.equal((await read(started('turn-1') + accepted('call_a') + finished('turn-1'))).ended, true);
  assert.equal((await read(started('turn-1') + accepted('call_a') + started('turn-2'))).ended, true);
  assert.equal((await read(started('turn-1') + accepted('call_a') + row('event_msg', { type: 'turn_aborted', turn_id: 'turn-1' }))).ended, true);
  assert.equal((await read(started('turn-1') + accepted('call_a') + nativeReply('call_a', ['red']))).replies, 1);
  assert.equal(await read(started('turn-1') + output('call_a', '{"accepted":false}')), null);
  assert.equal(await read(started('turn-1')), null);
  assert.equal(await readQuestion(path.join(path.dirname(file), 'missing.jsonl'), { callId: 'call_a', count: 1 }), null);
  const listed = [{ title: 'Which colour?', options: ['teal', 'plum'] }];
  assert.deepEqual((await read(started('turn-1') + asks('call_b', []) + asks('call_a', listed) + accepted('call_a'))).asked, listed);
  assert.equal((await read(started('turn-1') + accepted('call_a'))).asked, null);
  // a half-written last line is read again later
  const whole = started('turn-1') + accepted('call_a');
  assert.equal((await read(whole + '{"type":"event_')).offset, Buffer.byteLength(whole));
  // the start of the turn lies far before the end of a long log
  const filler = output('call_y', '测'.repeat(1_000_000));
  q = await read(started('turn-1') + filler + filler + accepted('call_a'));
  assert.equal(q.turnId, 'turn-1');
});

test('the log is the receipt: delivered, answered in Codex, turn over, not picked up, unconfirmed', { skip }, async t => {
  const { HandoverWatch, offerAnswer, takeAnswer, withdrawAnswer, forgetAnswer } = await handover();
  const home = temp(t, 'md-ho-'), log = path.join(home, 'rollout.jsonl');
  const begin = () => {
    fs.writeFileSync(log, started('turn-1') + accepted('call_a'));
    forgetAnswer(home, named);
    offerAnswer(home, offer(home, { log, offset: fs.statSync(log).size }));
    let now = 1000;
    const watch = new HandoverWatch(home, { now: () => now });
    const p = { id: 'p1234567890', session: sid, questions: [{}], native: { callId: 'call_a' },
      nativeDelivery: { state: 'waiting', transport: 'hook', clientId: client, at: 1000, turnId: 'turn-1', log, offset: fs.statSync(log).size } };
    return { watch, look: () => watch.look(p), add: text => fs.appendFileSync(log, text), pass: ms => { now += ms; }, p };
  };
  const hook = { session_id: sid, turn_id: 'turn-1' };

  let f = begin();
  assert.equal(await f.look(), 'waiting');
  takeAnswer(home, hook);
  assert.equal(await f.look(), 'taken');
  f.add(message('assistant', `quoting [FolioPier AI answer ${client}]`) + message('user', `what is ${client}?`));
  assert.equal(await f.look(), 'taken', 'only what Codex was given counts');
  f.add(message('developer', `[FolioPier AI answer ${client}] teal`));
  assert.equal(await f.look(), 'received');

  f = begin(); // quoted before anybody took the answer
  f.add(message('user', `[FolioPier AI answer ${client}] is this mine?`));
  assert.equal(await f.look(), 'waiting');
  takeAnswer(home, hook);
  assert.equal(await f.look(), 'taken', 'and the quote does not count later either');

  f = begin(); takeAnswer(home, hook); // too late for the turn that asked
  f.add(finished('turn-1') + message('user', `[FolioPier AI answer ${client}] teal`));
  assert.equal(await f.look(), 'ended');

  f = begin(); takeAnswer(home, hook); // through the Stop hook
  f.add(message('user', `<hook_prompt hook_run_id="stop:0">[FolioPier AI answer ${client}] teal</hook_prompt>`));
  assert.equal(await f.look(), 'received');

  f = begin();
  const text = nativeReply('call_a', ['red']);
  f.add(text.slice(0, 60)); assert.equal(await f.look(), 'waiting');
  f.add(text.slice(60)); assert.equal(await f.look(), 'native');

  f = begin(); // a huge line that grows slowly is read once
  const huge = message('developer', 'x'.repeat(3_000_000) + `[FolioPier AI answer ${client}] teal`);
  f.add(huge.slice(0, 2_500_000)); takeAnswer(home, hook); assert.equal(await f.look(), 'taken');
  assert.equal(f.watch.seen.get(f.p.id).position, fs.statSync(log).size);
  f.add(huge.slice(2_500_000)); assert.equal(await f.look(), 'received');

  f = begin(); f.p.questions = [{}, {}];
  f.add(nativeReply('call_a', ['red'])); assert.equal(await f.look(), 'partial');

  f = begin(); f.add(finished('turn-1')); assert.equal(await f.look(), 'ended');
  f = begin(); f.add(finished('turn-9')); assert.equal(await f.look(), 'waiting', 'a turn of a helper');

  f = begin();
  f.add(output('s1') + output('s2') + output('s3')); assert.equal(await f.look(), 'waiting', 'calls that were already running');
  f.pass(30_000); assert.equal(await f.look(), 'stalled');

  f = begin(); takeAnswer(home, hook); await f.look();
  f.pass(30_000); assert.equal(await f.look(), 'taken');
  f.pass(40_000); assert.equal(await f.look(), 'uncertain');
  f.p.nativeDelivery = { ...f.p.nativeDelivery, state: 'uncertain' };
  f.add(message('developer', `[FolioPier AI answer ${client}] teal`)); assert.equal(await f.look(), 'received', 'a late receipt still counts');

  f = begin(); withdrawAnswer(home, named); assert.equal(await f.look(), 'lost');
});

// ---------- the real hook command, as Codex runs it ----------
async function hookCommands(t) {
  const home = temp(t, "md-ho'q-"); // a quote in the folder name must not break the command
  fs.symlinkSync(ROOT, path.join(home, 'app'));
  const env = { ...process.env, MYDASH_HOME: home, MYDASH_CODEX_HOME: path.join(home, 'codex'), MYDASH_LANG: 'en' };
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { adapterFor } = await import(${JSON.stringify(new URL('../lib/agent-adapters/index.mjs', import.meta.url).href)});
    const { isOurHook } = await import(${JSON.stringify(new URL('../lib/agent-adapters/common.mjs', import.meta.url).href)});
    console.log(JSON.stringify(adapterFor('codex').hooks().map(h => ({ ...h, ours: isOurHook(h) }))));`], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const hooks = JSON.parse(r.stdout);
  const run = (event, input, shell = '/bin/sh') => {
    const h = hooks.find(x => x.event === event);
    return spawnSync(shell, ['-c', h.command], { env, input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', maxBuffer: 1 << 26 });
  };
  return { home, hooks, run };
}

test('the hook that runs after every tool call does not even start node while nothing waits', { skip }, async t => {
  const { offerAnswer } = await handover();
  const { home, hooks, run } = await hookCommands(t);
  const step = hooks.find(h => h.event === 'PostToolUse');
  assert.ok(step?.ours, 'recognised as ours, so it can be updated and removed');
  assert.equal(step.matcher, undefined, 'any tool: the tool a waiting turn calls has been renamed before');
  const input = { session_id: sid, turn_id: 'turn-1', hook_event_name: 'PostToolUse', tool_name: 'clocksleep', tool_response: 'x'.repeat(3_000_000) };
  const quiet = step.command.replace(/"[^"]*node[^"]*"/, '"/nonexistent/node"');
  const shells = ['/bin/sh', '/bin/bash', '/bin/zsh', '/opt/homebrew/bin/fish', '/usr/bin/fish'].filter(s => fs.existsSync(s));
  for (const shell of shells) {
    const r = spawnSync(shell, ['-c', quiet], { input: JSON.stringify(input), encoding: 'utf8' });
    assert.deepEqual([r.status, r.stdout, r.stderr, r.error], [0, '', '', undefined], shell + ': reads its input to the end (Codex reports a closed pipe as a failed hook)');
  }
  for (const shell of shells) {
    offerAnswer(home, offer(home));
    const r = run('PostToolUse', input, shell);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout).hookSpecificOutput;
    assert.equal(out.hookEventName, 'PostToolUse');
    assert.match(out.additionalContext, /teal/);
    assert.equal(run('PostToolUse', input, shell).stdout, '');
    fs.rmSync(path.join(home, 'state', 'codex-answers'), { recursive: true });
  }
  assert.equal(fs.existsSync(path.join(home, 'state', 'agents')), false, 'a tool call is not a change of busy or idle');
  offerAnswer(home, offer(home));
  for (const bad of ['', 'null', '[]', '{', JSON.stringify({ session_id: 7 })]) assert.deepEqual([run('PostToolUse', bad).status, run('PostToolUse', bad).stdout], [0, '']);
});

test('a turn about to stop gets the waiting answer instead of ending', { skip }, async t => {
  const { offerAnswer } = await handover();
  const { home, run } = await hookCommands(t);
  offerAnswer(home, offer(home));
  const input = { session_id: sid, turn_id: 'turn-1', hook_event_name: 'Stop', stop_hook_active: true };
  const out = JSON.parse(run('Stop', input).stdout);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /teal/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'state', 'agents', sid + '.json'))).state, 'busy');
  assert.equal(run('Stop', input).stdout, '', 'once');
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'state', 'agents', sid + '.json'))).state, 'idle');
});

// ---------- the whole way: page → server → hook → conversation log → page ----------
async function workbench(t, { allow = true, lan = false } = {}) {
  const home = temp(t, 'md-ho-'), codex = path.join(home, 'codex'), project = path.join(home, 'project');
  fs.mkdirSync(project); fs.symlinkSync(ROOT, path.join(home, 'app'));
  const rollout = path.join(codex, 'sessions', '2026', '12', '31', `rollout-2026-12-31T00-00-00-${sid}.jsonl`);
  fs.mkdirSync(path.dirname(rollout), { recursive: true });
  fs.writeFileSync(rollout, row('session_meta', { id: sid, cwd: project, source: 'vscode' }) + started('turn-1'));
  const free = async () => { const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const { port } = s.address(); await new Promise(r => s.close(r)); return port; };
  const port = await free(), content = await free();
  const env = { ...process.env, MYDASH_HOME: home, MYDASH_PORT: String(port), MYDASH_CONTENT_PORT: String(content), MYDASH_CODEX_HOME: codex, MYDASH_LANG: 'en',
    MYDASH_ANTIGRAVITY_HOME: path.join(home, 'agy'), MYDASH_ANTIGRAVITY_DATA: path.join(home, 'agy-data'), MYDASH_AGENT_HOMES: path.join(home, 'homes'),
    MYDASH_WORKBUDDY_HOME: path.join(home, 'wb'), MYDASH_WORKBUDDY_AI_HOME: path.join(home, 'wbai'), MYDASH_CLAUDE_PROJECTS: path.join(home, 'claude'), MYDASH_CLAUDE_HOME: path.join(home, 'claude-home') };
  delete env.MYDASH_PROMPT_MODE;
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ port, contentPort: content, access: 'local', lang: 'en', ...(lan ? { lan: true } : {}), prompts: { codexMode: 'parallel', pushDelay: -1 } }));
  const cli = spawnSync(process.execPath, ['bin/mydash.mjs', 'integrate', 'codex', '--hooks'], { cwd: ROOT, env, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr + cli.stdout);
  const base = 'http://127.0.0.1:' + port, children = new Set();
  let server, errors = '';
  const wait = async (fn, what = 'condition') => {
    const until = Date.now() + 20_000;
    while (Date.now() < until) { try { if (await fn()) return; } catch {} await new Promise(r => setTimeout(r, 50)); }
    throw Error(`timed out: ${what}\n${errors}`);
  };
  const stop = async () => { if (server && server.exitCode === null) { const gone = new Promise(r => server.once('exit', r)); server.kill(); await gone; } };
  const start = async () => {
    server = spawn(process.execPath, ['server.mjs'], { cwd: ROOT, env, stdio: ['ignore', 'ignore', 'pipe'] });
    server.stderr.on('data', b => { errors += b; });
    await wait(async () => (await fetch(base + '/healthz')).ok, 'server');
  };
  t.after(async () => { for (const c of children) c.kill(); await stop(); });
  await start();
  const post = async (url, body, headers = {}) => {
    const r = await fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Mydash': '1', Origin: base, ...headers }, body: JSON.stringify(body) });
    return { status: r.status, data: await r.json() };
  };
  if (allow) assert.equal((await post('/api/setup', { action: 'codex-trust' })).status, 200);
  const prompts = () => JSON.parse(fs.readFileSync(path.join(home, 'state/prompts.json'), 'utf8')).items;
  const prompt = id => prompts().find(p => p.id === id);
  const page = async url => (await fetch(base + url)).text();
  const take = (id, clientId = prompt(id).nativeDelivery?.clientId) => post(`/api/prompts/${id}/withdraw`, { delivery: clientId });
  const state = async id => (await fetch(`${base}/api/prompts/${id}/state`)).json();
  const log = text => fs.appendFileSync(rollout, text);
  let calls = 0;
  const ask = async ({ options = ['teal', 'plum'], turn } = {}) => {
    const call = 'call_handover_' + ++calls, question = 'Which colour ' + calls + '?', questions = [{ title: question, options }];
    log(asks(call, questions));
    const hook = spawn(process.execPath, ['bin/agent-ask.mjs', 'codex'], { cwd: ROOT, env, stdio: ['pipe', 'ignore', 'ignore'] });
    children.add(hook);
    hook.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', session_id: sid, cwd: project, tool_name: 'request_user_input_async', tool_use_id: call, transcript_path: rollout, turn_id: turn,
      tool_input: { questions } }));
    await new Promise(r => hook.once('exit', r));
    log(accepted(call));
    await wait(() => prompts().some(p => p.native?.callId === call), 'question on the page');
    return { call, question, id: prompts().find(p => p.native?.callId === call).id };
  };
  const commands = JSON.parse(fs.readFileSync(path.join(codex, 'hooks.json'), 'utf8')).hooks;
  // what Codex does around a hook: run the command, then put what it prints into the conversation
  const codexRuns = (event, extra = {}) => {
    const r = spawnSync('/bin/sh', ['-c', commands[event][0].hooks[0].command], { env, encoding: 'utf8', input: JSON.stringify({ hook_event_name: event, session_id: sid, turn_id: 'turn-1', cwd: project, transcript_path: rollout, ...extra }) });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout ? JSON.parse(r.stdout) : null;
  };
  return { home, env, port, codex, base, post, take, prompt, prompts, page, state, log, ask, codexRuns, wait, start, stop, rollout };
}

test('a web answer reaches the waiting Codex turn at its next tool call, and the log confirms it', { skip }, async t => {
  const f = await workbench(t);
  const q = await f.ask();
  const r = await f.post(`/api/prompts/${q.id}/answer`, { answers: { [q.question]: 'teal' } });
  assert.equal(r.status, 202, JSON.stringify(r.data));
  assert.equal(r.data.state, 'waiting');
  assert.match(r.data.message, /Codex/);
  assert.equal(r.data.prompt.status, 'pending', 'not answered before Codex has it');
  assert.deepEqual(await f.state(q.id), { status: 'pending', inFlight: true });
  const page = await f.page(`/prompts/${q.id}`);
  assert.match(page, /data-act="withdraw"/);
  assert.ok(page.includes(f.prompt(q.id).nativeDelivery.clientId), 'the page knows which answer it shows');
  assert.equal(fs.statSync(path.join(f.home, 'state/prompts.json')).mode & 0o077, 0, 'answers are private to the user');
  assert.match(page, /value="teal" checked/);
  assert.match(await f.page('/needs'), /Answer on its way to Codex/);
  assert.equal((await f.post(`/api/prompts/${q.id}/answer`, { answers: { [q.question]: 'plum' } })).status, 423, 'one answer at a time');
  assert.equal(f.codexRuns('PostToolUse', { session_id: '55555555-5555-4555-8555-555555555555' }), null);
  const out = f.codexRuns('PostToolUse', { tool_name: 'clocksleep' });
  assert.match(out.hookSpecificOutput.additionalContext, /Which colour 1\?[\s\S]*teal/);
  assert.equal(f.prompt(q.id).status, 'pending');
  f.log(message('developer', out.hookSpecificOutput.additionalContext));
  await f.wait(() => f.prompt(q.id).status === 'answered', 'receipt');
  const p = f.prompt(q.id);
  assert.deepEqual([p.by, p.answer.answers[q.question], p.nativeDelivery.state], ['web', 'teal', 'delivered']);
  assert.equal(fs.existsSync(path.join(f.home, 'state/codex-answers')), false);
  assert.equal(f.codexRuns('PostToolUse'), null);
});

test('an answer can be taken back until Codex has it; then it cannot, and a closed reminder never sends', { skip }, async t => {
  const f = await workbench(t);
  const q = await f.ask(), route = `/api/prompts/${q.id}`;
  await f.post(route + '/answer', { answers: { [q.question]: 'teal' } });
  const first = f.prompt(q.id).nativeDelivery.clientId;
  assert.equal((await f.take(q.id)).status, 200);
  assert.equal(f.codexRuns('PostToolUse'), null);
  assert.equal(f.prompt(q.id).nativeDelivery, undefined);
  assert.equal((await f.take(q.id, first)).status, 409);
  assert.equal((await f.post(route + '/answer', { answers: { [q.question]: 'plum' } })).status, 202);
  for (const stale of [first, undefined]) { // a tab that still shows the first answer
    const r = await f.take(q.id, stale || null);
    assert.deepEqual([r.status, r.data.stale, r.data.status], [409, true, 'pending']);
  }
  assert.match(f.codexRuns('PostToolUse').hookSpecificOutput.additionalContext, /plum/);
  const late = await f.take(q.id);
  assert.deepEqual([late.status, late.data.uncertain], [423, true]);
  assert.equal((await f.post(route + '/cancel', { reason: 'dismissed' })).status, 423, 'already on its way into the conversation');

  const second = await f.ask();
  await f.post(`/api/prompts/${second.id}/answer`, { answers: { [second.question]: 'teal' } });
  assert.equal((await f.post(`/api/prompts/${second.id}/cancel`, { reason: 'dismissed' })).status, 200);
  assert.equal(f.prompt(second.id).status, 'cancelled');
  assert.equal(f.codexRuns('PostToolUse'), null);
});

test('an answer in Codex wins; a finished turn returns the web answer with the reason', { skip }, async t => {
  const f = await workbench(t);
  const q = await f.ask();
  await f.post(`/api/prompts/${q.id}/answer`, { answers: { [q.question]: 'teal' } });
  f.log(nativeReply(q.call, ['plum']));
  await f.wait(() => f.prompt(q.id).status === 'terminal', 'native answer');
  assert.equal(f.prompt(q.id).nativeDelivery, undefined);
  assert.equal(f.codexRuns('PostToolUse'), null);

  const second = await f.ask();
  await f.post(`/api/prompts/${second.id}/answer`, { answers: { [second.question]: 'teal' } });
  f.log(finished('turn-1'));
  await f.wait(() => !f.prompt(second.id).nativeDelivery, 'turn over');
  assert.deepEqual([f.prompt(second.id).status, f.prompt(second.id).nativeFailure.reason], ['pending', 'question_turn_ended']);
  assert.equal(f.codexRuns('PostToolUse', { turn_id: 'turn-2' }), null);
  const again = await f.post(`/api/prompts/${second.id}/answer`, { answers: { [second.question]: 'teal' } });
  assert.deepEqual([again.status, again.data.reason], [503, 'question_turn_ended']);
});

test('a waiting answer survives a restart of FolioPier AI', { skip }, async t => {
  const f = await workbench(t);
  const q = await f.ask();
  await f.post(`/api/prompts/${q.id}/answer`, { answers: { [q.question]: 'teal' } });
  await f.stop();
  const out = f.codexRuns('Stop');
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /teal/);
  f.log(message('user', `<hook_prompt hook_run_id="stop:0">${out.reason}</hook_prompt>`));
  await f.start();
  await f.wait(() => f.prompt(q.id).status === 'answered', 'receipt after the restart');
  assert.equal(f.prompt(q.id).by, 'web');
});

test('a question closed while the hook already has the answer waits for the log to say who won', { skip }, async t => {
  const f = await workbench(t);
  const given = async q => { await f.post(`/api/prompts/${q.id}/answer`, { answers: { [q.question]: 'teal' } }); return f.codexRuns('PostToolUse').hookSpecificOutput.additionalContext; };
  const q = await f.ask(), text = await given(q);
  const closed = await f.post(`/api/prompts/${q.id}/cancel`, { reason: 'cancelled' });
  assert.deepEqual([closed.status, closed.data.prompt], [200, { id: q.id, status: 'pending' }], 'and nothing about the log or the answer');
  assert.equal(f.prompt(q.id).nativeDelivery.closing, 'cancelled');
  f.log(message('developer', text));
  await f.wait(() => f.prompt(q.id).status === 'answered', 'receipt after closing');

  const second = await f.ask(); await given(second);
  await f.post(`/api/prompts/${second.id}/cancel`, { reason: 'terminal' });
  f.log(finished('turn-1'));
  await f.wait(() => f.prompt(second.id).status === 'terminal', 'closed once the turn is over');
  assert.equal(f.prompt(second.id).nativeDelivery, undefined);
});

test('closing a question takes an answer nobody has picked up with it', { skip }, async t => {
  const f = await workbench(t);
  for (const [action, body, status] of [['cancel', { reason: 'cancelled' }, 'cancelled'], ['cancel', { reason: 'terminal' }, 'terminal'], ['release', {}, 'released']]) {
    const q = await f.ask();
    await f.post(`/api/prompts/${q.id}/answer`, { answers: { [q.question]: 'teal' } });
    assert.equal((await f.post(`/api/prompts/${q.id}/${action}`, body)).status, 200);
    assert.deepEqual([f.prompt(q.id).status, f.prompt(q.id).nativeDelivery], [status, undefined]);
    assert.equal(f.codexRuns('PostToolUse'), null, status);
  }
});

// The computer's own Wi-Fi address counts as another device: the connection does not arrive on 127.0.0.1
const { lanAddresses } = await import('../lib/lan.mjs');
const wifi = lanAddresses()[0];
test('a device on the same Wi-Fi cannot close a question whose answer is on its way', { skip: skip || !wifi && 'no local network here' }, async t => {
  const f = await workbench(t, { lan: true });
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const lan = await import(${JSON.stringify(new URL('../lib/lan.mjs', import.meta.url).href)});
    const d = lan.requestDevice({ code: lan.accessCode(), name: 'Phone' }); lan.approveDevice(d.id);
    console.log(lan.cookieName() + '=' + d.token);`], { env: f.env, encoding: 'utf8' });
  const at = `http://${wifi}:${f.port}`, headers = { 'Content-Type': 'application/json', 'X-Mydash': '1', Origin: at, Cookie: r.stdout.trim() };
  const q = await f.ask();
  await f.post(`/api/prompts/${q.id}/answer`, { answers: { [q.question]: 'teal' } });
  const delivery = f.prompt(q.id).nativeDelivery.clientId;
  await f.wait(async () => (await fetch(at + '/api/prompts', { headers })).status === 200, 'the paired device');
  for (const [action, body] of [['cancel', { reason: 'terminal' }], ['cancel', { reason: 'cancelled' }], ['cancel', { reason: 'dismissed' }], ['release', {}], ['withdraw', { delivery }]]) {
    const r = await fetch(`${at}/api/prompts/${q.id}/${action}`, { method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal(r.status, 403, action + JSON.stringify(body));
  }
  assert.equal(f.prompt(q.id).nativeDelivery.clientId, delivery);
  assert.match(f.codexRuns('PostToolUse').hookSpecificOutput.additionalContext, /teal/);
});

test('nothing is handed over for a question the page does not show whole, or another turn asked', { skip }, async t => {
  const f = await workbench(t);
  for (const ask of [{ options: Array.from({ length: 14 }, (_, i) => 'teal ' + i) }, { turn: 'turn-0' }]) {
    const q = await f.ask(ask);
    const r = await f.post(`/api/prompts/${q.id}/answer`, { answers: { [q.question]: ask.options?.[0] || 'teal' } });
    assert.equal(r.status, 503, JSON.stringify(r.data));
    assert.equal(f.prompt(q.id).nativeDelivery, undefined);
    assert.equal(fs.existsSync(path.join(f.home, 'state/codex-answers')), false);
  }
  const own = await f.ask({ turn: 'turn-1' });
  assert.equal((await f.post(`/api/prompts/${own.id}/answer`, { answers: { [own.question]: 'teal' } })).status, 202);
});

test('a restart before anything was handed over gives the question back', { skip }, async t => {
  const f = await workbench(t);
  const q = await f.ask(), other = await f.ask();
  await f.stop();
  const file = path.join(f.home, 'state/prompts.json'), store = JSON.parse(fs.readFileSync(file, 'utf8'));
  const claim = { state: 'dispatching', owner: 'an earlier process', clientId: client, at: Date.now(), candidate: { answers: { [q.question]: 'teal' } } };
  store.items.find(p => p.id === q.id).nativeDelivery = { ...claim, unsent: true };
  store.items.find(p => p.id === other.id).nativeDelivery = claim;
  fs.writeFileSync(file, JSON.stringify(store));
  await f.start();
  assert.equal(f.prompt(q.id).nativeDelivery, undefined);
  assert.equal(f.prompt(other.id).nativeDelivery?.state, 'dispatching', 'one that may have been sent stays closed');
  assert.equal((await f.post(`/api/prompts/${q.id}/answer`, { answers: { [q.question]: 'plum' } })).status, 202);
});

test('without the allowed hook nothing is stored, and the page says what to do', { skip }, async t => {
  const f = await workbench(t, { allow: false });
  const q = await f.ask();
  const r = await f.post(`/api/prompts/${q.id}/answer`, { answers: { [q.question]: 'teal' } });
  assert.deepEqual([r.status, r.data.reason], [503, 'codex_hook_not_allowed']);
  assert.match(r.data.error, /home page/);
  assert.equal(f.prompt(q.id).nativeDelivery, undefined);
  assert.equal(fs.existsSync(path.join(f.home, 'state/codex-answers')), false);
});
