/**
 * The bug sweep (December 2026). Offline: no window, no network. Run:  node test/regression-sweep.js
 *
 * Each of these was found in the app or in a saved session before the fix:
 *   [1] a provider that failed partway through its answer sent an error chunk, which was dropped:
 *       the run went on as if the answer had ended there
 *   [2] two runs could start on one session (a second Send while the first was starting)
 *   [3] helpers were handed more than the run had left: each background helper got the whole
 *       remainder, and a second spawn in one turn saw the turn's opening figure
 *   [4] a fork shared the original's frozen prompt object, so a run in one marked the other told
 *   [5] chat: an approval took every field's keys; Esc in a field stopped the run; T stuck after a
 *       throw; a slow open took over from the one clicked later; the redraw dropped the queue;
 *       another session's spend showed in this header; and smaller ones
 *   [6] side by side: parked browsers rebuilt on every layout; swap sent three states; the preview
 *       came back at a stale spot; the session menu went under the panes
 *   [7] helpers stopped at their limits with no warning, and their report said nothing they found
 *   [8] facelift: a fork did not know which session it came from, so the list could not file it
 *       under its original and its thread could not say it was a copy
 *   [9] facelift: the model menu, mid-run buttons, Build / Plan, message bar, Settings groups,
 *       Changes beside the chat, the outlined pane
 */
const fs = require('fs');
const path = require('path');

const ROOT = process.env.VOX_ROOT || path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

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

