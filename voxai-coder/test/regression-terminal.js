/**
 * The terminal panel and terminal_run (December 2026).
 *
 * Offline: no pty, no window. Run:  node test/regression-terminal.js
 *
 * Each of these was seen in the app before the fix:
 *   [1] what the model read back joined lines Windows' console drew with cursor moves
 *       ("...TTL=128Ping statistics"), and a progress line came back as every frame
 *   [2] the command started at 100x24 before the panel had opened, then was resized and redrawn;
 *       a panel that answered the probe let it start before it had measured itself
 *   [3] xterm's stylesheet was never linked: its hidden input showed as a box and its measuring
 *       row as a line of "]]]]" over the shell
 *   [4] a run went to every page: each side-by-side pane opened its terminal and closed the
 *       shell in it; the run then closed your shell and wiped the panel
 *   [5] the chat showed terminal_run as a bare tool, without the command's card
 */
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const ROOT = process.env.VOX_ROOT || path.join(__dirname, '..');
// interactive.js listens on Electron's ipcMain: a stand-in, so it runs under plain Node.
const ipcMain = new EventEmitter();
require.cache[require.resolve('electron', { paths: [ROOT] })] = { id: 'electron', filename: 'electron', loaded: true, exports: { ipcMain } };
const interactive = require(path.join(ROOT, 'src/main/interactive.js'));
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0;
let fail = 0;
const check = (name, cond, got) => {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + '  got: ' + JSON.stringify(got)); }
};

function screenTests() {
  console.log('\n[1] the output reads as the terminal showed it');
  const { scrub } = interactive;
  // Recorded from ConPTY: cmd.exe running ping, December 2026.
  const ping = ['\x1b[?9001h\x1b[?1004h', '\x1b[?25l\x1b[2J\x1b[m\x1b[Hhello\r\n\x1b]0;C:\\WINDOWS\\SYSTEM32\\cmd.exe\x07\x1b[?25h',
    '\r\nPinging 127.0.0.1 with 32 bytes o', 'f data:\r\nReply from 127.0.0.1: bytes=32 time<1ms TTL=128\r\n', 'R',
    '\x1b[?25leply from 127.0.0.1: bytes=32 time<1ms TTL=128\x1b[7;1HPing statistics for 127.0.0.1:\r\n    Packets: Sent = 2, Received = 2, Lost = 0 (0% loss),\r\n\x1b[?25h'];
  const out = scrub(ping, { cols: 100, rows: 24 }).split('\n');
  check('a cursor move to the next row is a new line, not a join', out.includes('Ping statistics for 127.0.0.1:') && !out.some((l) => /TTL=128Ping/.test(l)), out);
  check('a line split across chunks is whole, and the title is gone', out.includes('Pinging 127.0.0.1 with 32 bytes of data:') && !/cmd\.exe/.test(out.join('\n')), out);
  check('a progress line keeps its last frame', scrub(['Downloading  10%\rDownloading  55%\rDownloading 100%\r\ndone\r\n'], { cols: 80, rows: 24 }) === 'Downloading 100%\ndone', 'progress');
  check('a line wrapped at the edge is one line again', scrub(['x'.repeat(30) + 'yz\r\nnext\r\n'], { cols: 20, rows: 5 }) === 'x'.repeat(30) + 'yz\nnext', 'wrap');
  let big = '';
  for (let i = 1; i <= 40; i++) big += 'line ' + i + '\r\n';
  const sc = scrub([big], { cols: 80, rows: 10 }).split('\n');
  check('scrolled-off lines are kept', sc.length === 40 && sc[0] === 'line 1' && sc[39] === 'line 40', [sc.length, sc[0], sc[39]]);
  const rz = scrub(['one\r\ntwo\r\n', { cols: 40, rows: 6 }, '\x1b[Hone\x1b[K\r\ntwo\x1b[K\r\nthree\r\n'], { cols: 80, rows: 24 });
  check('a resize and the redraw after it do not repeat what was shown', rz === 'one\ntwo\nthree', rz);
  check('plain text and colours still read as text', scrub('plain\x1b[31mred\x1b[0m text\n') === 'plainred text', 'plain');
  check('an escape cut off at the end shows nothing of it', scrub(['ok\r\n\x1b]0;half a tit']) === 'ok', 'osc');
}

