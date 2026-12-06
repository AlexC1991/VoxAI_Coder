/**
 * interactive.js — running one of the agent's commands in the app's OWN terminal panel.
 *
 * The shell tool pipes a command's output. With no terminal, a command that asks a
 * question (sudo wanting a password) has nowhere to put the prompt: it reads EOF and
 * fails with "a terminal is required to read the password". Those commands are run on a
 * pty instead — in the terminal panel that is already part of the app, beside the chat,
 * not in a window of its own. You see the command, answer the prompt there, and carry on.
 *
 * Three rules:
 *   1. The user approves the command first, through the app's normal permission bar.
 *      Everything here runs with the user's own privileges.
 *   2. What the user types is NEVER returned to the model. Only the command's ordinary
 *      output goes back, with a plain note that input was requested.
 *   3. The panel is the user's: they can type in it, and Stop closes the command.
 *
 * The command itself is exactly what the shell tool would have run — /bin/sh -c "<command>" —
 * just with a terminal attached.
 */

const os = require('os');
const { ipcMain } = require('electron');

/**
 * Wait for the panel's own answer — and check something is listening at all.
 *
 * A renderer with no panel (a stale page, or a plain browser) simply never replies, so
 * without this the call waits out the full timeout and then says "the terminal panel did not
 * come up" with nothing to act on. This asks the panel to identify itself first, so the
 * failure is a clear sentence rather than a timeout.
 */
function smartProbe(send, thenWaitMs) {
    return new Promise((resolve) => {
        const requestId = 'probe' + Date.now().toString(36);
        const onReady = (_e, m) => {
            if (!m || m.requestId !== requestId) return;
            clearTimeout(t);
            ipcMain.removeListener('term:ready', onReady);
            resolve({ ok: true });
        };
        // A 0ms prepare: the panel answers immediately, without opening or running anything.
        ipcMain.once('term:ready', onReady);
        const t = setTimeout(() => {
            ipcMain.removeListener('term:ready', onReady);
            resolve({ ok: false, error: 'no terminal panel is listening in this window' });
        }, thenWaitMs || 900);
        try { send('term:prepare', { requestId, probe: true }); } catch { /* send reports it */ }
    });
}

const SENSITIVE = /password|passphrase|\[sudo\]|Sorry, try again|Verification code|PIN:/i;

/** Commands currently running in the panel: termId -> state (see runInteractive). */
const active = new Map();

/** Every byte a running command prints, so it can be judged once it ends. */
function noteChunk(id, chunk) {
    const r = active.get(id);
    if (!r) return;
    r.stream.push(String(chunk));
    if (SENSITIVE.test(chunk)) r.asked = true;
}

/** The panel changed size while the command ran: its later output is drawn for the new size. */
function noteResize(id, cols, rows) {
    const r = active.get(id);
    if (!r) return;
    r.stream.push({ cols: Math.max(20, Number(cols) || 80), rows: Math.max(5, Number(rows) || 24) });
}

/** The command finished: hand its exit code to whoever is waiting. */
function noteExit(id, info) {
    const r = active.get(id);
    if (r && r.settle) r.settle(info || {});
}

/**
 * Run a command in the app's terminal panel and wait for it to finish.
 *
 * `opts`: { cwd, timeoutSecs, terminals, send, isAlive }
 *   terminals  the app's shared TerminalManager
 *   send       (channel, data) => void, delivering to EVERY page that shows the chat.
 *              NOT a BrowserWindow: the chat lives in a WebContentsView, so the window's own
 *              webContents carries none of these and the panel never appeared. main.js passes
 *              allRenderers().send — the same helper the rest of the app broadcasts with.
 * Returns { ok, exitCode, output, timedOut, cancelled, userTyped, wasAsked, note }.
 */
