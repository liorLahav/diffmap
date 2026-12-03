/* diffmap UI: plain JS, no build. Routes: #/ (overview), #/flow/<id>, #/files/<path> */
const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem('dm:' + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('dm:' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};
const S = {
  wts: [], roots: [], wt: store.get('wt', null), base: '', review: null, files: new Map(), open: new Set(),
  sig: null, cv: -1, lastSigChange: 0, auto: store.get('auto', true), autoFired: null, fileMode: 'skim', filter: '',
};
const U = id => S.review?.units[id];
const api = async (path, params = {}, opts) => {
  const u = new URL(path, location.origin);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v ?? '');
  const r = await fetch(u, opts);
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
};
const P = () => ({ wt: S.wt, base: S.base });

const monacoReady = new Promise(res => {
  require.config({ paths: { vs: '/vs' } });
  require(['vs/editor/editor.main'], () => { monaco.editor.setTheme('vs-dark'); res(monaco); });
});
mermaid.initialize({ startOnLoad: false, theme: 'dark', securityLevel: 'loose', flowchart: { htmlLabels: true, curve: 'basis', useMaxWidth: false }, themeVariables: { fontSize: '13px', fontFamily: "'Segoe UI', system-ui, sans-serif" } });

// ---------- fact text / chips ----------
const KIND = { route: 'ROUTE', async: 'JOB / EVENT', migration: 'MIGRATION', schema: 'SCHEMA', logic: 'CHANGED LOGIC' };
function factText(f) {
  switch (f.kind) {
    case 'route': return f.target;
    case 'trigger': return 'on ' + f.target;
    case 'publish': return '→ ' + f.target;
    case 'db': return `${f.op === 'write' ? 'writes' : 'reads'} ${f.target}`;
    case 'http': return f.target;
    case 'migration': return `${f.op ?? 'changes'} table ${f.target}`;
    case 'schema': return 'model ' + f.target;
  }
}
const chip = f => `<span class="chip c-${f.kind}" title="${esc(f.kind)}">${esc(factText(f))}</span>`;
const uniqFacts = fs => fs.filter((f, i) => fs.findIndex(x => x.kind === f.kind && x.target === f.target && x.op === f.op) === i);

