import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mydash-summary-test-'));
process.env.MYDASH_HOME = home;
after(() => fs.rmSync(home, { recursive: true, force: true }));
const { maySendInstantly, notificationMode, notificationRules } = await import('../lib/notification-rules.mjs');

test('notification rules apply event, project and cross-midnight quiet hours in the workbench timezone', () => {
  const cfg = { timezone: 'Asia/Shanghai', notificationRules: {
    publication: 'summary', review: 'off', projects: { urgent: 'instant', muted: 'off' },
    quietStart: '23:00', quietEnd: '08:00', quietUrgent: true,
  } };
  const rules = notificationRules(cfg);
  const at = (time, event, project) => maySendInstantly(event, project, { cfg, now: new Date(time) });
  assert.equal(notificationMode(rules, 'publication', 'ordinary'), 'summary');
  assert.equal(notificationMode(rules, 'review', 'urgent'), 'off');
  assert.equal(at('2026-12-03T14:59:00Z', 'publication', 'urgent'), true);
  assert.equal(at('2026-12-03T15:00:00Z', 'publication', 'urgent'), false);
  assert.equal(at('2026-12-03T23:59:00Z', 'publication', 'urgent'), false);
  assert.equal(at('2026-12-04T00:00:00Z', 'publication', 'urgent'), true);
  assert.equal(at('2026-12-03T17:00:00Z', 'question', 'urgent'), true);
  assert.equal(at('2026-12-03T17:00:00Z', 'question', 'muted'), false);
});

test('daily summary keeps the previous send time across a restart and skips duplicate sends', async t => {
  const inbox = [];
  const sink = http.createServer(async (req, res) => {
    let body = '';
    for await (const buf of req) body += buf;
    inbox.push(body);
    res.end('{}');
  });
  await new Promise(resolve => sink.listen(0, '127.0.0.1', resolve));
  t.after(() => sink.close());
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ notify: {
    channels: [{ type: 'ntfy', url: `http://127.0.0.1:${sink.address().port}/summary` }], daily: '21:00',
  } }));
  const { createNotifier } = await import('../lib/notify.mjs');
  const build = () => createNotifier({ items: () => [], describe: () => ({}) });
  const first = new Date('2026-12-03T13:00:00Z');
  const second = new Date('2026-12-04T13:00:00Z');
  const message = { title: 'Summary', body: 'Recent work' };
  await build().tick(() => message, 'Asia/Shanghai', first);
  assert.equal(inbox.length, 1);
  const afterRestart = build();
  await afterRestart.tick(() => message, 'Asia/Shanghai', first);
  assert.equal(inbox.length, 1);
  await afterRestart.tick(since => {
    assert.equal(since, +first);
    return message;
  }, 'Asia/Shanghai', second);
  assert.equal(inbox.length, 2);
});

// A stand-in for an ntfy server: a message arrives as JSON, or as a picture with the text in the headers
async function ntfyServer(t, status = () => 200) {
  const inbox = [];
  const sink = http.createServer(async (req, res) => {
    const parts = [];
    for await (const buf of req) parts.push(buf);
    const body = Buffer.concat(parts), h = k => Buffer.from((/^=\?UTF-8\?B\?(.*)\?=$/.exec(req.headers[k] || '') || [])[1] || '', 'base64').toString();
    const got = req.method === 'PUT'
      ? { topic: req.url.slice(1), title: h('title'), message: h('message'), click: h('click'), icon: req.headers.icon, filename: req.headers.filename, type: req.headers['content-type'], picture: body }
      : JSON.parse(body);
    inbox.push(got);
    res.statusCode = status(got);
    res.end('{}');
  });
  await new Promise(resolve => sink.listen(0, '127.0.0.1', resolve));
  t.after(() => sink.close());
  return { inbox, channel: { type: 'ntfy', url: `http://127.0.0.1:${sink.address().port}/marks` } };
}
const until = async ok => { for (let i = 0; i < 100 && !ok(); i++) await new Promise(resolve => setTimeout(resolve, 20)); };
const STATIC = new URL('../static/', import.meta.url);

