/**
 * terminal-panel.js — the docked shell in the renderer.
 *
 * Kept out of index.html's inline script on purpose: it is self-contained, it must
 * degrade quietly when the pty backend is missing, and a separate file is far easier
 * to read and to keep from colliding with the app's own globals.
 *
 * The one rule that matters: keystrokes go straight to the pty through
 * window.voxai.terminal and nothing here is forwarded to the model. A sudo password
 * typed into this panel never leaves the channel.
 *
 * Two terminals share the panel: your shell, and the agent's command while one runs
 * (terminal_run). They used to be one: a run closed the shell you had open, wiped what it
 * showed, and left the panel holding the finished command. Now the run has its own view,
 * your shell keeps running behind it, and the panel goes back to how it was when the
 * command ends -- its output is in the chat.
 */
(function () {
    'use strict';

    const $ = (id) => document.getElementById(id);
    const bridge = () => (window.voxai && window.voxai.terminal) || null;
    const NOTE = 'A real shell. Passwords you type here (sudo, ssh) stay in this panel and are never sent to the model.';

    let term = null;         // your shell's xterm
    let fit = null;
    let runTerm = null;      // the agent's command's xterm
    let runFit = null;
    let ptyId = '';          // your shell's id in the main process
    let listeners = [];      // unsubscribe handles
    let opened = false;      // has a shell been started
    let runState = null;     // { requestId, id, command, panelWasOpen, previewWasOpen } while a command runs

    const panel = () => $('termPanel');
    const holder = () => $('termHolder');
    const isOpen = () => { const p = panel(); return !!(p && p.classList.contains('open')); };

    /** The folder this session works in, so a shell opens where the work is. */
    function sessionCwd() {
        // The page's own session folder. window.WORKDIR was read here but never set, so every
        // shell opened in the home folder rather than the project.
        try {
            if (typeof viewDir === 'function' && typeof actView === 'function') { const d = viewDir(actView()); if (d) return String(d); }
        } catch { /* no session yet */ }
        try {
            if (typeof window.WORKDIR === 'string' && window.WORKDIR) return window.WORKDIR;
        } catch { /* not defined */ }
        return '';
    }

    function setCwdLabel(dir, title) {
        const el = $('termCwd');
        if (!el) return;
        el.textContent = dir || '';
        el.title = title || dir || '';
    }

    function note(html) {
        const el = $('termNote');
        if (el) el.innerHTML = html;
    }

    /** One box per terminal inside the holder, so either can be shown without touching the other. */
    function box(id) {
        let el = $(id);
        if (el) return el;
        el = document.createElement('div');
        el.id = id;
        el.className = 'term-box';
        holder().appendChild(el);
        return el;
    }

    function makeXterm(where) {
        if (!window.Terminal) {
            note('The terminal renderer did not load, so the panel cannot be shown.');
            return null;
        }
        const t = new window.Terminal({
            convertEol: false,
            cursorBlink: true,
            fontSize: 13,
            fontFamily: 'Sometype Mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
            scrollback: 5000,
            allowProposedApi: true,
            theme: {
                background: '#0d0f12', foreground: '#d7dbe0', cursor: '#f0b429',
                selectionBackground: 'rgba(240,180,41,.28)',
            },
        });
        let f = null;
        if (window.FitAddon && window.FitAddon.FitAddon) {
            f = new window.FitAddon.FitAddon();
            t.loadAddon(f);
        }
        t.open(where);
        return { t, f };
    }

    function buildXterm() {
        if (term) return term;
        const made = makeXterm(box('termShellBox'));
        if (!made) return null;
        term = made.t; fit = made.f;
        // Keystrokes go one way, always: you -> your shell.
        term.onData((d) => { const b = bridge(); if (b && ptyId) b.write(ptyId, d); });
        return term;
    }

    function buildRunXterm() {
        if (runTerm) return runTerm;
        const made = makeXterm(box('termRunBox'));
        if (!made) return null;
        runTerm = made.t; runFit = made.f;
        // What you type while the agent's command runs goes to that command (a password prompt).
        runTerm.onData((d) => { const b = bridge(); if (b && runState && runState.id) b.write(runState.id, d); });
        return runTerm;
    }

    /** Which terminal the panel shows: your shell, or the agent's command. */
    let showing = 'shell';
    function show(which) {
        showing = which;
        const s = $('termShellBox'), r = $('termRunBox');
        if (s) s.hidden = which !== 'shell';
        if (r) r.hidden = which !== 'run';
        paintTabs();
    }

    /** While the agent runs a command: a tab for it beside your shell, so either can be looked at. */
    function paintTabs() {
        const bar = $('termTabs');
        if (!bar) return;
        bar.hidden = !runState;
        if (!runState) { bar.innerHTML = ''; return; }
        const cmd = String(runState.command || 'command').replace(/\s+/g, ' ').trim();
        bar.innerHTML = '';
        const tab = (which, label, title, live) => {
            const t = document.createElement('button');
            t.type = 'button';
            t.className = 'term-tab' + (showing === which ? ' on' : '');
            t.setAttribute('role', 'tab');
            t.setAttribute('aria-selected', String(showing === which));
            t.title = title;
            if (live) { const d = document.createElement('i'); t.appendChild(d); }
            t.appendChild(document.createTextNode(label));
            t.onclick = () => { show(which); resize(); const x = which === 'run' ? runTerm : term; if (x) x.focus(); };
            return t;
        };
        const mine = tab('shell', 'Your shell', term ? 'Your own shell, as you left it' : 'Your shell starts when this command ends', false);
        if (!term) mine.disabled = true;
        bar.appendChild(mine);
        bar.appendChild(tab('run', 'Vox: ' + (cmd.length > 28 ? cmd.slice(0, 27) + '…' : cmd), cmd, true));
    }

    function resize() {
        const b = bridge();
        if (term && fit && !($('termShellBox') || {}).hidden) {
            try { fit.fit(); } catch { /* not laid out yet */ }
            if (b && ptyId && term.cols && term.rows) b.resize(ptyId, term.cols, term.rows);
        }
        if (runTerm && runFit && runState && !($('termRunBox') || {}).hidden) {
            try { runFit.fit(); } catch { /* not laid out yet */ }
            if (b && runState.id && runTerm.cols && runTerm.rows) b.resize(runState.id, runTerm.cols, runTerm.rows);
        }
    }

    function attachListeners() {
        if (listeners.length) return;
        const b = bridge();
        if (!b) return;
        listeners.push(b.onData((m) => {
            if (!m) return;
            if (term && m.id === ptyId) term.write(m.data);
            else if (runTerm && runState && m.id === runState.id) runTerm.write(m.data);
        }));
        listeners.push(b.onExit((m) => {
            // Only your shell: the agent's command ends through endRun.
            if (!m || !ptyId || m.id !== ptyId) return;
            const code = (m.exitCode === undefined || m.exitCode === null) ? '' : ` (exit ${m.exitCode})`;
            if (term) term.write(`\r\n\x1b[33m[shell closed${code}]\x1b[0m\r\n`);
            ptyId = '';
            opened = false;
        }));
    }

    // One start at a time: opening, closing and opening the panel again during the first start's
    // awaits started a second shell, and the first was never closed.
    let starting = null;
    function startShell() {
        if (!starting) starting = startShellNow().finally(() => { starting = null; });
        return starting;
    }
    async function startShellNow() {
        if (runState) return;                    // the agent's command has the panel for now
        const b = bridge();
        if (!b) {
            note('The terminal needs the desktop app (it is not available in a plain browser).');
            return;
        }
        const t = buildXterm();
        if (!t) return;

        if (ptyId) return;                       // already running
        const probe = await b.list();
        if (probe && probe.ok === false) {
            note(`The terminal backend could not start: <b>${String(probe.error || 'unknown reason')}</b>`);
            return;
        }
        // Measured first: a shell started at xterm's default 80x24 and resized a moment later
        // redrew its screen mid-start.
        show('shell');
        try { if (fit) fit.fit(); } catch { /* not laid out yet */ }
        const cwd = sessionCwd();
        const r = await b.open({ cwd: cwd || undefined, cols: t.cols || 80, rows: t.rows || 24 });
        if (!r || !r.ok) {
            note(`Could not start a shell: <b>${String((r && r.error) || 'unknown reason')}</b>`);
            return;
        }
        ptyId = r.id;
        opened = true;
        setCwdLabel(r.cwd || cwd);
        attachListeners();
        resize();
        if (!runState) term.focus();
    }

    async function killShell() {
        const b = bridge();
        if (b && ptyId) b.close(ptyId);
        ptyId = '';
        opened = false;
        if (term) term.reset();
    }

    // ---- the agent's own command -------------------------------------------
    //
    // A command that needs a terminal (sudo, an ssh login) is run by main on a pty and
    // shown HERE, in this panel, rather than in a window of its own. Coming forward so
    // the prompt is visible is the whole trick: with the pty the command can ask, and
    // with the panel on screen you can answer.

    // The panel's slide-in (--pp-ease-ms): measured before it ends, the command started at a
    // sliver of the width and was redrawn when the panel reached its size.
    const settleMs = () => {
        const v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--pp-ease-ms'));
        return (Number.isFinite(v) ? v : 260) + 60;
    };

    function beginRun(msg) {
        const b = bridge();
        // A probe only asks whether a panel is here; it opens nothing.
        if (msg && msg.probe) { if (b && b.ready) b.ready({ requestId: msg.requestId }); return; }
        const wasOpen = isOpen();
        let previewWasOpen = false;
        try { previewWasOpen = !!(window.VOX_PREVIEW && window.VOX_PREVIEW.isOpen && window.VOX_PREVIEW.isOpen()); } catch { /* none */ }
        runState = { requestId: msg.requestId, id: '', command: msg.command, panelWasOpen: wasOpen, previewWasOpen };
        note('The agent is running a command here. <b>Type any password it asks for in this panel</b> — it goes straight to the command and is never sent to the model.');
        const t = buildRunXterm();
        attachListeners();
        if (t) t.reset();
        show('run');
        open();
        setCwdLabel(msg.cwd || '', msg.command || '');
        const btn = $('termKill');
        if (btn) { btn.textContent = 'Stop command'; btn.title = 'Stop the agent\'s command'; btn.classList.add('stop'); }
        paintTabs();
        // The panel is up and measured: main may now start the command, at this size.
        setTimeout(() => {
            try { if (runFit) runFit.fit(); } catch { /* not laid out */ }
            if (b && b.ready) b.ready({ requestId: msg.requestId, cols: t ? t.cols : 0, rows: t ? t.rows : 0 });
            if (t) t.focus();
        }, wasOpen ? 30 : settleMs());
    }

    function bindRun(msg) {
        if (!runState || runState.requestId !== msg.requestId) {
            runState = Object.assign(runState || {}, { requestId: msg.requestId });
        }
        runState.id = msg.id;
        runState.command = msg.command;
        paintTabs();
        attachListeners();
        const t = buildRunXterm();
        if (t) { t.reset(); t.write('\x1b[33m$ ' + String(msg.command || '').replace(/\r?\n/g, '\r\n  ') + '\x1b[0m\r\n'); }
        show('run');
        resize();
        setTimeout(() => { if (runTerm) runTerm.focus(); }, 120);
    }

    function endRun(msg) {
        const was = runState;
        if (was && msg && msg.requestId && was.requestId !== msg.requestId) return;
        runState = null;
        const btn = $('termKill');
        if (btn) { btn.textContent = '×'; btn.title = 'Close the shell'; btn.classList.remove('stop'); }
        note(NOTE);
        setCwdLabel(sessionCwd() || '');
        // Back to how it was: your shell on show, the panel closed again if it was, and the
        // preview back if the run had closed it. The command's output is in the chat.
        show('shell');
        if (was && !was.panelWasOpen) close();
        else { resize(); if (!opened) startShell(); }
        if (was && was.previewWasOpen && !was.panelWasOpen) {
            setTimeout(() => { try { window.VOX_PREVIEW.open(); } catch { /* it reopens from its button */ } }, settleMs());
        }
    }

    function open() {
        const p = panel();
        if (!p) return;
        // One dock, one panel: the preview also docks on the right at 42%, so opening both
        // took 84% of the width and squeezed the chat away. Opening the terminal closes the
        // preview (the page keeps loading in main; reopening it is a click).
        try {
            const pp = $('previewPanel');
            if (window.VOX_PREVIEW && window.VOX_PREVIEW.close) window.VOX_PREVIEW.close();
            else if (pp && pp.classList.contains('open')) { const x = $('ppClose'); if (x) x.click(); }
        } catch { /* the terminal must still open if the preview refuses to close */ }
        p.style.display = '';
        // Next frame, so the panel has a width before xterm measures it.
        requestAnimationFrame(() => {
            p.classList.add('open');
            const dv = $('termDivider'); if (dv) dv.classList.add('open');
            // Your shell starts once the panel has reached its width, so it starts at that size.
            setTimeout(() => {
                if (!runState && !opened) startShell();
                else resize();
                if (!runState && term) term.focus();
            }, settleMs());
        });
    }

    function close() {
        const p = panel();
        if (!p) return;
        p.classList.remove('open');
        const dv = $('termDivider'); if (dv) dv.classList.remove('open');
        setTimeout(() => { if (!p.classList.contains('open')) p.style.display = 'none'; }, 260);
    }

    function toggle() {
        if (isOpen()) close(); else open();
    }

    // ---- wiring -------------------------------------------------------------

    function wire() {
        // Commands the agent runs in this panel (see beginRun/bindRun above).
        const b0 = bridge();
        if (b0 && b0.onRunPrepare) b0.onRunPrepare(beginRun);
        if (b0 && b0.onRunBind) b0.onRunBind(bindRun);
        if (b0 && b0.onRunDone) b0.onRunDone(endRun);

        const btnHide = $('termHide'); if (btnHide) btnHide.addEventListener('click', close);
        const btnToggle = $('termToggle'); if (btnToggle) btnToggle.addEventListener('click', toggle);
        const btnNew = $('termNew'); if (btnNew) btnNew.addEventListener('click', async () => { if (runState) return; await killShell(); open(); });
        const btnKill = $('termKill');
        if (btnKill) btnKill.addEventListener('click', async () => {
            const b = bridge();
            // While the agent's command runs, this stops it (its run hears the exit).
            if (runState) { if (b && runState.id) b.close(runState.id); return; }
            await killShell();
            if (b) { const r = await b.open({ cwd: sessionCwd() || undefined, cols: term ? term.cols : 80, rows: term ? term.rows : 24 }); if (r && r.ok) { ptyId = r.id; opened = true; setCwdLabel(r.cwd); if (term) term.reset(); resize(); } }
        });

        // Drag the divider to resize, exactly like the preview panel.
        const dv = $('termDivider');
        if (dv) {
            let dragging = false;
            dv.addEventListener('mousedown', (e) => {
                dragging = true; dv.classList.add('dragging');
                const p = panel(); if (p) p.classList.add('dragging');
                document.body.style.cursor = 'col-resize';
                try { e.preventDefault(); } catch { /* fine */ }
            });
            window.addEventListener('mousemove', (e) => {
                if (!dragging) return;
                const main = $('main') || document.body;
                const rect = main.getBoundingClientRect ? main.getBoundingClientRect() : { left: 0, width: main.clientWidth };
                if (!rect.width) return;
                const rel = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                const frac = Math.min(0.85, Math.max(0.2, rel));
                const p = panel();
                // Terminal sits on the right, so its width is the remainder.
                if (p) p.style.width = ((1 - frac) * 100) + '%';
            });
            window.addEventListener('mouseup', () => {
                if (!dragging) return;
                dragging = false; dv.classList.remove('dragging');
                const p = panel(); if (p) p.classList.remove('dragging');
                document.body.style.cursor = '';
                // Once, at the end: a resize per mouse move made the shell redraw dozens of times.
                resize();
            });
        }

        window.addEventListener('resize', () => { if (isOpen()) resize(); });
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
    else wire();

    window.VOX_TERMINAL = { open, close, toggle, resize, isOpen };
})();
