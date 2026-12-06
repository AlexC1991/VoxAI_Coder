/**
 * VoxAI session store — JSONL per session on disk (own format, not Goose's sqlite).
 *
 * Goose keeps sessions in a sqlite DB (sessions.db). We deliberately use plain
 * JSONL files (<userData>/sessions/<id>.jsonl) so sessions are human-inspectable,
 * trivially exportable, and diffable. Migration path: a future importer can read
 * Goose's sqlite and emit these files.
 *
 * File layout:
 *   {"kind":"meta","id","title","workdir","model","createdAt","updatedAt"}
 *   {"kind":"message", message:{role, content, ...}}
 *   {"kind":"usage", usage:{input_tokens, output_tokens, cache_read_tokens,
 *                           cache_write_tokens, cost, at}}
 *     one line per completed agent run (the run's OpenRouter usage totals)
 *   {"kind":"todos", todos:[...]}
 *
 * Fix 1 (benchmark): usage/cost history is persisted the same way Goose keeps its
 * usage_ledger, so a restart does not lose per-run cost and cache telemetry.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

function sessionsDir(userData) {
  return path.join(userData, 'sessions');
}

function newId() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}_${crypto.randomBytes(3).toString('hex')}`;
}

// Messages the app wrote under your name -- its notes to the model -- are not drawn as your
// messages (renderer openSession). [VOX CMD] is: it is a slash command you typed.
const APP_NOTE = /^\[VOX (REWIND|PLAN|CHECK|CONTEXT|CUTOFF|GOAL|COMPACTED CONTEXT|TOOL SCREENSHOTS)\]/;
const textOfMessage = (m) => (typeof m.content === 'string' ? m.content
  : (Array.isArray(m.content) ? m.content.filter((p) => p && p.type === 'text').map((p) => p.text).join(' ') : ''));
/** What a message you sent says, as the thread shows it. */
function shownText(m) {
  const t = textOfMessage(m);
  return /^\[VOX CMD\] /.test(t) ? t.split('\n')[0].replace(/^\[VOX CMD\] /, '') : t;
}
/** Indices of the messages drawn as yours, in order. */
function personMessages(messages) {
  const out = [];
  (messages || []).forEach((m, i) => { if (m && m.role === 'user' && !APP_NOTE.test(textOfMessage(m))) out.push(i); });
  return out;
}

/**
 * A copy of a session up to (not including) one of your messages: try another way from that point
 * without losing the first (Pi's /fork). The message is picked by its place among yours and checked
 * by its text: older turns summarised away shift the count, so the text decides when they differ.
 * The copy keeps the original's frozen prompt, so its first request can reuse the original's cache.
 */
function forkSession(src, { nth, text } = {}) {
  const mine = personMessages(src.messages);
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const want = norm(text);
  let at = Number.isInteger(nth) ? mine[nth] : undefined;
  if (want && (at === undefined || norm(shownText(src.messages[at])) !== want)) {
    const same = mine.filter((i) => norm(shownText(src.messages[i])) === want);
    at = same.length ? same.reduce((best, i) => (Math.abs(mine.indexOf(i) - nth) < Math.abs(mine.indexOf(best) - nth) ? i : best), same[0]) : undefined;
  }
  if (at === undefined) return { ok: false, error: 'That message is no longer in the session (older turns were summarised). Fork from a later one.' };
  const copy = createSession({ workdir: src.workdir, model: src.model, title: ('Fork: ' + String(src.title || 'session')).slice(0, 80) });
  copy.coderModel = src.coderModel || '';
  // Which session it came from: the sidebar files it under that one, and its thread says so.
  copy.forkOf = src.id;
  copy.messages = JSON.parse(JSON.stringify(src.messages.slice(0, at)));
  copy.forkAt = copy.messages.length;   // where the copied part ends: the thread marks it
  // A copy, not the same object: a run in the fork records what memory the model was told
  // (prefix.js commit), and on a shared object that marked it told in the original too.
  if (src.promptFrozen) copy.promptFrozen = JSON.parse(JSON.stringify(src.promptFrozen));
  if (src.prunedStore && Object.keys(src.prunedStore).length) copy.prunedStore = JSON.parse(JSON.stringify(src.prunedStore));
  const m = src.messages[at];
  const images = Array.isArray(m.content) ? m.content.filter((p) => p && p.type === 'image_url') : [];
  return { ok: true, session: copy, text: shownText(m), images };
}