async function runInteractive(command, opts = {}) {
    const terminals = opts.terminals;
    const send = typeof opts.send === 'function' ? opts.send : null;
    if (!terminals || !send) {
        return { ok: false, error: 'the terminal panel is not reachable from this window' };
    }

    // Is anything actually listening on the other end? Without this, a panel that is not
    // mounted (a plain browser, a stale renderer) waits out the full timeout and then reports
    // "did not come up" with nothing to go on.
    const noPanel = smartProbe(send, 900);

    const cwd = opts.cwd && String(opts.cwd) ? String(opts.cwd) : os.homedir();
    const limitMs = Math.max(5, Math.min(600, Number(opts.timeoutSecs) || 120)) * 1000;
    const requestId = 'it' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

    let finish;
    const done = new Promise((r) => { finish = r; });
    const state = { id: '', stream: [], size: { cols: 100, rows: 24 }, asked: false, userTyped: false, timedOut: false, cancelled: false, finished: false, exitCode: null };

    // ---- 1. ask the panel to come forward and show what is about to run ----
    let waitTimer = null;
    let offReady = null;
    const readyFor = (rid) => new Promise((resolve) => {
        const onReady = (_e, m) => {
            if (!m || m.requestId !== rid) return;
            clearTimeout(waitTimer);
            resolve({ ok: true, cols: Number(m.cols) || 0, rows: Number(m.rows) || 0 });
        };
        waitTimer = setTimeout(() => resolve({
            ok: false,
            error: 'the terminal panel did not answer in time. It may not be loaded in this window '
                + '(the panel script runs when the chat page loads).',
        }), 4000);
        const { ipcMain } = require('electron');
        ipcMain.on('term:ready', onReady);
        offReady = () => ipcMain.removeListener('term:ready', onReady);
    });

    try { send('term:prepare', { requestId, command, cwd }); }
    catch { return { ok: false, error: 'the app window could not be reached' }; }

    // A panel that answers the probe is there: wait for its real reply, which comes once it has
    // opened and measured itself. (Racing the two started the command before the panel was open.)
    const ready = await Promise.race([readyFor(requestId), noPanel.then((p) => (p.ok ? new Promise(() => {}) : p))]);
    // Both ways out stop listening: the no-panel answer left one term:ready listener behind per call.
    clearTimeout(waitTimer);
    if (offReady) offReady();
    if (!ready.ok) return { ok: false, error: ready.error };
    if (opts.signal && opts.signal.aborted) return { ok: false, cancelled: true, error: 'stopped before it started' };
    // The panel's own size, so the command starts the size it is shown at: started at 100x24 and
    // resized a moment later, Windows' console redrew the screen into the middle of its output.
    if (ready.cols >= 20 && ready.rows >= 5) state.size = { cols: Math.min(500, ready.cols), rows: Math.min(200, ready.rows) };

    // ---- 2. start the command on a pty and bind the panel to it ----
        const opened = terminals.open({
            cwd,
            cols: state.size.cols, rows: state.size.rows,
            // The shell the agent's other commands run in. On Windows, cmd's own command line as
            // one string: node-pty quotes an argument list its own way, which cmd does not read.
            shellOverride: process.platform === 'win32'
                ? ['cmd.exe', `/d /s /c "${command}"`]
                : ['/bin/sh', ['-c', command]],
        });
    if (!opened || !opened.ok) {
        try { send('term:failed', { requestId, error: (opened && opened.error) || 'unknown reason' }); } catch { /* gone */ }
        return { ok: false, error: (opened && opened.error) || 'could not start the command' };
    }
    state.id = opened.id;

    const settle = (extra) => {
        if (state.finished) return;
        state.finished = true;
        clearTimeout(timer);
        active.delete(state.id);
        // Let the panel go back to being an ordinary shell.
        try { send('term:done', { requestId, id: state.id, exitCode: state.exitCode, cancelled: state.cancelled }); } catch { /* gone */ }
        if (state._offReady) state._offReady();
        if (extra) Object.assign(state, extra);
        finish({
            ok: !state.cancelled && state.exitCode === 0,
            exitCode: state.exitCode,
            output: scrub(state.stream, state.size),
            timedOut: state.timedOut,
            cancelled: state.cancelled,
            userTyped: state.userTyped,
            wasAsked: state.asked,
            note: state.cancelled ? 'The user stopped this command.'
                : state.timedOut ? `Gave up after ${Math.round(limitMs / 1000)}s.`
                    : (state.asked && state.exitCode !== 0) ? 'It asked for input; see the output above.'
                        : '',
        });
    };

    // A pty exits when the command ends — /bin/sh -c has nothing left to do — so this is
    // the reliable "it finished" signal, and it carries the exit code.
    state.settle = (info) => {
        if (typeof info.exitCode === 'number') state.exitCode = info.exitCode;
        settle();
    };
    active.set(state.id, state);

    const timer = setTimeout(() => { state.timedOut = true; try { terminals.close(state.id); } catch { /* gone */ } settle(); }, limitMs);
    // Stop ends the command, as it ends a shell call's processes.
    const onAbort = () => { state.cancelled = true; try { terminals.close(state.id); } catch { /* gone */ } settle(); };
    if (opts.signal) {
        opts.signal.addEventListener('abort', onAbort, { once: true });
        state._offReady = () => opts.signal.removeEventListener('abort', onAbort);
    }

    try { send('term:bind', { requestId, id: state.id, command, cwd }); } catch { /* gone */ }

    return done;
}

