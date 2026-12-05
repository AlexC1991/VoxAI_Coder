/**
 * Safety and compaction regression tests (December 2026 review).
 *
 * Offline: stubs global.fetch, makes no network calls, costs nothing.
 * Run:  node test/regression-safety.js
 *
 * Each of these failed before the fix:
 *   [1] node_repl ran without asking below Full access, though its "sandbox" reaches the app's process
 *   [2] terminal_run skipped the always-on block list and plan mode
 *   [3] the summary kept 2-5% of a conversation with screenshots instead of a quarter
 *   [4] a big tool result at the end made the summary give up ("no-split")
 *   [5] after a summary, /goal's check read past the end of the conversation
 *   [6] a cloud model's run never summarised between turns, however big it grew
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = process.env.VOX_ROOT || path.join(__dirname, '..');
const { runAgent } = require(path.join(ROOT, 'src/backend/agent.js'));
const { compactSession, messageTokens, alignSplit, estimateSessionTokens } = require(path.join(ROOT, 'src/backend/compact.js'));
const { checkToolAllowed } = require(path.join(ROOT, 'src/backend/tools/sandbox.js'));

let pass = 0;
let fail = 0;
const check = (name, cond, got) => {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + '  got: ' + JSON.stringify(got)); }
};

function sse(chunks) {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode('data: ' + JSON.stringify(ch) + '\n\n'));
      c.enqueue(enc.encode('data: [DONE]\n\n'));
      c.close();
    },
  });
}
async function drain(gen) {
  const events = [];
  for await (const ev of gen) {
    events.push(ev);
    if (ev.type === 'done' || ev.type === 'error' || ev.type === 'cancelled') break;
  }
  return events;
}

function permissionTests() {
  console.log('\n[1] node_repl is asked for like a command');
  check('below Full access it asks', checkToolAllowed('node_repl', 'test', { code: '1' }).needsPermission === true, checkToolAllowed('node_repl', 'test', { code: '1' }));
  check('in Auto it goes to the check', checkToolAllowed('node_repl', 'auto', { code: '1' }).needsPermission === true, checkToolAllowed('node_repl', 'auto', { code: '1' }));
  check('Full access still runs it', checkToolAllowed('node_repl', 'full', { code: '1' }).allowed === true, checkToolAllowed('node_repl', 'full', { code: '1' }));
}

async function planModeTest() {
  console.log('\n[2] terminal_run and node_repl wait for the plan; terminal_run meets the block list');
  const turns = [
    [{ choices: [{ delta: { tool_calls: [
      { index: 0, id: 'c_term', function: { name: 'terminal_run', arguments: '{"command":"npm install"}' } },
      { index: 1, id: 'c_repl', function: { name: 'node_repl', arguments: '{"code":"1+1"}' } },
    ] } }] }, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] }],
    [{ choices: [{ delta: { content: 'ok' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }],
  ];
  let n = 0;
  global.fetch = async () => ({ ok: true, body: sse(turns[Math.min(n++, turns.length - 1)]), text: async () => '' });
  const session = { id: 'plan1', workdir: process.cwd(), messages: [] };
  await drain(runAgent({ session, userText: 'set it up', apiKey: 'k', model: 'test/model', access: 'full', planMode: true, askPermission: async () => true, maxTurns: 3 }));
  const res = (id) => (session.messages.find((m) => m.role === 'tool' && m.tool_call_id === id) || {}).content || '';
  check('terminal_run is blocked before the plan is approved', /PLAN MODE/.test(res('c_term')), res('c_term'));
  check('node_repl is blocked before the plan is approved', /PLAN MODE/.test(res('c_repl')), res('c_repl'));

  const turns2 = [
    [{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c_fmt', function: { name: 'terminal_run', arguments: '{"command":"format D: /q"}' } }] } }] }, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] }],
    [{ choices: [{ delta: { content: 'ok' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }],
  ];
  let ran = false;
  n = 0;
  global.fetch = async () => ({ ok: true, body: sse(turns2[Math.min(n++, turns2.length - 1)]), text: async () => '' });
  const s2 = { id: 'blk1', workdir: process.cwd(), messages: [] };
  await drain(runAgent({ session: s2, userText: 'wipe it', apiKey: 'k', model: 'test/model', access: 'full', askPermission: async () => true, maxTurns: 3,
    interactive: async () => { ran = true; return { ok: true, exitCode: 0, output: '' }; } }));
  const r2 = (s2.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'c_fmt') || {}).content || '';
  check('a dangerous terminal_run command is refused at Full access', !ran && /dangerous/.test(r2), { ran, r2 });
}

function bigImage() { return 'data:image/png;base64,' + 'A'.repeat(400000); }

function compactionTests() {
  console.log('\n[3] the summary keeps about a quarter, screenshots or not');
  const msgs = [];
  for (let i = 0; i < 60; i++) {
    msgs.push({ role: 'user', content: [{ type: 'text', text: 'step ' + i + ' ' + 'x'.repeat(4000) }, { type: 'image_url', image_url: { url: bigImage() } }] });
    msgs.push({ role: 'assistant', content: null, tool_calls: [{ id: 'w' + i, type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: 'f' + i + '.js', content: 'y'.repeat(6000) }) } }] });
    msgs.push({ role: 'tool', tool_call_id: 'w' + i, content: 'ok' });
  }
  const s = { messages: msgs.slice(), todos: [] };
  const r = compactSession(s, { contextLimit: 200000, threshold: 0.8, force: true });
  const kept = r.estimatedAfter / 200000;
  check('kept a fair share (15-35% of the window)', r.compacted && kept > 0.15 && kept < 0.35, { kept, reason: r.reason });
  check('a screenshot counts as an image, not its base64', messageTokens(msgs[0]) < 5000, messageTokens(msgs[0]));
  check('a write call counts its file', messageTokens(msgs[1]) > 1000, messageTokens(msgs[1]));
  check('the kept part does not start on a tool result', s.messages[1].role !== 'tool', s.messages[1].role);

  console.log('\n[4] a big tool result at the end does not stop the summary');
  const tail = [];
  for (let i = 0; i < 30; i++) tail.push({ role: 'user', content: 'ask ' + i + ' ' + 'z'.repeat(3000) }, { role: 'assistant', content: 'did ' + i });
  tail.push({ role: 'assistant', content: '', tool_calls: [{ id: 'big', type: 'function', function: { name: 'read', arguments: '{"path":"huge.log"}' } }] });
  tail.push({ role: 'tool', tool_call_id: 'big', content: 'L'.repeat(90000) });
  check('alignSplit grows back to the call', alignSplit(tail, 1) === 2, alignSplit(tail, 1));
  const s4 = { messages: tail.slice(), todos: [] };
  const r4 = compactSession(s4, { contextLimit: 30000, threshold: 0.8, force: true });
  check('it summarised', r4.compacted === true, r4.reason);
  const first = s4.messages.findIndex((m) => m.role === 'tool');
  check('the result kept its call', first > 0 && s4.messages[first - 1].tool_calls && s4.messages[first - 1].tool_calls[0].id === 'big', first);

  console.log('\n[5] /goal reads from the start after a summary');
  const s5 = { messages: tail.slice(), todos: [], goal: { status: 'active', condition: 'x', fromMessage: 50 } };
  compactSession(s5, { contextLimit: 30000, threshold: 0.8, force: true });
  check('the goal start moved inside the conversation', s5.goal.fromMessage === 0, s5.goal.fromMessage);
}

async function midRunTest() {
  console.log('\n[6] a run summarises between turns once it passes the hard limit');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vox-safety-'));
  for (const f of ['a.txt', 'b.txt', 'c.txt', 'd.txt']) fs.writeFileSync(path.join(dir, f), (f + ' line\n').repeat(2500));
  const history = [];
  for (let i = 0; i < 12; i++) history.push({ role: 'user', content: 'earlier ' + i + ' ' + 'q'.repeat(2000) }, { role: 'assistant', content: 'answer ' + i + ' ' + 'r'.repeat(2000) });
  const calls = ['a.txt', 'b.txt', 'c.txt', 'd.txt'].map((f, i) => ({ index: i, id: 'r_' + i, function: { name: 'read', arguments: JSON.stringify({ path: f }) } }));
  const turns = [
    [{ choices: [{ delta: { tool_calls: calls } }] }, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] }],
    [{ choices: [{ delta: { content: 'all read' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }],
  ];
  let n = 0;
  const sent = [];
  global.fetch = async (_u, init) => { sent.push(JSON.parse(init.body)); return { ok: true, body: sse(turns[Math.min(n++, turns.length - 1)]), text: async () => '' }; };
  const session = { id: 'mid1', workdir: dir, messages: history.slice() };
  const events = await drain(runAgent({ session, userText: 'read the four files', apiKey: 'k', model: 'test/model', access: 'full', askPermission: async () => true, maxTurns: 4, contextLimit: 24000 }));
  const mid = events.find((e) => e.type === 'compacted' && e.reason === 'mid-run');
  check('it summarised mid-run', !!mid, events.filter((e) => /compact/.test(e.type)).map((e) => e.reason || e.type));
  const second = sent[1] || { messages: [] };
  const ids = new Set();
  let paired = true;
  for (const m of second.messages) {
    if (m.role === 'assistant' && m.tool_calls) for (const c of m.tool_calls) ids.add(c.id);
    if (m.role === 'tool' && !ids.has(m.tool_call_id)) paired = false;
  }
  check('every result in the next request follows its call', paired, second.messages.map((m) => m.role));
  check('the run finished', events.some((e) => e.type === 'done'), events.map((e) => e.type).slice(-3));
  fs.rmSync(dir, { recursive: true, force: true });
}

(async () => {
  permissionTests();
  await planModeTest();
  compactionTests();
  await midRunTest();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR:', e); process.exit(2); });