// ---------- data loading ----------
async function loadWorktrees(force) {
  try {
    const r = await api('/api/worktrees', force ? { force: 1 } : {});
    S.wts = r.worktrees; S.roots = r.roots;
    if (!S.wt || !S.wts.some(w => w.path === S.wt)) S.wt = (S.wts.find(w => w.changes || w.ahead) ?? S.wts[0])?.path ?? null;
    renderSide();
  } catch (e) { $('#wts').innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
}

async function loadReview() {
  if (!S.wt) { $('#view').innerHTML = '<div class="empty">No git repos found. Add a folder on the left.</div>'; return; }
  S.base = store.get('base:' + S.wt, '');
  renderTop();
  try {
    const r = await api('/api/review', P());
    if (S.review?.sig !== r.sig) { S.files.clear(); if (S.sig) S.lastSigChange = Date.now(); }
    S.review = r; S.sig = r.sig; S.cv = r.claude.version;
  } catch (e) {
    S.review = null;
    $('#view').innerHTML = `<div class="empty">Could not read this diff: ${esc(e.message)}</div>`;
    renderTop();
    return;
  }
  renderTop();
  await route(true);
  maybeAutoSummarize();
}

async function fileData(path) {
  if (!S.files.has(path)) S.files.set(path, api('/api/file', { ...P(), path }));
  return S.files.get(path);
}

function maybeAutoSummarize() {
  const c = S.review?.claude;
  if (!S.auto || !c?.enabled || !c.missing || c.state === 'running' || S.autoFired === S.sig) return;
  if (Date.now() - S.lastSigChange < 15000) return; // wait until Claude Code stops editing for a bit
  S.autoFired = S.sig;
  summarizeNow();
}
async function summarizeNow() {
  try { const j = await api('/api/summarize', P(), { method: 'POST' }); S.review.claude = { ...S.review.claude, ...j }; renderTop(); } catch (e) { console.warn(e); }
}

// live updates: diff changes and finished Claude jobs
setInterval(async () => {
  if (!S.wt || document.hidden || !S.review) return;
  try {
    const s = await api('/api/sig', P());
    if (s.sig !== S.sig || s.claude.version !== S.cv) {
      const live = $('#live'); if (live) { live.classList.add('flash'); setTimeout(() => live.classList.remove('flash'), 600); }
      await loadReview();
    } else maybeAutoSummarize();
  } catch { /* server restarting */ }
}, 3000);
setInterval(() => loadWorktrees(), 15000);

// ---------- sidebar ----------
function renderSide() {
  const item = w => `<div class="wt ${w.path === S.wt ? 'on' : ''}" data-wt="${esc(w.path)}" title="${esc(w.path)}">
      ${w.changes ? `<span class="badge" title="uncommitted files">${w.changes}</span>` : ''}${w.ahead ? `<span class="badge up" title="commits not on main">${w.ahead}↑</span>` : ''}
      <span class="br">${esc(w.branch)}</span><div class="p">${esc(w.path)}</div></div>`;
  const group = list => {
    const by = {};
    list.forEach(w => (by[w.repo] ??= []).push(w));
    return Object.entries(by).map(([repo, ws]) => `<div class="repo">${esc(repo)}</div>${ws.map(item).join('')}`).join('');
  };
  const active = S.wts.filter(w => w.changes || w.ahead || w.path === S.wt);
  const clean = S.wts.filter(w => !active.includes(w));
  $('#wts').innerHTML = group(active) + (clean.length ? `<details class="clean"><summary>No changes (${clean.length})</summary>${group(clean)}</details>` : '');
  $('#roots').innerHTML = S.roots.map(r => `<div><span>${esc(r)}</span><a data-rmroot="${esc(r)}" title="remove">✕</a></div>`).join('');
}

// ---------- header ----------
function renderTop() {
  const w = S.wts.find(x => x.path === S.wt);
  const r = S.review, c = r?.claude;
  const pill = !c ? '' : !c.enabled ? '<span class="pill" title="set DIFFMAP_CLAUDE=1">Claude off</span>'
    : c.state === 'running' ? '<span class="pill running">Claude is summarizing…</span>'
    : c.state === 'error' ? `<span class="pill error" title="${esc(c.error)}">Claude failed (hover)</span>`
    : c.missing ? `<span class="pill">${c.missing} summaries pending</span>` : '<span class="pill done">Claude summaries ✓</span>';
  $('#top').innerHTML = `
    <div class="title">${w ? `${esc(w.repo)} · <span class="branch">${esc(w.branch)}</span>` : ''}</div>
    <label>compare to <input id="base" value="${esc(S.base)}" placeholder="auto (main) — or branch, or a..b" title="Empty = merge-base with main + uncommitted work. A branch name = merge-base with it. a..b = commit range."></label>
    ${r ? `<span class="muted">${esc(r.base.label)}</span><span class="stats">${r.stats.files} files <span class="a">+${r.stats.add}</span> <span class="d">−${r.stats.del}</span></span>` : ''}
    <span class="spacer"></span>
    ${pill}
    ${c?.enabled ? `<button class="ghost" id="sumBtn" ${c.state === 'running' ? 'disabled' : ''}>Summarize with Claude</button>
      <label title="Run Claude Code automatically once the diff has been quiet for 15s"><input type="checkbox" id="auto" ${S.auto ? 'checked' : ''}> auto</label>` : ''}
    <span class="live" id="live" title="refreshes when files change">● live</span>`;
  const hash = location.hash || '#/';
  $('#tabs').innerHTML = [['#/', 'Overview', !hash.startsWith('#/files')], ['#/files/', 'Files', hash.startsWith('#/files')]]
    .map(([h, t, on]) => `<a href="${h}" class="${on ? 'on' : ''}">${t}</a>`).join('');
}

// ---------- routing ----------
let lastRoute = '';
async function route(keepScroll) {
  if (!S.review) return;
  const view = $('#view');
  const raw = location.hash || '#/';
  const h = decodeURIComponent(raw.split('?')[0]);
  const scroll = keepScroll && raw === lastRoute ? view.scrollTop : 0;
  lastRoute = raw;
  renderTop();
  if (h.startsWith('#/flow/')) await renderFlow(h.slice(7));
  else if (h.startsWith('#/files/')) await renderFiles(h.slice(8));
  else await renderOverview();
  view.scrollTop = scroll;
}
window.addEventListener('hashchange', () => route(false));
const go = h => { location.hash = h; };
const goFlow = id => go('#/flow/' + encodeURIComponent(id));
const goFile = (p, line) => go('#/files/' + encodeURIComponent(p) + (line ? '?line=' + line : ''));

// ---------- overview ----------
function fallbackHeadline(r) {
  const n = k => r.flows.filter(f => f.kind === k && f.status !== 'affected').length;
  const parts = [[n('route'), 'route', 'routes'], [n('async'), 'job/event handler', 'job/event handlers'], [n('migration'), 'migration', 'migrations'],
    [n('schema'), 'schema change', 'schema changes'], [n('logic'), 'file with other changed logic', 'files with other changed logic']]
    .filter(([c]) => c).map(([c, one, many]) => `${c} ${c > 1 ? many : one}`);
  return parts.length ? `Touches ${parts.join(', ')}.` : 'No routes, jobs or DB changes found. See the files below.';
}

function card(f, i) {
  const chain = f.units.slice(0, 4).map(id => U(id)?.name).filter(Boolean).join(' → ') + (f.units.length > 4 ? ` → +${f.units.length - 4}` : '');
  const changedN = f.units.filter(id => U(id)?.change).length;
  const fx = uniqFacts(f.facts.filter(x => x.kind !== 'route' && x.kind !== 'trigger')).slice(0, 7).map(chip).join('');
  return `<div class="card k-${f.kind}" data-flow="${esc(f.id)}">
    <div class="num">${i + 1}</div>
    <div class="body">
      <div class="row1"><span class="kind k-${f.kind}">${KIND[f.kind]}</span><span class="title">${esc(f.title)}</span><span class="st st-${f.status}">${f.status}</span></div>
      <div class="sum">${f.ai ? esc(f.ai) : `<span class="muted">${esc(chain)}</span>`}</div>
      ${f.ai ? `<div class="chain">${esc(chain)}</div>` : ''}
      <div class="fx">${fx}<span class="muted">${changedN} of ${f.units.length} code units changed</span></div>
    </div></div>`;
}

async function renderOverview() {
  const r = S.review;
  const main = r.flows.filter(f => f.status !== 'affected'), affected = r.flows.filter(f => f.status === 'affected');
  const all = r.flows.flatMap(f => f.facts);
  const count = (pred) => new Set(all.filter(pred).map(f => f.target)).size;
  const big = [
    [main.filter(f => f.kind === 'route' && f.status === 'new').length, 'new routes', 'route'],
    [main.filter(f => f.kind === 'route' && f.status === 'changed').length, 'changed routes', 'route'],
    [affected.length, 'unchanged routes/jobs affected', 'route'],
    [main.filter(f => f.kind === 'async').length, 'jobs / event handlers', 'async'],
    [count(f => f.kind === 'publish'), 'queues / events sent', 'async'],
    [main.filter(f => f.kind === 'migration' || f.kind === 'schema').length, 'DB migrations / schema', 'migration'],
    [count(f => f.kind === 'db' && f.op === 'write'), 'tables written', 'db'],
    [count(f => f.kind === 'http'), 'outside calls', 'http'],
  ].filter(([n]) => n).map(([n, t, k]) => `<span class="chip big c-${k}">${n} ${t}</span>`).join('');
  const inFlow = new Set(r.flows.flatMap(f => f.units.map(id => U(id)?.file)));
  const rest = r.files.filter(f => !inFlow.has(f.path));
  const groups = {};
  rest.forEach(f => (groups[f.kind] ??= []).push(f));
  const ORDER = ['logic', 'wiring', 'types', 'schema', 'migrations', 'tests', 'config', 'docs', 'other', 'noise'];
  const LABEL = { logic: 'Code not reached by any flow (imports, small edits)', wiring: 'Wiring (modules, entry files)', types: 'Types / DTOs', schema: 'API / DB schema', migrations: 'Migrations', tests: 'Tests', config: 'Config', docs: 'Docs', other: 'Other', noise: 'Generated / lock files' };
  $('#view').innerHTML = `
    <div class="headline">${r.headline ? esc(r.headline) : esc(fallbackHeadline(r))}</div>
    ${!r.headline && r.claude.enabled ? '<div class="muted">Plain-English summaries appear when Claude finishes.</div>' : ''}
    <div class="chips">${big}</div>
    <h2>Read in this order (${main.length})</h2>
    <div class="cards">${main.map(card).join('') || '<div class="muted">Nothing here: no changed code reached from a route, job or migration.</div>'}</div>
    ${affected.length ? `<details class="more"><summary>${affected.length} unchanged route/job${affected.length > 1 ? 's' : ''} that now run changed code</summary>
      <div class="cards">${affected.map((f, i) => card(f, main.length + i)).join('')}</div></details>` : ''}
    <h2>Map</h2>
    <div class="legend"><span class="chip c-route">route</span><span class="chip c-async">job / queue / event (dashed = async)</span><span class="chip c-db">DB table</span><span class="chip c-migration">migration / schema</span><span class="chip c-http">outside service</span><span class="chip c-logic">changed file</span></div>
    <div class="diagram" id="map"></div>
    <h2>Also changed (${rest.length} files)</h2>
    ${ORDER.filter(k => groups[k]).map(k => `<details class="filegroup"><summary>${LABEL[k]} (${groups[k].length})</summary>
      ${groups[k].map(f => `<div class="f"><a data-file="${esc(f.path)}"><span class="s-${f.status}">${f.status}</span> ${esc(f.path)}</a> <span class="muted">+${f.add} −${f.del}</span></div>`).join('')}</details>`).join('') || '<div class="muted">Nothing else.</div>'}`;
  await drawMap();
}

// ---------- mermaid ----------
const L = s => String(s ?? '').replace(/"/g, "'").replace(/</g, '‹').replace(/>/g, '›').replace(/#/g, '♯');
const short = (s, n = 70) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s ?? '');
const CLASSDEFS = `
classDef add fill:#1f3d2b,stroke:#3fb950,color:#e6edf3
classDef chg fill:#1d2f4d,stroke:#3794ff,color:#e6edf3
classDef same fill:#262626,stroke:#555,color:#9a9a9a
classDef route fill:#0b3b57,stroke:#4fc1ff,color:#e6f6ff
classDef async fill:#3b1f45,stroke:#c586c0,color:#f5e6f5,stroke-dasharray:5 3
classDef db fill:#3a3520,stroke:#dcdcaa,color:#f5f5dc
classDef mig fill:#4a2020,stroke:#f48771,color:#ffe5e0
classDef ext fill:#123b36,stroke:#4ec9b0,color:#e0fff8`;
function factNode(f) {
  const t = L(factText(f));
  switch (f.kind) {
    case 'route': return [`(["${t}"])`, 'route'];
    case 'trigger': return [`{{"${t}"}}`, 'async'];
    case 'publish': return [`[/"${L(f.target)}"/]`, 'async'];
    case 'db': return [`[("${L(f.target)}")]`, 'db'];
    case 'migration': case 'schema': return [`[("${L(f.target)}")]`, 'mig'];
    case 'http': return [`>"${t}"]`, 'ext'];
  }
}
const verb = f => f.kind === 'db' ? (f.op === 'write' ? 'writes' : 'reads') : f.kind === 'publish' ? 'sends' : f.kind === 'migration' ? (f.op ?? 'alters') : f.kind === 'schema' ? 'defines' : f.kind === 'http' ? 'calls' : '';
const flowOfTrigger = target => S.review.flows.find(x => x.facts.some(y => y.kind === 'trigger' && y.target === target && y.unit === x.entry));

let mid = 0;
async function drawMermaid(el, src, clicks) {
  try {
    const { svg, bindFunctions } = await mermaid.render('mm' + (++mid), src);
    el.innerHTML = svg;
    bindFunctions?.(el);
  } catch (e) { el.innerHTML = `<pre class="err">${esc(e.message)}\n\n${esc(src)}</pre>`; return; }
  el.querySelectorAll('g.node').forEach(g => {
    const m = /flowchart-(n\d+)-\d+$/.exec(g.id);
    const fn = m && clicks[m[1]];
    if (fn) { g.style.cursor = 'pointer'; g.addEventListener('click', fn); }
  });
}
function graph(dir) {
  const lines = [`flowchart ${dir}`], ids = new Map(), edges = new Set(), clicks = {};
  const id = k => { if (!ids.has(k)) ids.set(k, 'n' + ids.size); return ids.get(k); };
  return {
    lines, clicks, has: k => ids.has(k), id,
    node(k, shape, cls, click) { if (ids.has(k)) return id(k); const n = id(k); lines.push(`${n}${shape}:::${cls}`); if (click) clicks[n] = click; return n; },
    edge(a, b, label, dashed) { const key = a + b + label; if (edges.has(key) || a === b) return; edges.add(key); lines.push(`${a} ${dashed ? '-.->' : '-->'}${label ? `|"${L(label)}"|` : ''} ${b}`); },
    src() { return lines.join('\n') + CLASSDEFS; },
  };
}

async function drawMap() {
  const r = S.review, g = graph('LR');
  const flows = r.flows.filter(f => f.status !== 'affected').concat(r.flows.filter(f => f.status === 'affected').slice(0, 8));
  const fileNode = path => g.node('F' + path, `["${L(path.split('/').pop())}<br/><span style='font-size:10px;opacity:.6'>${L(path.split('/').slice(0, -1).join('/'))}</span>"]`,
    r.files.find(f => f.path === path)?.status === 'A' ? 'add' : r.files.some(f => f.path === path) ? 'chg' : 'same', () => goFile(path));
  for (const f of flows) {
    const entry = U(f.entry);
    if (!entry) continue;
    const keep = f.units.filter(id => U(id)?.change || id === f.entry);
    for (const ef of f.facts.filter(x => (x.kind === 'route' || x.kind === 'trigger') && x.unit === f.entry)) {
      const [shape, cls] = factNode(ef);
      g.edge(g.node('E' + ef.target, shape, cls, () => goFlow(f.id)), fileNode(entry.file), '', ef.kind === 'trigger');
    }
    keep.forEach(id => fileNode(U(id).file));
    for (const [a, b] of f.edges) if (keep.includes(a) && keep.includes(b) && U(a).file !== U(b).file) g.edge(g.id('F' + U(a).file), g.id('F' + U(b).file), '');
    for (const x of f.facts) {
      if (x.kind === 'route' || x.kind === 'trigger' || !keep.includes(x.unit)) continue;
      const [shape, cls] = factNode(x);
      const handler = x.kind === 'publish' ? flowOfTrigger(x.target) : null;
      const n = g.node('R' + x.kind + x.target, shape, cls, handler ? () => goFlow(handler.id) : null);
      g.edge(fileNode(U(x.unit).file), n, verb(x), x.kind === 'publish');
    }
  }
  if (g.lines.length === 1) { $('#map').innerHTML = '<div class="muted">Nothing to map.</div>'; return; }
  await drawMermaid($('#map'), g.src(), g.clicks);
}

// ---------- code rendering ----------
async function codeHtml(rows, lang) {
  if (!rows.length) return '';
  let lines;
  try {
    const m = await monacoReady;
    lines = (await m.editor.colorize(rows.map(r => r.s).join('\n'), lang, { tabSize: 2 })).split(/<br\s*\/?>/);
  } catch { lines = rows.map(r => esc(r.s)); }
  return `<div class="code">${rows.map((r, i) => `<div class="ln t${r.t === ' ' ? 's' : r.t === '+' ? 'a' : 'd'}"><span class="no">${r.o ?? ''}</span><span class="no">${r.n ?? ''}</span><span class="mk">${r.t === ' ' ? '' : r.t}</span><span class="src">${lines[i] ?? ''}</span></div>`).join('')}</div>`;
}
const foldHtml = (key, sig, what, n, changed) => `<div class="fold ${changed ? 'changed' : ''}" data-open="${esc(key)}" title="click to show the code">
  <span class="arrow">▸</span><code>${esc(sig)}</code><span class="what">${esc(what ?? '')}</span><span class="lines">${n} line${n === 1 ? '' : 's'}${changed ? ' · changed' : ''}</span></div>`;

// ---------- flow reader ----------
async function renderFlow(fid) {
  const f = S.review.flows.find(x => x.id === fid);
  if (!f) { go('#/'); return; }
  const view = $('#view');
  view.innerHTML = `
    <div class="crumbs"><a href="#/">← Overview</a></div>
    <div class="flowhead"><span class="kind k-${f.kind}">${KIND[f.kind]}</span><h1>${esc(f.title)}</h1><span class="st st-${f.status}">${f.status}</span></div>
    ${f.ai ? `<div class="sum">${esc(f.ai)}</div>` : ''}
    <div class="fx">${uniqFacts(f.facts.filter(x => x.kind !== 'route' && x.kind !== 'trigger')).map(chip).join('')}</div>
    <div class="split"><div class="diagram" id="fd"></div><div id="units">${f.units.map(id => unitShell(id)).join('')}</div></div>`;
  const g = graph('TD');
  for (const ef of f.facts.filter(x => (x.kind === 'route' || x.kind === 'trigger') && x.unit === f.entry)) {
    const [shape, cls] = factNode(ef);
    const producer = ef.kind === 'trigger' && S.review.flows.find(x => x.id !== f.id && x.facts.some(y => y.kind === 'publish' && y.target === ef.target));
    g.node('E' + ef.target, shape, cls, producer ? () => goFlow(producer.id) : null);
  }
  for (const id of f.units) {
    const u = U(id);
    g.node('U' + id, `["${L(u.name)}<br/><span style='font-size:11px;opacity:.75'>${L(short(u.ai || u.summary, 60))}</span>"]`, u.change === 'added' ? 'add' : u.change ? 'chg' : 'same', () => jumpUnit(id));
  }
  for (const ef of f.facts.filter(x => (x.kind === 'route' || x.kind === 'trigger') && x.unit === f.entry)) g.edge(g.id('E' + ef.target), g.id('U' + f.entry), '', ef.kind === 'trigger');
  for (const [a, b] of f.edges) g.edge(g.id('U' + a), g.id('U' + b), 'calls');
  for (const x of f.facts) {
    if ((x.kind === 'route' || x.kind === 'trigger') && x.unit === f.entry) continue;
    const [shape, cls] = factNode(x);
    const handler = x.kind === 'publish' ? flowOfTrigger(x.target) : null;
    g.edge(g.id('U' + x.unit), g.node('R' + x.kind + x.target, shape, cls, handler ? () => goFlow(handler.id) : null), verb(x), x.kind === 'publish');
  }
  drawMermaid($('#fd'), g.src(), g.clicks);
  await Promise.all(f.units.map(fillUnit));
}

function unitShell(id) {
  const u = U(id);
  return `<div class="unit" data-unit="${esc(id)}">
    <div class="uh"><b>${esc(u.name)}</b><a class="loc" data-file="${esc(u.file)}" data-line="${u.start}">${esc(u.file)}:${u.start}</a>
      <span class="st st-${u.change ?? 'unchanged'}">${u.change ?? 'unchanged'}</span>${uniqFacts(u.facts).map(chip).join('')}</div>
    <div class="usum">${u.ai ? '<span class="ai" title="written by Claude">✦</span>' : ''}${esc(u.ai || u.summary)}</div>
    <div class="ub"></div></div>`;
}
const jumpUnit = id => {
  const el = [...document.querySelectorAll('.unit')].find(e => e.dataset.unit === id);
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1200);
};