function createSession({ workdir, model, title, parentId }) {
  return {
    id: newId(),
    title: title || 'New session',
    // Set on a sub-agent's own session: it belongs to the conversation that started
    // it and is not a session of its own in the sidebar.
    parentId: parentId || null,
    workdir,
    model,
    messages: [],
    todos: [],
    usage: [],          // per-run ledger {input, output, cacheRead, cacheWrite, cost, at}
    stats: {            // accumulated totals (mirrors usage_ledger in goose)
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cost: 0,
      runs: 0,
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

// Sessions deleted while this app runs. A run still finishing (or a sub-agent of one) saves its session
// when it ends -- which put a deleted session straight back in the list. Opening a session (restored from
// the Recycle Bin) takes it off again.
const deleted = new Set();
function markDeleted(id) { if (id) deleted.add(String(id)); }
function isDeleted(session) {
  return !!session && (deleted.has(String(session.id)) || (!!session.parentId && deleted.has(String(session.parentId))));
}

async function saveSession(userData, session) {
  if (isDeleted(session)) return session;
  session.updatedAt = new Date().toISOString();
  const dir = sessionsDir(userData);
  await fsp.mkdir(dir, { recursive: true });
  const lines = [
    JSON.stringify({ kind: 'meta', id: session.id, title: session.title, workdir: session.workdir, model: session.model, ...(session.coderModel ? { coderModel: session.coderModel } : {}), ...(session.parentId ? { parentId: session.parentId } : {}), ...(session.forkOf ? { forkOf: session.forkOf, forkAt: session.forkAt || 0 } : {}), createdAt: session.createdAt, updatedAt: session.updatedAt }),
    ...session.messages.map((m) => JSON.stringify({ kind: 'message', message: m })),
    ...(session.usage || []).map((u) => JSON.stringify({ kind: 'usage', usage: u })),
    // Where runs stopped at a limit or failed, so a reopened session says so.
    ...(session.stops || []).map((st) => JSON.stringify({ kind: 'stop', stop: st })),
    // Each run's time, cost and tokens ("Worked for ..." under its answer).
    ...(session.runLog || []).map((r) => JSON.stringify({ kind: 'run', run: r })),
    JSON.stringify({ kind: 'todos', todos: session.todos }),
    // The session's goal (/goal): set, met, failed or paused -- it outlives the app.
    ...(session.goal ? [JSON.stringify({ kind: 'goal', goal: session.goal })] : []),
    // The prompt the session's requests start with (prefix.js), so the cache holds after a restart.
    ...(session.promptFrozen ? [JSON.stringify({ kind: 'prompt', prompt: session.promptFrozen })] : []),
    // What was left out of the model's copy, kept so the chat can show it all (prune.js).
    ...(session.prunedStore && Object.keys(session.prunedStore).length ? [JSON.stringify({ kind: 'pruned', store: session.prunedStore })] : []),
  ];
  await writeWhole(path.join(dir, `${session.id}.jsonl`), lines.join('\n'));
  return session;
}

/**
 * Write a session file so it is never left half-written. Written in place, two saves of one
 * session overlapping (the debounced save, the run's last save, a rename, a goal) or the app
 * closing mid-write left a broken last line -- and the whole session would no longer open.
 * Each save goes to a temporary file that is then renamed over the old one, and the saves of
 * one file wait for each other, in order.
 */
const writing = new Map();   // file -> the save in progress
function writeWhole(file, body) {
  const prev = writing.get(file) || Promise.resolve();
  const p = prev.catch(() => {}).then(async () => {
    const tmp = `${file}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, body, 'utf8');
    // Windows refuses a rename for a moment while something (a virus scan) has the file open.
    for (let i = 0; ; i++) {
      try { await fsp.rename(tmp, file); return; }
      catch (e) {
        if (i >= 4) { await fsp.writeFile(file, body, 'utf8'); await fsp.unlink(tmp).catch(() => {}); return; }
        await new Promise((r) => setTimeout(r, 50 * (i + 1)));
      }
    }
  });
  writing.set(file, p);
  p.finally(() => { if (writing.get(file) === p) writing.delete(file); }).catch(() => {});
  return p;
}

/**
 * Append one run's usage record to a session and roll it into session.stats.
 * Safe to call with a partial record (some fields missing).
 */
function recordUsage(session, usage) {
  const u = usage || {};
  const details = u.prompt_tokens_details || {};
  const rec = {
    input: Number(u.prompt_tokens ?? u.input ?? usage.inputTokens ?? 0),
    output: Number(u.completion_tokens ?? u.output ?? usage.outputTokens ?? 0),
    cacheRead: Number(u.cache_read_input_tokens ?? u.cacheRead ?? usage.cacheReadTokens ?? details.cached_tokens ?? 0),
    cacheWrite: Number(u.cache_write_input_tokens ?? u.cacheWrite ?? usage.cacheWriteTokens ?? 0),
    cost: Number(u.total_cost ?? u.cost ?? usage.cost ?? 0),
    at: new Date().toISOString(),
  };
  if (typeof session.usage !== 'object' || !Array.isArray(session.usage)) session.usage = [];
  session.usage.push(rec);
  const s = session.stats || (session.stats = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, runs: 0 });
  s.inputTokens = (s.inputTokens || 0) + rec.input;
  s.outputTokens = (s.outputTokens || 0) + rec.output;
  s.cacheReadTokens = (s.cacheReadTokens || 0) + rec.cacheRead;
  s.cacheWriteTokens = (s.cacheWriteTokens || 0) + rec.cacheWrite;
  s.cost = (s.cost || 0) + rec.cost;
  s.runs = (s.runs || 0) + 1;
  return rec;
}

async function loadSession(userData, id) {
  const raw = await fsp.readFile(path.join(sessionsDir(userData), `${id}.jsonl`), 'utf8');
  deleted.delete(String(id));   // back from the Recycle Bin: its saves count again
  const session = { id, title: 'session', workdir: '', model: '', messages: [], todos: [], usage: [], stats: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, runs: 0 } };
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    // One damaged line (a save cut short by a crash) costs that line, not the whole session.
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.kind === 'meta') Object.assign(session, { title: o.title, workdir: o.workdir, model: o.model, coderModel: o.coderModel || '', parentId: o.parentId || null, forkOf: o.forkOf || null, forkAt: Number(o.forkAt) || 0, createdAt: o.createdAt, updatedAt: o.updatedAt });
    else if (o.kind === 'message') session.messages.push(o.message);
    else if (o.kind === 'usage') session.usage.push(o.usage);
    else if (o.kind === 'todos') session.todos = o.todos;
    else if (o.kind === 'goal') session.goal = o.goal;
    else if (o.kind === 'prompt') session.promptFrozen = o.prompt;
    else if (o.kind === 'pruned') session.prunedStore = o.store || {};
    else if (o.kind === 'stop') (session.stops || (session.stops = [])).push(o.stop);
    else if (o.kind === 'run') (session.runLog || (session.runLog = [])).push(o.run);
  }
  // rebuild accumulated stats for older sessions that predate the ledger
  session.stats = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, runs: session.usage.length };
  for (const u of session.usage) {
    session.stats.inputTokens += u.input || 0;
    session.stats.outputTokens += u.output || 0;
    session.stats.cacheReadTokens += u.cacheRead || 0;
    session.stats.cacheWriteTokens += u.cacheWrite || 0;
    session.stats.cost += u.cost || 0;
  }
  return session;
}

/**
 * Is this a sub-agent's working session rather than a conversation? Newer ones carry
 * parentId; older ones only their "subagent" / "subagent:<role>" title.
 */
function isSubSession(meta) {
  return !!(meta && (meta.parentId || /^subagent(:|$)/.test(String(meta.title || ''))));
}

/**
 * Does the conversation end on a question nobody answered (the app closed while the
 * agent was asking)? Reads only the last turn: its trailing tool results and the
 * assistant message whose calls they answer.
 */
function endsOnQuestion(lines) {
  const answered = new Set();
  for (let i = lines.length - 1; i > 0; i--) {
    if (!lines[i].startsWith('{"kind":"message"')) continue;     // usage, stops, todos
    let m;
    try { m = JSON.parse(lines[i]).message || {}; } catch { return false; }
    if (m.role === 'tool') { answered.add(m.tool_call_id); continue; }
    return m.role === 'assistant' && Array.isArray(m.tool_calls)
      && m.tool_calls.some((c) => c && c.function && (c.function.name === 'ask_user' || c.function.name === 'ask_confirm') && !answered.has(c.id));
  }
  return false;
}

/** Conversations, newest first; with { subs: true }, sub-agent sessions instead. */
const listed = new Map();   // file -> { stamp, meta }: what the list needs from each session file
async function listSessions(userData, limit = 50, { subs = false } = {}) {
  const dir = sessionsDir(userData);
  try { await fsp.mkdir(dir, { recursive: true }); } catch { /* noop */ }
  let files = [];
  try { files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.jsonl')); } catch { return []; }
  const metas = [];
  for (const f of files) {
    try {
      const file = path.join(dir, f);
      // Read again only when the file has changed: the list is refreshed from many places,
      // and each refresh read every session in full (megabytes each) for two facts per file.
      const st = await fsp.stat(file);
      const stamp = st.mtimeMs + ':' + st.size;
      let row = listed.get(file);
      if (!row || row.stamp !== stamp) {
        const lines = (await fsp.readFile(file, 'utf8')).split('\n');
        const o = JSON.parse(lines[0]);
        row = { stamp, meta: o.kind === 'meta' ? { id: o.id, title: o.title, workdir: o.workdir, model: o.model, parentId: o.parentId || null, forkOf: o.forkOf || null, updatedAt: o.updatedAt, asking: endsOnQuestion(lines), sub: isSubSession(o) } : null };
        listed.set(file, row);
      }
      // Sub-agent sessions stay on disk (a worker can be resumed) but are not listed
      // as conversations: each fan-out used to add one "session" per worker.
      if (row.meta && row.meta.sub === subs) { const { sub, ...m } = row.meta; metas.push(m); }
    } catch { /* skip corrupt */ }
  }
  metas.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return metas.slice(0, limit);
}

/**
 * Sessions whose conversation mentions `query`: what you asked and what the agent
 * answered, not tool output and not the app's own notes. The sidebar search matched
 * titles only, so a session was findable only by its first message.
 * Returns [{ id, snippet, hits }], most hits first.
 */
async function searchSessions(userData, query, limit = 40) {
  const q = String(query || '').trim().toLowerCase();
  if (q.length < 2) return [];
  const dir = sessionsDir(userData);
  let files = [];
  try { files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.jsonl')); } catch { return []; }
  const out = [];
  for (const f of files) {
    let raw;
    try { raw = await fsp.readFile(path.join(dir, f), 'utf8'); } catch { continue; }
    if (!raw.toLowerCase().includes(q)) continue;            // cheap reject first
    let meta = null, hits = 0, snippet = '';
    for (const line of raw.split('\n')) {
      if (!line) continue;
      let o; try { o = JSON.parse(line); } catch { continue; }
      if (o.kind === 'meta') { meta = o; continue; }
      if (o.kind !== 'message' || !o.message) continue;
      const m = o.message;
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      const text = typeof m.content === 'string' ? m.content
        : Array.isArray(m.content) ? m.content.filter((p) => p && p.type === 'text').map((p) => p.text).join(' ') : '';
      if (!text || /^\[VOX /.test(text)) continue;
      const at = text.toLowerCase().indexOf(q);
      if (at === -1) continue;
      hits++;
      if (!snippet) {
        const a = Math.max(0, at - 40), b = Math.min(text.length, at + q.length + 60);
        // Read as text: no markdown marks ("**", backticks, heading hashes) in the line.
        snippet = (a ? '…' : '') + text.slice(a, b).replace(/\*\*|__|`+|^#+\s*/gm, '').replace(/\s+/g, ' ').trim() + (b < text.length ? '…' : '');
      }
    }
    if (hits && meta && !isSubSession(meta)) out.push({ id: meta.id, snippet, hits });
  }
  out.sort((a, b) => b.hits - a.hits);
  return out.slice(0, limit);
}

async function deleteSession(userData, id) {
  await fsp.unlink(path.join(sessionsDir(userData), `${id}.jsonl`));
}

/** Serialize a session as JSONL text (for export). */
function exportSession(session) {
  const lines = [
    JSON.stringify({ kind: 'meta', id: session.id, title: session.title, workdir: session.workdir, model: session.model, ...(session.coderModel ? { coderModel: session.coderModel } : {}), ...(session.parentId ? { parentId: session.parentId } : {}), ...(session.forkOf ? { forkOf: session.forkOf, forkAt: session.forkAt || 0 } : {}), createdAt: session.createdAt, updatedAt: session.updatedAt }),
    ...(session.messages || []).map((m) => JSON.stringify({ kind: 'message', message: m })),
    ...(session.usage || []).map((u) => JSON.stringify({ kind: 'usage', usage: u })),
    ...(session.stops || []).map((st) => JSON.stringify({ kind: 'stop', stop: st })),
    JSON.stringify({ kind: 'todos', todos: session.todos || [] }),
  ];
  return lines.join('\n');
}

module.exports = { markDeleted, isDeleted, createSession, saveSession, loadSession, listSessions, searchSessions, endsOnQuestion, deleteSession, sessionsDir, recordUsage, exportSession, isSubSession, forkSession, personMessages };
