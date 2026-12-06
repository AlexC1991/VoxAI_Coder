'use strict';
/**
 * Statistics: a test bed for models (Settings-free; the Statistics window reads it).
 *
 * VoxAI makes every model request itself, so it can measure what other tools can only guess:
 * per request, how long until the first token and how fast the rest came, what the prompt cache
 * served, retries, cut-offs and which provider answered; per run, how long it took, what it cost,
 * the tools it used and how it ended. One line per request and one per run, appended to
 * <userData>/stats/requests.jsonl and runs.jsonl -- kept apart from the sessions so deleting a
 * session does not rewrite history, and small enough to read whole.
 *
 * Like AI Account Hub's Statistics it never blends everything into one score: medians and
 * counts per model, a run journal, and a Compare view against a baseline model.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const MAX_BYTES = 20 * 1024 * 1024;   // a file past this is rolled to <name>.1 (the older half kept once)

const dirOf = (userData) => path.join(userData, 'stats');
const fileOf = (userData, name) => path.join(dirOf(userData), name + '.jsonl');

// Appends are queued per file, so two runs side by side never interleave half-lines.
const queues = new Map();
function append(userData, name, rec) {
  if (!userData) return Promise.resolve();
  const file = fileOf(userData, name);
  const line = JSON.stringify(rec) + '\n';
  const prev = queues.get(file) || Promise.resolve();
  const next = prev.then(async () => {
    await fsp.mkdir(dirOf(userData), { recursive: true });
    try {
      const st = await fsp.stat(file);
      if (st.size > MAX_BYTES) await fsp.rename(file, file + '.1');
    } catch { /* not there yet */ }
    await fsp.appendFile(file, line, 'utf8');
  }).catch(() => { /* statistics are best-effort: never fail a run over them */ });
  queues.set(file, next);
  return next;
}

/** One model request: { at, session, model, provider, ms, firstMs, tries, input, output, cached, reasoning, cost, finish, toolCalls, sub }. */
const addRequest = (userData, rec) => append(userData, 'requests', rec);
/** One run: { at, session, project, model, coder, ms, cost, tokens, end, tools, toolFails, edits, requests }. */
const addRun = (userData, rec) => append(userData, 'runs', rec);

// Read again only when a file changed.
const cache = new Map();   // file -> { stamp, rows }
async function readRows(userData, name) {
  const file = fileOf(userData, name);
  let stamp;
  try { const st = await fsp.stat(file); stamp = st.mtimeMs + ':' + st.size; } catch { return []; }
  const hit = cache.get(file);
  if (hit && hit.stamp === stamp) return hit.rows;
  const rows = [];
  for (const l of (await fsp.readFile(file, 'utf8')).split('\n')) {
    if (!l.trim()) continue;
    try { rows.push(JSON.parse(l)); } catch { /* a damaged line */ }
  }
  cache.set(file, { stamp, rows });
  return rows;
}

function median(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}
const sum = (rows, get) => rows.reduce((t, r) => t + (Number(get(r)) || 0), 0);

/** Output tokens a second, after the first token arrived (the writing speed, not the wait). */
function speedOf(r) {
  const gen = (Number(r.ms) || 0) - (Number(r.firstMs) || 0);
  return r.firstMs != null && gen > 250 && Number(r.output) > 0 ? Number(r.output) / (gen / 1000) : null;
}

function modelRow(model, reqs, runs) {
  // Cache: only requests whose provider reported caching at all ("we cannot tell" is not 0).
  const known = reqs.filter((r) => r.cached != null && Number(r.input) > 0);
  const cachedIn = sum(known, (r) => r.cached), knownIn = sum(known, (r) => r.input);
  const ended = (e) => runs.filter((r) => r.end === e).length;
  return {
    model,
    requests: reqs.length,
    runs: runs.length,
    providers: [...new Set(reqs.map((r) => r.provider).filter(Boolean))],
    firstMs: median(reqs.map((r) => (r.firstMs == null ? NaN : Number(r.firstMs)))),
    requestMs: median(reqs.map((r) => Number(r.ms))),
    speed: median(reqs.map(speedOf)),
    cacheRate: knownIn > 0 ? cachedIn / knownIn : null,
    cacheMisses: known.filter((r) => Number(r.cached) === 0 && Number(r.input) > 8000).length,
    retries: sum(reqs, (r) => Math.max(0, (Number(r.tries) || 1) - 1)),
    cutOffs: reqs.filter((r) => r.finish === 'length').length,
    inputTokens: sum(reqs, (r) => r.input),
    outputTokens: sum(reqs, (r) => r.output),
    reasoningTokens: sum(reqs, (r) => r.reasoning),
    cost: sum(reqs, (r) => r.cost),
    runMs: median(runs.map((r) => Number(r.ms))),
    runCost: median(runs.map((r) => Number(r.cost))),
    runTools: median(runs.map((r) => Number(r.tools))),
    toolFailRate: sum(runs, (r) => r.tools) > 0 ? sum(runs, (r) => r.toolFails) / sum(runs, (r) => r.tools) : null,
    done: ended('done'), cancelled: ended('cancelled'), errors: ended('error'),
    limits: ended('limit_reached') + ended('budget_reached'),
  };
}

/**
 * What the Statistics window shows: totals, one row per model, the latest runs and requests.
 * days: how far back (0 = everything).
 */
async function summary(userData, { days = 30 } = {}) {
  const since = days > 0 ? Date.now() - days * 86400000 : 0;
  const inRange = (r) => !since || Date.parse(r.at) >= since;
  const reqs = (await readRows(userData, 'requests')).filter(inRange);
  const runs = (await readRows(userData, 'runs')).filter(inRange);
  const models = new Map();
  const bucket = (m) => { if (!models.has(m)) models.set(m, { reqs: [], runs: [] }); return models.get(m); };
  for (const r of reqs) bucket(r.model || '?').reqs.push(r);
  for (const r of runs) bucket(r.model || '?').runs.push(r);
  const rows = [...models.entries()].map(([m, g]) => modelRow(m, g.reqs, g.runs))
    .sort((a, b) => b.requests - a.requests || b.runs - a.runs);
  return {
    days,
    totals: { requests: reqs.length, runs: runs.length, cost: sum(reqs, (r) => r.cost), models: rows.length,
      firstMs: median(reqs.map((r) => (r.firstMs == null ? NaN : Number(r.firstMs)))) },
    models: rows,
    runs: runs.slice(-200).reverse(),
    requests: reqs.slice(-300).reverse(),
  };
}

module.exports = { addRequest, addRun, summary, median, speedOf, _dir: dirOf };