async function fillUnit(id) {
  const u = U(id);
  const el = [...document.querySelectorAll('.unit')].find(e => e.dataset.unit === id)?.querySelector('.ub');
  if (!el) return;
  const fd = await fileData(u.file).catch(() => null);
  const range = fd?.unitRows[id];
  if (!range) { el.innerHTML = '<div class="collapse">code not available</div>'; return; }
  const rows = fd.rows.slice(range[0], range[1] + 1);
  const key = 'unit:' + id;
  const open = u.core ? !S.open.has('closed:' + id) : S.open.has(key);
  el.innerHTML = open
    ? `${u.core ? '' : `<div class="collapse" data-open="${esc(key)}">▾ hide code</div>`}${await codeHtml(rows, fd.lang)}`
    : foldHtml(u.core ? 'closed:' + id : key, u.sig || u.name, u.core ? '(hidden)' : 'show code', rows.length, !!u.change);
}

// ---------- files ----------
async function renderFiles(path) {
  const r = S.review;
  const files = r.files;
  if (!path && files.length) path = (files.find(f => f.kind === 'logic') ?? files[0]).path;
  const ORDER = ['logic', 'migrations', 'schema', 'wiring', 'types', 'tests', 'config', 'docs', 'other', 'noise'];
  const q = S.filter.toLowerCase();
  const list = ORDER.map(k => {
    const fs = files.filter(f => f.kind === k && f.path.toLowerCase().includes(q));
    return fs.length ? `<div class="g">${k} (${fs.length})</div>` + fs.map(f => `<div class="fi ${f.path === path ? 'on' : ''}" data-file="${esc(f.path)}" title="${esc(f.path)}">
      <span class="s-${f.status}">${f.status}</span><span class="nm">${esc(f.path)}</span><span class="muted">+${f.add} −${f.del}</span></div>`).join('') : '';
  }).join('');
  const meta = files.find(f => f.path === path);
  const inFlows = r.flows.filter(f => f.units.some(id => U(id)?.file === path));
  $('#view').innerHTML = `<div class="files">
    <div class="flist"><input id="ffilter" placeholder="Filter files" value="${esc(S.filter)}">${list || '<div class="empty">No changed files.</div>'}</div>
    <div class="fpane">${path ? `
      <div class="fhead"><span class="path">${esc(path)}</span>${meta ? `<span class="s-${meta.status}">${meta.status}</span><span class="muted">+${meta.add} −${meta.del}</span>` : '<span class="st st-unchanged">unchanged</span>'}
        <span class="spacer"></span>
        <button class="ghost ${S.fileMode === 'skim' ? 'on' : ''}" data-mode="skim">Skim</button><button class="ghost ${S.fileMode === 'diff' ? 'on' : ''}" data-mode="diff">Full diff</button></div>
      ${inFlows.length ? `<div class="fx">Part of: ${inFlows.map(f => `<a data-flow="${esc(f.id)}" class="chip c-${f.kind === 'async' ? 'async' : f.kind === 'route' ? 'route' : f.kind === 'logic' ? 'logic' : 'migration'}">${esc(short(f.title, 50))}</a>`).join('')}</div><br>` : ''}
      <div id="fbody"></div>` : ''}</div></div>`;
  if (!path) return;
  const fd = await fileData(path).catch(e => ({ error: e.message }));
  const body = $('#fbody');
  if (fd.error || !fd.loaded) { body.innerHTML = `<div class="empty">${esc(fd.error ?? (meta?.binary ? 'Binary file.' : 'Generated / lock file: not loaded.'))}</div>`; return; }
  if (S.fileMode === 'diff') return showMonaco(body, fd);
  const parts = await Promise.all(fd.blocks.map(async (b, i) => {
    if (b.hidden) return '';
    const u = b.unit && U(b.unit);
    const key = `blk:${path}:${b.unit ?? i}`;
    const rows = fd.rows.slice(b.from, b.to + 1);
    const open = b.code ? !S.open.has('closed:' + key) : S.open.has(key);
    if (open) return `${b.code ? '' : `<div class="collapse" data-open="${esc(key)}">▾ fold</div>`}${await codeHtml(rows, fd.lang)}`;
    return foldHtml(b.code ? 'closed:' + key : key, u ? (u.sig || u.name) : b.label, u ? (u.ai || u.summary) : '', rows.length, b.changed);
  }));
  body.innerHTML = `<div class="box">${parts.join('')}</div>`;
  const line = +new URLSearchParams(location.hash.split('?')[1] ?? '').get('line');
  if (line) [...body.querySelectorAll('.ln')].find(el => el.children[1].textContent === String(line))?.scrollIntoView({ block: 'center' });
}