/**
 * The text a terminal shows after `stream` -- output chunks, and { cols, rows } where it was
 * resized -- with scrollback, as plain lines.
 *
 * Stripping escape codes was not enough. Windows' console (ConPTY) moves the cursor instead of
 * starting a new line when it redraws ("...TTL=128\x1b[7;1HPing statistics"), so dropping the
 * move joined two lines, and a progress line redrawn with \r came back as every frame end to
 * end. This plays the output on a small screen the way a terminal would: cursor moves, line
 * and screen erases, carriage returns, scrolling. Colours and modes are ignored. A line the
 * terminal wrapped at the edge is read back as the one line it was.
 */
function screenText(stream, size) {
    let cols = Math.max(20, Number(size && size.cols) || 100);
    let rows = Math.max(5, Number(size && size.rows) || 24);
    const lines = [''];
    const cont = [false];        // lines[i] continues lines[i - 1] (wrapped at the edge)
    let top = 0;                 // lines[top] is the screen's first row
    let r = 0;
    let c = 0;
    let saved = null;
    const ensure = (i) => { while (lines.length <= i) { lines.push(''); cont.push(false); } };
    const down = () => { if (r >= rows - 1) top++; else r++; ensure(top + r); };
    const setRow = (i, s) => { ensure(i); lines[i] = s; };
    const put = (ch) => {
        if (c >= cols) { down(); c = 0; cont[top + r] = true; }
        const i = top + r;
        ensure(i);
        let l = lines[i];
        if (l.length < c) l += ' '.repeat(c - l.length);
        lines[i] = l.slice(0, c) + ch + l.slice(c + 1);
        c++;
    };
    const csi = (params, final) => {
        const priv = /^[<=>?]/.test(params);
        const p = (priv ? params.slice(1) : params).split(';').map((x) => parseInt(x, 10));
        const n = (k, d = 1) => (Number.isFinite(p[k]) && p[k] > 0 ? p[k] : d);
        if (priv) return;                                   // modes (?25l, ?1004h, ...): nothing to draw
        const i = top + r;
        switch (final) {
            case 'H': case 'f': r = Math.min(rows - 1, n(0) - 1); c = Math.min(cols - 1, n(1) - 1); ensure(top + r); break;
            case 'A': r = Math.max(0, r - n(0)); break;
            case 'B': case 'e': r = Math.min(rows - 1, r + n(0)); ensure(top + r); break;
            case 'C': case 'a': c = Math.min(cols - 1, c + n(0)); break;
            case 'D': c = Math.max(0, c - n(0)); break;
            case 'E': r = Math.min(rows - 1, r + n(0)); c = 0; ensure(top + r); break;
            case 'F': r = Math.max(0, r - n(0)); c = 0; break;
            case 'G': case '`': c = Math.min(cols - 1, n(0) - 1); break;
            case 'd': r = Math.min(rows - 1, n(0) - 1); ensure(top + r); break;
            case 'K': {
                ensure(i);
                const k = Number.isFinite(p[0]) ? p[0] : 0;
                if (k === 0) lines[i] = lines[i].slice(0, c);
                else if (k === 1) lines[i] = ' '.repeat(Math.min(c + 1, lines[i].length)) + lines[i].slice(c + 1);
                else lines[i] = '';
                break;
            }
            case 'J': {
                const k = Number.isFinite(p[0]) ? p[0] : 0;
                if (k === 0) { ensure(i); lines[i] = lines[i].slice(0, c); for (let j = i + 1; j < top + rows && j < lines.length; j++) setRow(j, ''); }
                else if (k === 1) { for (let j = top; j < i; j++) setRow(j, ''); }
                else { for (let j = top; j < top + rows && j < lines.length; j++) setRow(j, ''); }
                break;
            }
            case 'X': { ensure(i); const l = lines[i]; if (l.length > c) lines[i] = l.slice(0, c) + ' '.repeat(Math.min(n(0), l.length - c)) + l.slice(c + n(0)); break; }
            case 'P': { ensure(i); const l = lines[i]; lines[i] = l.slice(0, c) + l.slice(c + n(0)); break; }
            case '@': { ensure(i); const l = lines[i]; if (l.length > c) lines[i] = l.slice(0, c) + ' '.repeat(n(0)) + l.slice(c); break; }
            case 's': saved = [r, c]; break;
            case 'u': if (saved) { [r, c] = saved; } break;
            default: break;                                 // colours (m), scroll regions, reports
        }
    };
    const resize = (sz) => {
        const nc = Math.max(20, Number(sz.cols) || cols);
        const nr = Math.max(5, Number(sz.rows) || rows);
        // As a terminal does: shrinking keeps the cursor's line on screen, growing pulls
        // scrollback down. The console then redraws its screen at the new size.
        const abs = top + r;
        if (nr < rows) { r = Math.min(r, nr - 1); top = abs - r; }
        else if (nr > rows) { const d = Math.min(top, nr - rows); top -= d; r += d; }
        cols = nc; rows = nr;
        c = Math.min(c, cols - 1);
    };
    for (const part of Array.isArray(stream) ? stream : [stream]) {
        if (part && typeof part === 'object') { resize(part); continue; }
        const s = String(part == null ? '' : part);
        for (let k = 0; k < s.length; k++) {
            const ch = s[k];
            if (ch === '\x1b') {
                const rest = s.slice(k + 1, k + 4096);
                let m = /^\[([0-9:;<=>?]*)[ -\/]*([@-~])/.exec(rest);
                if (m) { csi(m[1], m[2]); k += m[0].length; continue; }
                // OSC (window title, links), DCS, APC, PM, SOS: up to BEL or ESC \, dropped.
                m = /^[\]P_^X][\s\S]*?(\x07|\x1b\\)/.exec(rest);
                if (m) { k += m[0].length; continue; }
                if (/^[\]P_^X]/.test(rest)) break;          // cut off at the end: nothing to show
                if (rest[0] === '7') { saved = [r, c]; k += 1; continue; }
                if (rest[0] === '8') { if (saved) [r, c] = saved; k += 1; continue; }
                if (rest[0] === 'M') { if (r > 0) r--; k += 1; continue; }
                if (rest[0] === 'E') { down(); c = 0; k += 1; continue; }
                m = /^[ -\/]*[0-~]/.exec(rest);              // charset and other two-byte codes
                k += m ? m[0].length : 0;
                continue;
            }
            if (ch === '\r') { c = 0; continue; }
            if (ch === '\n') { down(); c = 0; continue; }
            if (ch === '\b') { c = Math.max(0, c - 1); continue; }
            if (ch === '\t') { c = Math.min(cols - 1, (Math.floor(c / 8) + 1) * 8); continue; }
            if (ch < ' ' || ch === '\x7f') continue;        // bell and other controls
            put(ch);
        }
    }
    const out = [];
    for (let i = 0; i < lines.length; i++) {
        if (cont[i] && out.length) out[out.length - 1] += lines[i];
        else out.push(lines[i]);
    }
    return out.map((l) => l.replace(/\s+$/, '')).join('\n');
}

/**
 * What goes back to the model: what the terminal showed, trimmed to its tail -- that is where
 * a command says whether it worked.
 *
 * A command that asked for a password also echoed the prompt, and a program that forgot to
 * turn echo off could echo the password itself; only the command's ordinary output is wanted.
 * `input` is the recorded stream (or plain text); `size` the terminal's size at the start.
 */
function scrub(input, size) {
    const kept = screenText(input, size).split('\n').slice(-120).join('\n').trim();
    return kept.length > 8000 ? kept.slice(-8000) : kept;
}

module.exports = { runInteractive, noteChunk, noteExit, noteResize, scrub, screenText };
