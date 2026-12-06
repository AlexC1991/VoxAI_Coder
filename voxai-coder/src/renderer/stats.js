'use strict';
/* Statistics: how each model performs in your own runs (backend/stats.js records them).
 *
 * Like AI Account Hub's Statistics: medians and counts per model, never one blended score; a
 * run journal; and Compare, which sets models beside a baseline with the difference and its
 * percentage. VoxAI makes every request itself, so it also shows what only the caller can
 * see: the wait to the first token, the writing speed, what the prompt cache served, retries,
 * cut-offs and which provider answered.
 *
 * Loaded after the page's main script: it uses its $, el, esc and modelLabel. */
(() => {
  const S = { tab: 'overview', days: 30, data: null, base: '', others: new Set() };
  const lbl = (id) => { try { return modelLabel(id) || id; } catch { return id; } };
  const dash = '<span class="muted">—</span>';
  const secs = (ms) => (ms == null ? dash : ms < 1000 ? Math.round(ms) + ' ms' : (ms / 1000).toFixed(ms < 10000 ? 1 : 0) + ' s');
  const mins = (ms) => (ms == null ? dash : ms < 60000 ? Math.round(ms / 1000) + ' s' : Math.floor(ms / 60000) + 'm ' + String(Math.round((ms % 60000) / 1000)).padStart(2, '0') + 's');
  const money = (v) => (v == null ? dash : '$' + (v < 0.01 && v > 0 ? v.toFixed(4) : v.toFixed(v < 1 ? 3 : 2)));
  const pct = (v) => (v == null ? dash : Math.round(v * 100) + '%');
  const num = (v) => (v == null ? dash : Number(v).toLocaleString());
  const tps = (v) => (v == null ? dash : Math.round(v) + ' tok/s');
  const when = (iso) => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }); };
  const endText = { done: ['Finished', 'good'], cancelled: ['Stopped', 'muted'], error: ['Error', 'bad'], limit_reached: ['Step limit', 'bad'], budget_reached: ['Spend cap', 'bad'] };

  function table(head, rows) {
    return '<div class="st-wrap"><table class="st-table"><thead><tr>' + head.map((h) => '<th' + (h[1] ? ' title="' + esc(h[1]) + '"' : '') + '>' + esc(h[0]) + '</th>').join('')
      + '</tr></thead><tbody>' + rows.map((r) => '<tr>' + r.map((c) => '<td>' + c + '</td>').join('') + '</tr>').join('') + '</tbody></table></div>';
  }
  const empty = (text) => '<div class="st-empty">' + text + '</div>';

  function overview(d) {
    const t = d.totals;
    const tiles = [['Requests', num(t.requests)], ['Runs', num(t.runs)], ['Spent', money(t.cost)], ['Models', num(t.models)], ['First token (median)', secs(t.firstMs)]];
    let h = '<div class="st-tiles">' + tiles.map(([k, v]) => '<div class="st-tile"><div class="k">' + esc(k) + '</div><div class="v">' + v + '</div></div>').join('') + '</div>';
    if (!d.models.length) return h + empty('Nothing recorded yet. Every request and run from now on is measured here: the wait to the first token, the writing speed, what the prompt cache served, retries, cut-offs, and how each run ended.');
    h += '<p class="st-note">Medians per model. The wait to the first token includes the model\'s thinking; writing speed is counted from the first token on. Cache is the share of input tokens the provider served from its prompt cache, where it says.</p>';
    h += table([['Model'], ['Runs'], ['Requests'], ['First token', 'Median wait from sending to the first text, thinking or tool call'], ['Writing speed', 'Median output tokens a second after the first token'], ['Cache', 'Input tokens served from the prompt cache'], ['Run cost', 'Median cost of a run']],
      d.models.map((m) => [esc(lbl(m.model)), num(m.runs), num(m.requests), secs(m.firstMs), tps(m.speed), pct(m.cacheRate), money(m.runCost)]));
    return h;
  }

  function models(d) {
    if (!d.models.length) return empty('No models measured in this period.');
    return '<p class="st-note">Every measure is per model over the period. Misses count requests over 8k tokens where the provider said it served nothing from its cache; cut-offs are answers that hit the output limit.</p>'
      + table([['Model'], ['Providers'], ['Requests'], ['First token'], ['Request'], ['Writing speed'], ['Cache'], ['Misses'], ['Retries'], ['Cut-offs'], ['Runs'], ['Run time'], ['Run cost'], ['Tools / run'], ['Tool failures'], ['Finished'], ['Stopped'], ['Errors']],
        d.models.map((m) => [esc(lbl(m.model)), esc(m.providers.join(', ') || '—'), num(m.requests), secs(m.firstMs), secs(m.requestMs), tps(m.speed), pct(m.cacheRate),
          m.cacheMisses ? '<span class="bad">' + m.cacheMisses + '</span>' : '0', num(m.retries), m.cutOffs ? '<span class="bad">' + m.cutOffs + '</span>' : '0',
          num(m.runs), mins(m.runMs), money(m.runCost), m.runTools == null ? dash : num(Math.round(m.runTools)), pct(m.toolFailRate), num(m.done), num(m.cancelled), m.errors + m.limits ? '<span class="bad">' + (m.errors + m.limits) + '</span>' : '0']));
  }

  function runs(d) {
    if (!d.runs.length) return empty('No runs in this period.');
    return table([['When'], ['Project'], ['Model'], ['Coder', 'Team: the model that wrote the code'], ['Time'], ['Cost'], ['Tokens'], ['Tools'], ['Edits'], ['Failed tools'], ['Ended']],
      d.runs.map((r) => { const e = endText[r.end] || [r.end || '?', 'muted'];
        return [esc(when(r.at)), esc(r.project || ''), esc(lbl(r.model)), r.coder ? esc(lbl(r.coder)) : dash, mins(r.ms), money(r.cost), num(r.tokens), num(r.tools), num(r.edits),
          r.toolFails ? '<span class="bad">' + r.toolFails + '</span>' : '0', '<span class="' + e[1] + '">' + esc(e[0]) + '</span>']; }));
  }

  function requests(d) {
    if (!d.requests.length) return empty('No requests in this period.');
    return '<p class="st-note">The latest requests, newest first. A sub-agent\'s or Team coder\'s requests are marked.</p>'
      + table([['When'], ['Model'], ['Provider'], ['First token'], ['Whole request'], ['Out'], ['Speed'], ['Cached / input'], ['Tries'], ['Ended']],
        d.requests.map((r) => {
          const gen = r.firstMs != null ? r.ms - r.firstMs : 0;
          const sp = r.firstMs != null && gen > 250 && r.output ? r.output / (gen / 1000) : null;
          const cache = r.cached == null ? '<span class="muted">not reported</span> / ' + num(r.input)
            : (r.cached === 0 && r.input > 8000 ? '<span class="bad">0</span>' : num(r.cached)) + ' / ' + num(r.input);
          return [esc(when(r.at)), esc(lbl(r.model)) + (r.sub ? ' <span class="muted">(sub)</span>' : ''), esc(r.provider || '—'), secs(r.firstMs), secs(r.ms), num(r.output), tps(sp), cache,
            r.tries > 1 ? '<span class="bad">' + r.tries + '</span>' : '1', r.finish === 'length' ? '<span class="bad">cut off</span>' : esc(r.finish || '—')];
        }));
  }

  // Compare: one baseline, the others beside it with the difference (Hub's headToHead).
  const METRICS = [
    ['First token', 'firstMs', secs, -1], ['Whole request', 'requestMs', secs, -1], ['Writing speed', 'speed', tps, 1],
    ['Cache', 'cacheRate', pct, 1], ['Run time', 'runMs', mins, -1], ['Run cost', 'runCost', money, -1],
    ['Tools / run', 'runTools', (v) => (v == null ? dash : num(Math.round(v))), 0], ['Tool failures', 'toolFailRate', pct, -1],
  ];
  function compare(d) {
    if (d.models.length < 2) return empty('Compare needs at least two models measured in this period.');
    const ids = d.models.map((m) => m.model);
    if (!ids.includes(S.base)) S.base = ids[0];
    for (const o of [...S.others]) if (!ids.includes(o) || o === S.base) S.others.delete(o);
    if (!S.others.size) ids.filter((i) => i !== S.base).slice(0, 2).forEach((i) => S.others.add(i));
    const byId = new Map(d.models.map((m) => [m.model, m]));
    const base = byId.get(S.base);
    const picked = [base, ...[...S.others].map((i) => byId.get(i))];
    let h = '<div class="st-pick"><span>Baseline</span><select id="stBase">' + ids.map((i) => '<option value="' + esc(i) + '"' + (i === S.base ? ' selected' : '') + '>' + esc(lbl(i)) + '</option>').join('') + '</select><span>against</span>'
      + ids.filter((i) => i !== S.base).map((i) => '<label><input type="checkbox" data-m="' + esc(i) + '"' + (S.others.has(i) ? ' checked' : '') + '>' + esc(lbl(i)) + '</label>').join('') + '</div>';
    h += '<p class="st-note">Medians over the period, each beside the baseline: the difference and its percentage, green where it is better. Few runs make a shaky median; the counts are in the first rows.</p>';
    const head = [['Measure']].concat(picked.map((m, i) => [lbl(m.model) + (i ? '' : ' (baseline)')]));
    const rows = [['Runs', ...picked.map((m) => num(m.runs))], ['Requests', ...picked.map((m) => num(m.requests))]];
    for (const [name, key, fmt, better] of METRICS) {
      rows.push([esc(name), ...picked.map((m, i) => {
        const v = m[key], b = base[key];
        if (v == null) return dash;
        if (i === 0 || b == null || !better) return fmt(v);
        const delta = v - b, good = better > 0 ? delta > 0 : delta < 0;
        const p = b ? ' (' + (delta >= 0 ? '+' : '') + Math.round((delta * 100) / b) + '%)' : '';
        return fmt(v) + '<small class="' + (delta === 0 ? '' : good ? 'better' : 'worse') + '">' + (delta >= 0 ? '+' : '−') + String(fmt(Math.abs(delta))).replace(/<[^>]+>/g, '') + p + '</small>';
      })]);
    }
    return h + table(head, rows);
  }

  function paint() {
    const body = $('statsBody'); if (!body) return;
    const d = S.data;
    if (!d) { body.innerHTML = empty('Loading…'); return; }
    body.innerHTML = ({ overview, models, runs, requests, compare }[S.tab] || overview)(d);
    if (S.tab === 'compare') {
      const sel = $('stBase'); if (sel) sel.onchange = () => { S.base = sel.value; S.others.delete(S.base); paint(); };
      body.querySelectorAll('input[data-m]').forEach((c) => { c.onchange = () => { if (c.checked) S.others.add(c.dataset.m); else S.others.delete(c.dataset.m); paint(); }; });
    }
    $('statsSub').textContent = 'Measured from your own runs in VoxAI Coder' + (d.totals.requests ? ' · ' + d.totals.requests.toLocaleString() + ' requests, ' + d.totals.runs.toLocaleString() + ' runs' : '');
  }
  async function load() {
    S.data = null; paint();
    try { S.data = await window.voxai.statsSummary(S.days); } catch (e) { S.data = null; $('statsBody').innerHTML = empty('Could not read the statistics: ' + esc(e && e.message)); return; }
    paint();
  }
  function open() { $('statsModalBg').classList.add('show'); load(); }
  function close() { $('statsModalBg').classList.remove('show'); }

  const bg = $('statsModalBg'); if (!bg) return;
  $('btnStats').onclick = open;
  $('btnStatsX').onclick = close;
  bg.addEventListener('click', (e) => { if (e.target === bg) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && bg.classList.contains('show')) { e.stopImmediatePropagation(); close(); } }, true);
  $('statsDays').onchange = (e) => { S.days = Number(e.target.value) || 0; load(); };
  $('statsTabs').querySelectorAll('button').forEach((b) => { b.onclick = () => {
    S.tab = b.dataset.t; $('statsTabs').querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b)); paint(); }; });
  window.voxStats = { open, close };
})();