let diffEditor;
async function showMonaco(body, fd) {
  body.innerHTML = '<div id="monaco"></div>';
  const m = await monacoReady;
  diffEditor?.dispose();
  diffEditor = m.editor.createDiffEditor($('#monaco'), { readOnly: true, automaticLayout: true, theme: 'vs-dark', renderSideBySide: true, hideUnchangedRegions: { enabled: true }, minimap: { enabled: false } });
  const txt = keep => fd.rows.filter(r => r.t === ' ' || r.t === keep).map(r => r.s).join('\n');
  diffEditor.setModel({ original: m.editor.createModel(txt('-'), fd.lang), modified: m.editor.createModel(txt('+'), fd.lang) });
}

// ---------- events ----------
document.addEventListener('click', async e => {
  const t = e.target.closest('[data-wt],[data-flow],[data-file],[data-open],[data-mode],[data-rmroot],#sumBtn');
  if (!t) return;
  if (t.dataset.wt) { S.wt = t.dataset.wt; store.set('wt', S.wt); S.review = null; S.sig = null; S.lastSigChange = 0; renderSide(); go('#/'); return loadReview(); }
  if (t.dataset.flow) return goFlow(t.dataset.flow);
  if (t.dataset.file) return goFile(t.dataset.file, t.dataset.line);
  if (t.dataset.mode) { S.fileMode = t.dataset.mode; return route(true); }
  if (t.dataset.rmroot) return saveRoots(S.roots.filter(r => r !== t.dataset.rmroot));
  if (t.id === 'sumBtn') { S.autoFired = S.sig; return summarizeNow(); }
  if (t.dataset.open) {
    const k = t.dataset.open;
    S.open.has(k) ? S.open.delete(k) : S.open.add(k);
    // re-render only the affected unit/file
    const unit = t.closest('.unit');
    if (unit) return fillUnit(unit.dataset.unit);
    return route(true);
  }
});
document.addEventListener('change', e => {
  if (e.target.id === 'auto') { S.auto = e.target.checked; store.set('auto', S.auto); maybeAutoSummarize(); }
  if (e.target.id === 'base') { S.base = e.target.value.trim(); store.set('base:' + S.wt, S.base); S.review = null; S.sig = null; loadReview(); }
});
document.addEventListener('input', e => {
  if (e.target.id === 'ffilter') { S.filter = e.target.value; clearTimeout(S.ft); S.ft = setTimeout(async () => { await route(true); const i = $('#ffilter'); i.focus(); i.setSelectionRange(i.value.length, i.value.length); }, 150); }
});
$('#addRoot').addEventListener('submit', e => {
  e.preventDefault();
  const v = e.target.querySelector('input').value.trim();
  if (v) saveRoots([...S.roots, v]);
  e.target.reset();
});
async function saveRoots(roots) {
  const r = await api('/api/roots', {}, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ roots }) });
  S.roots = r.roots; S.wts = r.worktrees; renderSide();
}

loadWorktrees().then(loadReview);
