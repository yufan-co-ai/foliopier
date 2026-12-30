import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const sid = 'native-question-lifecycle';
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-native-lifecycle-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, 'state'), { recursive: true });
  const prompt = {
    id: 'p1234567890',
    tool: 'codex',
    kind: 'question',
    session: sid,
    status: 'pending',
    both: true,
    polledAt: Date.now(),
    native: { tool: 'request_user_input_async', callId: 'native-call' },
  };
  function run({
    prompts = [prompt],
    config = {},
    agent = 'codex',
    event = 'Stop',
    turn,
    active = false,
    state = 'idle',
    lang = 'en',
    message = 'Work complete.',
  } = {}) {
    fs.writeFileSync(path.join(home, 'state/prompts.json'), JSON.stringify({ items: prompts }));
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config));
    const r = spawnSync(process.execPath, ['bin/agent-state.mjs', state, agent], {
      env: { ...process.env, MYDASH_HOME: home, MYDASH_LANG: lang },
      input: JSON.stringify({
        session_id: sid,
        turn_id: turn,
        hook_event_name: event,
        stop_hook_active: active,
        last_assistant_message: message,
      }),
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    return {
      output: r.stdout,
      state: JSON.parse(fs.readFileSync(path.join(home, 'state/agents', sid + '.json'))),
    };
  }
  return { run, prompt };
}
test('an unanswered native async question prevents completion that would hide its App card', (t) => {
  const f = fixture(t),
    r = f.run();
  assert.equal(JSON.parse(r.output).decision, 'block');
  assert.equal(JSON.parse(r.output).reason, 'Waiting for your answer to the open question.');
  assert.equal(JSON.parse(f.run({ lang: 'zh' }).output).reason, '当前选择题还在等你回答。');
  assert.equal(r.state.state, 'busy');
});
test('the lifecycle guard fails open for stale, handled, other-session, permission and non-native prompts', (t) => {
  const f = fixture(t);
  for (const change of [
    { status: 'answered' },
    { status: 'released' },
    { status: 'cancelled' },
    { session: 'other-session' },
    { tool: 'claude' },
    { kind: 'permission' },
    { appOnly: true },
    { native: null },
    { native: { tool: 'request_user_input', callId: 'sync' } },
    { polledAt: Date.now() - 60_000 },
  ]) {
    assert.equal(f.run({ prompts: [{ ...f.prompt, ...change }] }).output, '', JSON.stringify(change));
  }
  for (const config of [
    { prompts: { enabled: false } },
    { prompts: { codexMode: 'app' } },
    { prompts: { codexMode: 'hold' } },
  ])
    assert.equal(f.run({ config }).output, '');
  assert.equal(f.run({ agent: 'claude' }).output, '');
  assert.equal(f.run({ event: 'StopFailure' }).output, '');
  assert.equal(f.run({ active: true }).output, '', 'must not create an endless stop-hook loop');
});
test('Codex receives the choice reminder as context before each turn', (t) => {
  const f = fixture(t);
  const args = { state: 'busy', event: 'UserPromptSubmit', prompts: [] };
  for (let turn = 0; turn < 2; turn++) {
    const r = JSON.parse(f.run(args).output);
    assert.equal(r.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.match(r.hookSpecificOutput.additionalContext, /request_user_input_async/);
    assert.equal(r.decision, undefined);
  }
  assert.equal(f.run({ ...args, config: { prompts: { chat: false } } }).output, '');
});

test('a punctuated Codex reply does not produce visible Stop feedback', (t) => {
  const f = fixture(t);
  for (const message of ['Does this need a decision?', 'The button says “Continue?”. I checked the setting.']) {
    const r = f.run({ prompts: [], message });
    assert.equal(r.output, '');
    assert.equal(r.state.state, 'idle');
  }
});

test('long-lived question heartbeats remain durable for the file-based Stop guard', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-question-heartbeat-'));
  const previous = process.env.MYDASH_HOME,
    originalNow = Date.now;
  process.env.MYDASH_HOME = home;
  let now = originalNow();
  Date.now = () => now;
  try {
    const { createPrompt, touchPrompt } = await import('../lib/prompts.mjs');
    const p = createPrompt({
      tool: 'codex',
      kind: 'question',
      session: sid,
      cwd: home,
      both: true,
      native: { tool: 'request_user_input_async', callId: 'heartbeat' },
      payload: { questions: [{ question: 'Still waiting?', options: ['A', 'B'] }] },
    });
    now += 20_000;
    touchPrompt(p.id);
    const saved = JSON.parse(fs.readFileSync(path.join(home, 'state/prompts.json'))).items.find(
      (x) => x.id === p.id
    );
    assert.equal(saved.polledAt, now, 'the Stop hook must see the refreshed heartbeat after long polling');
    const before = fs.readFileSync(path.join(home, 'state/prompts.json'), 'utf8');
    now += 500;
    touchPrompt(p.id);
    assert.equal(
      fs.readFileSync(path.join(home, 'state/prompts.json'), 'utf8'),
      before,
      'frequent polls must not rewrite the store each time'
    );
  } finally {
    Date.now = originalNow;
    if (previous === undefined) delete process.env.MYDASH_HOME;
    else process.env.MYDASH_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a live watcher for a previous turn cannot keep blocking the new turn', (t) => {
  const { prompt, run } = fixture(t);
  const first = { ...prompt, native: { ...prompt.native, turnId: 'turn-1' } };
  assert.equal(run({ prompts: [first], turn: 'turn-2' }).output, '');
  assert.equal(JSON.parse(run({ prompts: [first], turn: 'turn-1' }).output).decision, 'block');
  const second = { ...prompt, native: { ...prompt.native, turnId: 'turn-2' } };
  assert.equal(JSON.parse(run({ prompts: [first, second], turn: 'turn-2' }).output).decision, 'block');
});

test('the async watcher distinguishes a new request from tool feedback, late replies and partial answers', async () => {
  const { watchAsyncQuestion } = await import('../lib/codex-question-result.mjs');
  const line = (type, payload) => JSON.stringify({ type, payload }) + '\n';
  const accepted = line('response_item', { type: 'function_call_output', call_id: 'call', output: '{"accepted":true}' });
  const event = (type, turn_id) => line('event_msg', { type, turn_id });
  const user = text => line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
  const reply = (id, index) => user('<send_user_message_question_reply>' + JSON.stringify([{
    questionItemId: JSON.stringify(['request_user_input_async', id, index]), answer: 'B',
  }]) + '</send_user_message_question_reply>');
  const end = event('task_complete', 'a');
  const watcher = watchAsyncQuestion('call', 2, 'a');
  assert.equal(watcher(accepted + end), null);
  assert.equal(watcher(event('task_started', 'b') + user('<hook_prompt>keep waiting</hook_prompt>') + reply('other', 0)), null);
  assert.equal(watcher(reply('call', 0) + user('more context')), null);
  assert.equal(watcher(reply('call', 1)).reason, 'terminal');
  const old = watchAsyncQuestion('call', 1);
  assert.equal(old(accepted + end + user('move on').slice(0, 15)), null);
  assert.equal(old(user('move on').slice(15)).reason, 'moved_on');
  const live = watchAsyncQuestion('call', 1, 'a');
  assert.equal(live(accepted + user('more context') + event('turn_aborted', 'other')), null);
  assert.equal(live(end + reply('call', 0)).reason, 'terminal');
  assert.equal(watchAsyncQuestion('call', 1, 'a')(accepted + event('turn_aborted', 'a')).reason, 'moved_on');
});