async function streamTests() {
  console.log('\n[1] an error partway through the answer is an error');
  const { consumeSSE } = require(path.join(ROOT, 'src/backend/providers/openrouter.js'));
  let thrown = null;
  try {
    await consumeSSE(sse([
      { choices: [{ delta: { content: 'Half an ans' } }] },
      { error: { code: 502, message: 'Upstream went away' }, provider: 'Google', choices: [{ delta: {}, finish_reason: 'error' }] },
    ]));
  } catch (e) { thrown = e; }
  check('it throws, saying the provider stopped partway', !!thrown && /stopped partway/.test(thrown.message), thrown && thrown.message);
  check('a 5xx from the provider can be retried', !!thrown && thrown.retryable === true, thrown && { retryable: thrown.retryable, status: thrown.status });
  let quiet = null;
  try { quiet = await consumeSSE(sse([{ choices: [{ delta: { content: 'fine' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }])); } catch (e) { quiet = e; }
  check('a normal stream still ends normally', quiet && !(quiet instanceof Error), quiet && quiet.message);
}

function runTests() {
  console.log('\n[2] one run per session');
  const MAIN = read('src/main/main.js');
  const HTML = read('src/renderer/index.html');
  check('a second run on a running (or starting) session is refused', MAIN.includes('const startingRuns = new Set();')
    && MAIN.includes("if (sid && runningOn(sid)) throw new Error('This session is already running.") && MAIN.includes('async function launchRunNow('), 'launchRun');
  check('the page keeps the refused message in the queue', HTML.includes('if (/^This session is already running/.test(reason) && cur) {'), 'requeue');
}

async function budgetTests() {
  console.log('\n[3] helpers spend what the run has left, once');
  const bg = require(path.join(ROOT, 'src/backend/background.js'));
  let finish;
  const p = new Promise((r) => { finish = r; });
  bg.start('sweep-s1', { subId: 'w1', label: 'a', promise: p, reserve: 0.4 });
  bg.start('sweep-s1', { subId: 'w2', label: 'b', promise: new Promise(() => {}), reserve: 0.25 });
  check('running workers hold their share', Math.abs(bg.reserved('sweep-s1') - 0.65) < 1e-9, bg.reserved('sweep-s1'));
  finish({ ok: true, usage: { cost: 0.1 } });
  await new Promise((r) => setTimeout(r, 10));
  check('a finished one still holds it until its cost is charged', Math.abs(bg.reserved('sweep-s1') - 0.65) < 1e-9, bg.reserved('sweep-s1'));
  bg.drain('sweep-s1');
  check('delivered, its share is free again', Math.abs(bg.reserved('sweep-s1') - 0.25) < 1e-9, bg.reserved('sweep-s1'));
  bg.clear('sweep-s1');
  const AG = read('src/backend/agent.js');
  const SP = read('src/backend/tools/spawn.js');
  check('what is left is read live, less what workers hold', AG.includes('get budgetRemaining() { return Math.max(0, budget - spent - bg.reserved(session.id)); }'), 'getter');
  check('a background worker holds its share', /bg\.start\(sessionId, \{[\s\S]{0,200}reserve: budgetShare,/.test(SP), 'reserve');
  check('a background report is charged to the ledger and shown', AG.includes("yield { type: 'budget', spent, budget, estimated: false, source: 'subagent' };") && AG.includes("addExtra(session, coderModel ? 'Coder' : 'Sub-agents', bCost);"), 'ledger');
}

function forkTests() {
  console.log('\n[4] a fork has its own frozen prompt');
  const { forkSession, createSession } = require(path.join(ROOT, 'src/backend/sessions.js'));
  const src = createSession({ workdir: 'C:/x', model: 'm', title: 't' });
  src.messages = [{ role: 'user', content: 'first' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'second' }];
  src.promptFrozen = { key: 'k', text: 'prompt', told: 'durable', date: 'd', start: 's' };
  const r = forkSession(src, { nth: 1, text: 'second' });
  check('the fork is made', r.ok && r.session && r.session.messages.length === 2, r.ok);
  check('its frozen prompt is a copy, equal but not the same object', r.ok && r.session.promptFrozen !== src.promptFrozen
    && JSON.stringify(r.session.promptFrozen) === JSON.stringify(src.promptFrozen), 'copy');
  if (r.ok) r.session.promptFrozen.told = 'changed in the fork';
  check('a change in the fork leaves the original alone', src.promptFrozen.told === 'durable', src.promptFrozen.told);
  check('a fork records its original and where the copy ends', r.ok && r.session.forkOf === src.id && r.session.forkAt === 2, r.ok && [r.session.forkOf, r.session.forkAt]);
}

async function forkSaveTests() {
  console.log('\n[8] facelift: a fork stays filed under its original');
  const os = require('os');
  const store = require(path.join(ROOT, 'src/backend/sessions.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vox-fork-'));
  try {
    const src = store.createSession({ workdir: 'C:/x', model: 'm', title: 'orig' });
    src.messages = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'b' }];
    const r = store.forkSession(src, { nth: 1, text: 'b' });
    await store.saveSession(dir, src);
    await store.saveSession(dir, r.session);
    const back = await store.loadSession(dir, r.session.id);
    check('forkOf and forkAt survive a save and reload', back && back.forkOf === src.id && back.forkAt === 2, back && [back.forkOf, back.forkAt]);
    const listed = (await store.listSessions(dir)).find((x) => x.id === r.session.id);
    check('the session list carries forkOf', listed && listed.forkOf === src.id, listed);
    check('a fork is not taken for a sub-agent (left out of the list)', !!listed, 'missing');
    const plain = (await store.listSessions(dir)).find((x) => x.id === src.id);
    check('a session that is not a fork has no forkOf', plain && !plain.forkOf, plain && plain.forkOf);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  const HTML = read('src/renderer/index.html');
  const MAIN = read('src/main/main.js');
  check('an opened session tells the page what it was forked from', MAIN.includes('forkOf: sess.forkOf || null, forkAt: sess.forkAt || 0, messages:'), 'open');
  check('the sidebar files forks under their original', HTML.includes('const list = nestForks(groups[k]);') && HTML.includes('function nestForks(list){'), 'nest');
  check('a forked thread has its banner and a "forked here" line', HTML.includes('if (full.forkOf) v.root.appendChild(forkBanner(full.forkOf));') && HTML.includes('mi === full.forkAt) { finalizeRunCard(); v.root.appendChild(forkMark()); }'), 'banner');
  // nestForks itself, lifted out of the page and run on a made-up list
  const src = HTML.slice(HTML.indexOf('function nestForks(list){'), HTML.indexOf('function renderSessionList(){'));
  const nestForks = new Function(src + '; return nestForks;')();
  const out = nestForks([{ id: 'c', forkOf: 'a' }, { id: 'b' }, { id: 'a' }, { id: 'd', forkOf: 'c' }, { id: 'e', forkOf: 'gone' }]);
  check('forks sit right under their original, forks of forks deeper', out.map((x) => x.id + (x._depth || 0)).join(' ') === 'b0 a0 c1 d2 e0', out.map((x) => x.id + x._depth).join(' '));
  check('a fork whose original is gone is a plain row', out.find((x) => x.id === 'e')._depth === 0, 'depth');
}

function faceliftTests() {
  console.log('\n[9] facelift: the rest of the screens');
  const HTML = read('src/renderer/index.html');
  const MAIN = read('src/main/main.js');
  check('starred models are kept in settings', MAIN.includes('starredModels: Array.isArray(raw.starredModels)'), 'settings');
  check('the model menu has Recent, Starred, On this PC and Providers', HTML.includes("const PK_TABS = [['recent', 'Recent'], ['starred', 'Starred'], ['local', 'On this PC'], ['providers', 'Providers']];"), 'tabs');
  check('thinking and Team are set under the model list', HTML.includes('<span class="pk-ctl" id="pkCtl"></span>') && HTML.includes('function renderPkCtl(){') && HTML.includes('  renderPkCtl();\n}'), 'ctl');
  check('the model chip says the thinking level', HTML.includes('id="chipModelEff"') && HTML.includes('  paintReasonChip();\n  paintModelEff();'), 'chip');
  check('mid-run, Queue and Steer now show only with something typed', HTML.includes("const mid = busy && hasText && !(v && (v.perm || v.pendingAsk));"), 'mid');
  check('Steer now queues first, so the message survives a run that ends first', /async function steerFromBox\(\)\{[\s\S]{0,300}await send\(\);[\s\S]{0,120}await steerQueuedNow\(v, q\[q\.length - 1\]\);/.test(HTML), 'steer');
  check('Plan is still a switch, now read as Build / Plan', /id="chipPlan"[^>]*role="switch"[^>]*aria-label="Plan mode"[^>]*><span class="ps-o ps-build"/.test(HTML), 'plan');
  check('your messages have Fork and Copy in one bar', HTML.includes("acts.appendChild(fk); acts.appendChild(cp);"), 'acts');
  check('Settings groups its sections', (HTML.match(/<div class="set-grp">/g) || []).length === 3, 'groups');
  check('Changes docks beside the chat, but not side by side', HTML.includes("const dock = name === 'diff' && !document.documentElement.dataset.split && !PANE;") && HTML.includes('id="rvBack"'), 'dock');
  check('the active pane is outlined', HTML.includes('html[data-split].pane-on #screen-work,.pane-mode.pane-on #screen-work{box-shadow:inset 0 0 0 1.5px var(--gold)'), 'outline');
  // every id the page wires at load exists once (a removed button broke the page silently before)
  for (const id of ['rvBack', 'btnQueue', 'btnSteerNow', 'chipReason', 'chipModelEff', 'pkCtl', 'termTabs', 'ppUsing', 'newSessProjects']) {
    check('#' + id + ' is in the page once', (HTML.match(new RegExp('id="' + id + '"', 'g')) || []).length === 1, id);
  }
}

function chatTests() {
  console.log('\n[5] the chat page');
  const HTML = read('src/renderer/index.html');
  const PANEL = read('src/renderer/terminal-panel.js');
  check('an approval leaves other fields\' keys and pastes alone', HTML.includes('function typingElsewhere(t){')
    && HTML.includes('  if (typingElsewhere(e.target)) return;\n') && HTML.includes("if (!p || $('askBox').hidden || typingElsewhere(e.target)) return;"), 'approval');
  check('Esc in another field does not stop the run', HTML.includes('(e && typingElsewhere(e.target))) return false; stopCurrent();'), 'esc');
  check('T is reset however an event or a replay ends', HTML.includes('  try { onAgentEvtIn(msg); } finally { T = null; }') && HTML.includes('    } finally { T = prevT; }'), 'T');
  check('only the last session clicked opens', (HTML.match(/if \(seq !== OPEN_SEQ\) return;/g) || []).length === 2, 'seq');
  check('the redraw keeps the queue, a stop, the goal and the steer', HTML.includes('keepState = { queue: v.queue || [], stopRequested: !!v.stopRequested, goal: v.goal, loop: v.loop,'), 'keep');
  check('a run\'s spend shows only in its own session\'s header', HTML.includes('    if (v === actView()) paintRunSpend(v);') && HTML.includes('  paintRunSpend(v);\n'), 'spend');
  check('a slow diff does not paint over another session', HTML.includes('if (v === actView()) paintDiffList(d);'), 'diff');
  check('text typed out of sight does not move this thread', HTML.includes('  if (T && T !== actView()) return;   // drawing a session out of sight') && HTML.includes('  try { paintTypedIn(v); } finally { T = prevT; }'), 'typed');
  check('a call refused before it started shows as a failed row', HTML.includes("else if (!event.ok && event.name) {"), 'refused');
  check('a wide table scrolls by itself', /\.md table\{[^}]*display:block;overflow-x:auto;max-width:100%\}/.test(HTML), 'table');
  check('the terminal starts one shell at a time', PANEL.includes('if (!starting) starting = startShellNow().finally(() => { starting = null; });'), 'shell');
  check('sending from the main box keeps the session in the main pane', HTML.includes('return newSession(undefined, true);') && HTML.includes('const at = here ? -1 : paneTarget();'), 'here');
}

function splitTests() {
  console.log('\n[6] side by side');
  const { createSplit } = require(path.join(ROOT, 'src/main/split.js'));
  const sent = [];
  class FakeView {
    constructor() {
      this.webContents = { loadFile() {}, on() {}, send: (ch) => sent.push(ch), close() {}, isDestroyed: () => false };
    }
    setVisible() {} setBackgroundColor() {} setBounds() {}
  }
  const first = { send: (ch) => sent.push(ch) };
  const sp = createSplit({ rootV: { addChildView() {}, removeChildView() {} }, WebContentsView: FakeView, prefs: {}, pageFile: 'x', guard() {}, first: () => first, onChange() {} });
  sp.add('aaa'); sp.setActive('aaa');
  sent.length = 0;
  const r = sp.swap(0, 'bbb');
  const states = sent.filter((c) => c === 'split:state').length;
  check('a swap works and keeps the pane active', r.ok && sp.state().panes[0] === 'bbb' && sp.state().active === 'bbb', sp.state());
  check('a swap sends one state to each page, not three', states === 2, states);   // the first page and the one pane
  const MAIN = read('src/main/main.js');
  const HTML = read('src/renderer/index.html');
  check('a parked browser is looked for in its park window', MAIN.includes("const holder = (!onTop && !PARK_IN_WINDOW) ? (v._park && !v._park.isDestroyed() ? v._park.contentView : null) : rootV;"), 'park');
  check('a preview tab side by side does not mark the preview open', MAIN.includes('    if (!(split && split.active())) atlasOpen = true;'), 'tab');
  check('the session menu holds the panes like a dialog', HTML.includes("'.modal-bg.show, .share-bg, .chip.open, #sessMenu.open'") && HTML.includes("m.classList.add('open');"), 'menu');
  check('the saved layout is restored only into an empty window', HTML.includes('&& !open.length) for (const sid of L.panes.slice(0, 3))'), 'restore');
}

function helperTests() {
  console.log('\n[7] helpers near their limits');
  const { lastWords } = require(path.join(ROOT, 'src/backend/tools/spawn.js'));
  const msgs = [
    { role: 'user', content: 'task' },
    { role: 'assistant', content: 'Reading the two docs first.', tool_calls: [{ id: 'a' }] },
    { role: 'tool', content: '{"lines":149}' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'b' }] },
    { role: 'tool', content: 'x' },
    { role: 'assistant', content: [{ type: 'text', text: 'The table needs the take counts from the Takes.json files.' }] },
  ];
  const w = lastWords(msgs);
  check('its last notes are what it said, not tool output', w.includes('Reading the two docs first.') && w.includes('take counts') && !w.includes('149'), w);
  check('the notes are kept short', lastWords([{ role: 'assistant', content: 'y'.repeat(5000) }]).length <= 2001, 'len');
  const AG = read('src/backend/agent.js');
  const SP = read('src/backend/tools/spawn.js');
  check('a helper is warned once, three turns or two minutes before the end', AG.includes('if ((turnLimit >= 8 && turnsLeft <= 3) || msLeft <= 120000) {') && AG.includes('[VOX LIMIT] You have'), 'warn');
  check('the helper is given its deadline', SP.includes('deadlineAt: Number.isFinite(timeoutMs) && timeoutMs > 0 ? Date.now() + timeoutMs : 0,'), 'deadline');
  check('its report has its last notes and how to resume it', SP.includes('Its last notes before stopping:') && SP.includes('spawn_agent with resume:'), 'report');
  check('the turn-limit report is written for the planner, not the user', !SP.includes('stopped at its turn limit: ${limitHit.message}'), 'wording');
}

(async () => {
  await streamTests();
  runTests();
  await budgetTests();
  forkTests();
  await forkSaveTests();
  faceliftTests();
  chatTests();
  splitTests();
  helperTests();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR:', e); process.exit(2); });