test('an ntfy title starts with the mark of what it is about, and the icon says which agent sent it', async t => {
  const { inbox, channel } = await ntfyServer(t);
  const { createNotifier, sendTo, KIND_MARK, agentPicture } = await import('../lib/notify.mjs');
  const { agentIds } = await import('../lib/agents.mjs');
  const { CATEGORY_LABEL } = await import('../lib/categories.mjs');
  const about = [...Object.keys(CATEGORY_LABEL), 'question', 'permission', 'reply', 'comment', 'summary', 'update', 'notice'];
  assert.deepEqual(about.filter(k => !/\p{Extended_Pictographic}/u.test(KIND_MARK[k] || '')), []);
  assert.equal(new Set(Object.values(KIND_MARK)).size, Object.keys(KIND_MARK).length, 'every mark is different');

  for (const kind of [...about, undefined, 'something-new']) {
    inbox.length = 0;
    assert.equal((await sendTo(channel, { title: 'Garden · Report', body: 'Seed list', kind, agent: agentIds()[0] })).ok, true);
    assert.equal(inbox[0].title, `${KIND_MARK[kind] || KIND_MARK.notice} Garden · Report`);
    assert.equal(inbox[0].tags, undefined, 'a tag would add a second emoji in front');
    assert.equal(inbox[0].attach, undefined);
  }
  const icons = new Set();
  for (const agent of [...agentIds(), 'some-other-tool', undefined]) {
    inbox.length = 0;
    await sendTo(channel, { title: 'Garden', agent });
    assert.match(inbox[0].icon, /^https:\/\/raw\.githubusercontent\.com\/[\w.-]+\/[\w.-]+\/main\/static\/(?:agents\/)?[\w-]+\.png$/);
    assert.ok(inbox[0].icon.endsWith('/static/' + agentPicture(agent).file));
    icons.add(inbox[0].icon);
  }
  assert.equal(icons.size, agentIds().length + 1, 'one icon per agent, and ours for everything else');

  // the version that was just published decides, not the one before it
  inbox.length = 0;
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ notify: { channels: [channel] } }));
  const notifier = createNotifier({ items: () => [], isMuted: () => false, describe: () => ({ title: 'Garden · Plan · v2', body: 'Seed list' }) });
  notifier.onChange({ project: 'garden', slug: 'seeds', versions: [{ v: 1, category: 'report', agent: agentIds()[0] }, { v: 2, category: 'plan', agent: agentIds()[1] }] });
  await until(() => inbox.length);
  assert.equal(inbox[0]?.title, `${KIND_MARK.plan} Garden · Plan · v2`);
  assert.ok(inbox[0].icon.endsWith(`/agents/${agentIds()[1]}.png`));
});

test('every agent has its picture, a square PNG', async () => {
  const { agentIds } = await import('../lib/agents.mjs');
  for (const id of agentIds()) {
    const png = fs.readFileSync(new URL(`agents/${id}.png`, STATIC));
    assert.equal(png.subarray(1, 4).toString(), 'PNG', id);
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [256, 256], id);
  }
});

test('an ntfy channel with the picture on sends the agent icon itself, and the message arrives even when the picture is refused', async t => {
  let refuse = 0;
  const { inbox, channel } = await ntfyServer(t, got => (got.picture && refuse) || 200);
  const { sendTo, badField, notifySettings, publicChannel } = await import('../lib/notify.mjs');
  const { AGENTS, agentIds } = await import('../lib/agents.mjs');
  const iphone = { ...channel, picture: 'agent' }, id = agentIds()[0];
  const message = { title: '花园 · 汇报 · v2', body: '第一行\n第二行', link: 'https://example.com/p/garden/花', kind: 'report', agent: id };
  assert.equal((await sendTo(iphone, message)).ok, true);
  assert.equal(inbox.length, 1);
  const { picture, icon, ...rest } = inbox[0];
  assert.deepEqual(rest, { topic: 'marks', title: '📊 花园 · 汇报 · v2', message: '第一行\n第二行', click: message.link, filename: `${AGENTS[id].name}.png`, type: 'image/png' });
  assert.ok(icon.endsWith(`/agents/${id}.png`));
  assert.ok(picture.equals(fs.readFileSync(new URL(`agents/${id}.png`, STATIC))));

  inbox.length = 0; refuse = 413;   // no room for attachments, or none allowed: the same message without the picture
  assert.equal((await sendTo(iphone, message)).ok, true);
  assert.deepEqual(inbox.map(x => Boolean(x.picture)), [true, false]);
  assert.equal(inbox[1].title, inbox[0].title);
  assert.equal(inbox[1].message, inbox[0].message);
  inbox.length = 0; refuse = 502;   // may have been delivered: not sent a second time
  assert.equal((await sendTo(iphone, message)).ok, false);
  assert.equal(inbox.length, 1);

  // the choice is kept per channel and shown in settings
  assert.equal(badField({ ...iphone, picture: 'https://example.com/a.png' }), 'picture');
  const { channels } = notifySettings({ notify: { channels: [iphone, { ...channel, url: channel.url + '2' }] } });
  assert.deepEqual(channels.map(c => c.picture), ['agent', undefined]);
  assert.deepEqual(channels.map(c => publicChannel(c).values), [{ picture: 'agent' }, {}]);
});