async function runTests() {
  console.log('\n[2] the command starts at the panel\'s size, once the panel has measured itself');
  const opened = [];
  const terminals = { open: (o) => { opened.push(o); return { ok: true, id: 't1' }; }, close: () => {} };
  const sent = [];
  const send = (ch, m) => {
    sent.push(ch);
    if (ch !== 'term:prepare') return;
    // The probe is answered at once; the real reply comes after the panel's slide-in.
    if (m.probe) setImmediate(() => ipcMain.emit('term:ready', {}, { requestId: m.requestId }));
    else setTimeout(() => ipcMain.emit('term:ready', {}, { requestId: m.requestId, cols: 57, rows: 19 }), 60);
  };
  const p = interactive.runInteractive('ping -n 2 127.0.0.1', { cwd: process.cwd(), terminals, send, timeoutSecs: 10 });
  await new Promise((r) => setTimeout(r, 30));
  check('nothing starts while only the probe has answered', opened.length === 0, opened);
  await new Promise((r) => setTimeout(r, 80));
  check('it starts at the size the panel measured', opened.length === 1 && opened[0].cols === 57 && opened[0].rows === 19, opened);
  interactive.noteChunk('t1', 'Reply from 127.0.0.1\r\n');
  interactive.noteResize('t1', 40, 10);
  interactive.noteChunk('t1', 'done\r\n');
  interactive.noteExit('t1', { exitCode: 0 });
  const r = await p;
  check('a clean exit is ok, with what it printed', r.ok === true && r.exitCode === 0 && r.output === 'Reply from 127.0.0.1\ndone', r);
  check('the panel is told to bind, then that it is done', sent.includes('term:bind') && sent[sent.length - 1] === 'term:done', sent);
  ipcMain.removeAllListeners('term:ready');
}

function wiringTests() {
  const HTML = read('src/renderer/index.html');
  const PANEL = read('src/renderer/terminal-panel.js');
  const MAIN = read('src/main/main.js');
  const SPLIT = read('src/main/split.js');
  console.log('\n[3] xterm\'s own stylesheet is on the page');
  check('the page links vendor/xterm.css', HTML.includes('<link rel="stylesheet" href="vendor/xterm.css">') && fs.existsSync(path.join(ROOT, 'src/renderer/vendor/xterm.css')), 'link');

  console.log('\n[4] a run goes to its own page and leaves your shell alone');
  check('main sends a run\'s panel requests only to the page showing the session', MAIN.includes('const page = (split && split.contentsOf(sess.id)) || chatWebContents();')
    && SPLIT.includes('const contentsOf = (sid) =>') && /contents, contentsOf, MAX_PANES/.test(SPLIT), 'target');
  check('a resize while a command runs is noted for reading its output', MAIN.includes('interactive.noteResize(arg.id, Number(arg.cols), Number(arg.rows))'), 'resize');
  const begin = PANEL.slice(PANEL.indexOf('function beginRun'), PANEL.indexOf('function bindRun'));
  check('starting a run does not close or wipe your shell', begin.length > 100 && !/close\(ptyId\)|killShell|term\.reset/.test(begin), begin.slice(0, 80));
  check('the run has its own terminal, and the panel goes back to how it was', PANEL.includes("box('termRunBox')") && PANEL.includes('if (was && !was.panelWasOpen) close();') && PANEL.includes('previewWasOpen'), 'restore');
  check('a probe opens nothing', PANEL.includes('if (msg && msg.probe) {'), 'probe');
  check('the divider resizes the shell once, at the end of the drag', !/mousemove[\s\S]{0,700}fit\.fit\(\)/.test(PANEL), 'drag');
  check('side by side, the main view\'s terminal opens in its own column', HTML.includes('html[data-split] .term-panel{grid-column:2;grid-row:1 / 3;'), 'grid');

  console.log('\n[5] terminal_run gets the command card');
  check('it reads exitCode, error and a stop like shell\'s fields', HTML.includes("function isCmd(name){ return name === 'shell' || name === 'terminal_run'; }")
    && HTML.includes('exit: Number(o.exit != null ? o.exit : o.exitCode) || 0') && HTML.includes("String(o.stderr || o.error || '')"), 'parts');
  check('every place shell has its card, terminal_run has it too', (HTML.match(/isCmd\(/g) || []).length >= 11 && !/rec\.name === 'shell'/.test(HTML), (HTML.match(/rec\.name === 'shell'/g) || []).length);
}

(async () => {
  screenTests();
  await runTests();
  wiringTests();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR:', e); process.exit(2); });
