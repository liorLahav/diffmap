/* diffmap UI: plain JS, no build. Routes: #/ (overview), #/flow/<id>, #/files/<path> */
const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem('dm:' + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('dm:' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};
const S = {
  en: new Map(), lint: new Map(), chat: null, pr: store.get('pr', null), prs: {}, minePRs: store.get('minePRs', true), meLogin: store.get('me', ''), wts: [], roots: [], wt: store.get('wt', null), base: '', review: null, files: new Map(), open: new Set(),
  sig: null, cv: -1, lastSigChange: 0, auto: store.get('auto', true), short: store.get('short', true), autoFired: null, fileMode: 'skim', filter: '', groupBy: store.get('groupBy', 'task'), taskOrder: store.get('taskOrder', 'layer'),
};
const U = id => S.review?.units[id];
const say = u => u.note || u.ai || u.summary;
const sayMark = u => u.note ? '<span class="ai" title="from the session notes">✎</span>' : u.ai ? '<span class="ai" title="written by Claude">✦</span>' : '';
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
  S.base = S.pr?.wt === S.wt ? 'pr:' + S.pr.n : store.get('base:' + S.wt, '');
  renderTop();
  try {
    const r = await api('/api/review', P());
    if (S.review?.sig !== r.sig) { S.files.clear(); S.en.clear(); if (S.sig) S.lastSigChange = Date.now(); }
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
  if (!S.files.has(path)) S.files.set(path, api('/api/file', { ...P(), path }).then(fd => { fd.rows?.forEach((r, i) => (r.i = i)); S.lint.set(path, fd.lint ?? {}); return fd; }));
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
// open pull requests of each repo, under its worktrees (read-only, from GitHub)
function prItems(repo, wt) {
  const p = S.prs[repo];
  if (!p) return '';
  if (p.error) return `<div class="prerr" title="${esc(p.error)}">PRs: ${esc(p.error.slice(0, 60))}</div>`;
  const mine = (x) => S.meLogin && x.author.toLowerCase() === S.meLogin.toLowerCase();
  const list = (p.prs ?? []).filter(x => !S.minePRs || mine(x));
  const hidden = (p.prs ?? []).length - list.length;
  return list.map(x => `<div class="wt pr ${S.pr?.wt === wt && S.pr.n === x.number && S.wt === wt ? 'on' : ''}" data-pr="${x.number}" data-prwt="${esc(wt)}" title="${esc(x.title)} — ${esc(x.author)}">
    <span class="br"><span class="prn">#${x.number}</span>${x.draft ? '<span class="muted">draft</span> ' : ''}${esc(x.title)}</span><div class="p">${esc(x.author)} · ${esc(x.head)} → ${esc(x.base)}</div></div>`).join('')
    + (hidden ? `<div class="prmore muted">${hidden} PR${hidden === 1 ? '' : 's'} by others hidden</div>` : '');
}
async function openPR(wt, n, el) {
  if (el) el.classList.add('loading');
  try { await api('/api/pr/open?' + new URLSearchParams({ wt, n }), {}, { method: 'POST' }); }
  catch (e) { if (el) el.classList.remove('loading'); return alert('Could not fetch the pull request: ' + e.message); }
  S.wt = wt; S.pr = { wt, n }; store.set('pr', S.pr); store.set('wt', wt);
  S.review = null; S.sig = null; S.lastSigChange = 0; renderSide(); go('#/'); loadReview();
}
function renderSide() {
  const item = w => `<div class="wt ${w.path === S.wt && !S.pr ? 'on' : ''}" data-wt="${esc(w.path)}" title="${esc(w.path)}">
      ${w.changes ? `<span class="badge" title="uncommitted files">${w.changes}</span>` : ''}${w.ahead ? `<span class="badge up" title="commits not on main">${w.ahead}↑</span>` : ''}
      <span class="br">${esc(w.branch)}</span><div class="p">${esc(w.path)}</div></div>`;
  for (const w of S.wts) if (!S.prs[w.repo]) {
    S.prs[w.repo] = { loading: true };
    api('/api/prs', { wt: w.path }).then(r => { S.prs[w.repo] = r; if (r.me && !S.meLogin) { S.meLogin = r.me; store.set('me', r.me); } if (r.prs?.length || r.error) renderSide(); }).catch(() => { S.prs[w.repo] = { prs: [] }; });
  }
  const group = (list, prs) => {
    const by = {};
    list.forEach(w => (by[w.repo] ??= []).push(w));
    return Object.entries(by).map(([repo, ws]) => `<div class="repo">${esc(repo)}</div>${ws.map(item).join('')}${prs ? prItems(repo, ws[0].path) : ''}`).join('');
  };
  // a repo with open PRs stays visible even when its worktrees are clean
  const active = S.wts.filter(w => w.changes || w.ahead || w.path === S.wt || S.prs[w.repo]?.prs?.some(x => !S.minePRs || x.author.toLowerCase() === S.meLogin.toLowerCase()));
  const clean = S.wts.filter(w => !active.includes(w));
  const anyPR = Object.values(S.prs).some(p => p.prs?.length);
  $('#wts').innerHTML = (anyPR ? `<div class="prfilter"><span>Pull requests</span><button class="ghost ${S.minePRs ? 'on' : ''}" data-prmine="1" title="PRs opened by ${esc(S.meLogin || '?')}">Mine</button><button class="ghost ${S.minePRs ? '' : 'on'}" data-prmine="0">All</button>
    ${S.minePRs ? `<input id="meLogin" value="${esc(S.meLogin)}" placeholder="your GitHub login" title="Your GitHub login. Change it if it is wrong.">` : ''}</div>` : '') + group(active, true) + (clean.length ? `<details class="clean"><summary>No changes (${clean.length})</summary>${group(clean)}</details>` : '');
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
    <label title="Hide types, decorators and long literals in code (hover ⋯ to see them)"><input type="checkbox" id="short" ${S.short ? 'checked' : ''}> shorten code</label>
    <button class="ghost" data-ask-repo>Ask Claude</button>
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
  else if (h.startsWith('#/task/')) await renderTask(h.slice(7));
  else if (h.startsWith('#/tour/')) await renderTour(+h.slice(7) || 0);
  else if (h.startsWith('#/files/')) await renderFiles(h.slice(8));
  else await renderOverview();
  view.scrollTop = scroll;
  fillSnips();
}
window.addEventListener('hashchange', () => route(false));
const go = h => { location.hash = h; };
const goTask = id => go('#/task/' + encodeURIComponent(id));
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

function taskCard(t, i) {
  const fl = t.flows.map(id => S.review.flows.find(f => f.id === id)).filter(f => f && f.status !== 'affected');
  const fx = uniqFacts(fl.flatMap(f => f.facts).filter(x => x.kind !== 'trigger')).slice(0, 8).map(chip).join('');
  return `<div class="card task" data-task="${esc(t.id)}">
    <div class="num">${i + 1}</div>
    <div class="body">
      <div class="row1"><span class="title">${esc(t.title)}</span>${t.asked === false ? '<span class="st st-extra" title="the user did not ask for this">not asked</span>' : ''}</div>
      ${t.summary || t.why ? `<div class="sum">${esc(t.summary || t.why)}</div>` : ''}
      ${t.summary && t.why ? `<div class="why">${esc(t.why)}</div>` : ''}
      <div class="fx">${fx}<span class="muted">${t.read.length} code unit${t.read.length === 1 ? '' : 's'} · ${t.files.length} file${t.files.length === 1 ? '' : 's'}</span></div>
    </div></div>`;
}

const LEGEND = '<div class="fxlegend"><span class="fx-db">DB</span><span class="fx-async">queue / event</span><span class="fx-http">outside call</span><span class="fx-route">route</span><span class="fx-svc">calls other code</span><span class="fx-guard">fails / stops / catches</span><span class="fx-access">checks access</span><span class="fx-cfg">reads a setting</span><span class="cutk">⋯ hidden details (point to see)</span></div>';
// layers: what part of the stack a file is, in reading order (data first)
const LAYER = { schema: ['Schema & data models', 'schema'], migrations: ['Migrations', 'migration'], dto: ['DTOs & types', 'DTO'], routes: ['Routes / API', 'route'],
  services: ['Services', 'service'], db: ['DB access', 'DB'], jobs: ['Jobs & events', 'job'], logic: ['Other logic', 'logic'], wiring: ['Wiring (modules, setup)', 'wiring'],
  config: ['Config', 'config'], tests: ['Tests', 'test'], docs: ['Docs', 'doc'], other: ['Other', 'other'], generated: ['Generated / lock files', 'generated'] };
const layerOfPath = p => S.review.files.find(f => f.path === p)?.layer ?? 'other';
const layerTag = p => { const l = layerOfPath(p); return `<span class="ltag l-${l}" title="${esc(LAYER[l][0])}">${esc(LAYER[l][1])}</span>`; };
/** [layer, items][] in layer order; key(item) gives the item's file path */
function byLayer(items, key) {
  const m = new Map(Object.keys(LAYER).map(l => [l, []]));
  for (const x of items) m.get(layerOfPath(key(x))).push(x);
  return [...m].filter(([, xs]) => xs.length);
}
async function renderTask(tid) {
  const t = S.review.tasks.find(x => x.id === tid);
  if (!t) { go('#/'); return; }
  const fl = t.flows.map(id => S.review.flows.find(f => f.id === id)).filter(Boolean);
  const withCode = new Set(t.read.map(id => U(id)?.file));
  const other = t.files.filter(p => !withCode.has(p));
  const meta = p => S.review.files.find(f => f.path === p);
  $('#view').innerHTML = `
    <div class="crumbs"><a href="#/">← Overview</a></div>
    <div class="flowhead"><h1>${esc(t.title)}</h1><button class="tourbtn small" data-tour="${tourSteps().findIndex(x => x.kind === 'task' && S.review.tasks[x.ti] === t)}">▶ Tour this part</button>${t.asked === false ? '<span class="st st-extra">not asked</span>' : ''}</div>
    ${t.summary ? `<div class="sum">${esc(t.summary)}</div>` : ''}${t.why ? `<div class="why">${esc(t.why)}</div>` : ''}
    ${t.how ? `<div class="tourq">How it was done</div><p class="tourp">${esc(t.how)}</p>` : ''}${riskList(t.risks ?? [])}
    ${fl.length ? `<div class="fx">Runs from: ${fl.map(f => `<a data-flow="${esc(f.id)}" class="chip c-${f.kind === 'async' ? 'async' : f.kind === 'route' ? 'route' : f.kind === 'logic' ? 'logic' : 'migration'}">${esc(short(f.title, 50))}</a>`).join('')}</div>` : ''}
    <div class="tourq">Files by layer</div><div class="layers">${byLayer(t.files, p => p).map(([l, ps]) => `<div class="lrow"><span class="lname l-${l}">${esc(LAYER[l][0])}</span><span>${ps.map(p => `<a data-file="${esc(p)}">${esc(p.split('/').pop())}</a>`).join(' ')}</span></div>`).join('')}</div>
    ${LEGEND}
    <div class="orderbar">Show the code <button class="ghost ${S.taskOrder === 'flow' ? '' : 'on'}" data-taskorder="layer">by layer</button><button class="ghost ${S.taskOrder === 'flow' ? 'on' : ''}" data-taskorder="flow">in the order it runs</button></div>
    <div id="units">${S.taskOrder === 'flow' ? t.read.map(unitShell).join('') : byLayer(t.read, id => U(id)?.file).map(([l, ids]) => `<h3 class="lhead l-${l}">${esc(LAYER[l][0])}</h3>${ids.map(unitShell).join('')}`).join('')}</div>
    ${other.length ? `<h2>Other files in this task</h2>${other.map(p => `<div class="f"><a data-file="${esc(p)}"><span class="s-${meta(p)?.status}">${meta(p)?.status ?? ''}</span> ${esc(p)}</a> <span class="muted">+${meta(p)?.add ?? 0} −${meta(p)?.del ?? 0}</span></div>`).join('')}` : ''}`;
  await Promise.all(t.read.map(fillUnit));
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
  const n = r.notes;
  $('#view').innerHTML = `
    <div class="headline">${esc(r.pr ? r.pr.title : n?.goal || r.headline || fallbackHeadline(r))}</div>
    ${r.pr ? prBlock(r.pr) + (r.headline ? `<div class="tourq">What the code does</div><p class="tourp">${esc(r.headline)}</p>` : '') : ''}
    ${r.tasks.length ? `<button class="tourbtn" data-tour="0">▶ Start the guided tour <span>${tourSteps().length} steps · ← → keys</span></button>` : ''}
    ${n?.error ? `<div class="warn">.diffmap/notes.json is not valid JSON: ${esc(n.error)}</div>` : ''}
    ${n?.stale?.length ? `<div class="warn">Notes are older than ${n.stale.length} changed file${n.stale.length > 1 ? 's' : ''}. Run /diffmap-notes again in that session.</div>` : ''}
    ${!n && !r.headline && r.claude.enabled ? '<div class="muted">Plain-English summaries appear when Claude finishes. Run /diffmap-notes in the session that made the change to group it by task.</div>' : ''}
    <div class="chips">${big}</div>
    <h2>${r.tasks.length} task${r.tasks.length === 1 ? '' : 's'} in this change${r.tasks[0]?.source === 'auto' ? ' <span class="muted">(grouped by feature folder; no session notes)</span>' : ''}</h2>
    <div class="cards">${r.tasks.map(taskCard).join('')}</div>
    <h2>Checks</h2><div class="checks">${checksHtml(r)}</div>
    ${n?.questions?.length ? `<h2>Check these</h2><ul class="qs">${n.questions.map(q => `<li>${esc(q)}</li>`).join('')}</ul>` : ''}
    ${n?.decisions?.length ? `<h2>Decisions you did not ask for</h2><div class="decs">${n.decisions.map(d => `<div class="dec"><b>${esc(d.chose)}</b>${d.instead ? ` <span class="muted">instead of</span> ${esc(d.instead)}` : ''}${d.why ? `<div class="muted">${esc(d.why)}</div>` : ''}${d.file ? `<a data-file="${esc(d.file)}">${esc(d.file)}</a>` : ''}</div>`).join('')}</div>` : ''}
    ${affected.length ? `<details class="more"><summary>${affected.length} unchanged route/job${affected.length > 1 ? 's' : ''} that now run changed code</summary>
      <div class="cards">${affected.map((f, i) => card(f, i)).join('')}</div></details>` : ''}
    <h2>Map</h2>
    <div class="legend"><span class="chip c-route">route</span><span class="chip c-async">job / queue / event (dashed = async)</span><span class="chip c-db">DB table</span><span class="chip c-migration">migration / schema</span><span class="chip c-http">outside service</span><span class="chip c-logic">changed file</span></div>
    <div class="diagram" id="map"></div>`;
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
// colour by meaning: what a line does, so the eye finds DB / async / outside calls / guards without reading
const FX_LABEL = { db: f => f.text.replace(/^write /, 'writes ').replace(/^read /, 'reads '), publish: f => 'sends ' + f.text, trigger: f => 'runs on ' + f.text,
  http: f => 'calls ' + f.text, route: f => f.text, migration: f => f.text, schema: f => 'model ' + f.text };
const FX_CLASS = { db: 'db', publish: 'async', trigger: 'async', http: 'http', route: 'route', migration: 'migration', schema: 'migration' };
function effectOf(r, effects) {
  const f = r.n && effects?.[r.n];
  if (f && r.t !== '-') return { cls: FX_CLASS[f.kind] ?? 'logic', tag: (FX_LABEL[f.kind] ?? (x => x.text))(f) };
  if (r.t === '-' || /^\s*(\/\/|\*|\/\*)/.test(r.s)) return null;
  let m;
  if (/^\s*throw\b|\bthrow new\b/.test(r.s)) return { cls: 'guard', tag: 'fails here' };
  if (/\breturn\s+(null|undefined|false)\b/.test(r.s)) return { cls: 'guard', tag: 'stops early' };
  if (/\bcatch\s*\(|\.catch\(|\bcatch\s*\{/.test(r.s)) return { cls: 'guard', tag: 'catches errors' };
  if (/@(UseGuards|Roles|Authorized|Auth|Public|Permissions)\b|\b(isAdmin|hasRole|canAccess|authorize|requireAuth)\s*\(/.test(r.s)) return { cls: 'access', tag: 'checks access' };
  if ((m = /process\.env\.(\w+)|\bconfig(?:Service)?\.get\w*\(\s*['"`]([\w.]+)/.exec(r.s))) return { cls: 'cfg', tag: 'reads setting ' + (m[1] ?? m[2]) };
  // a call into another class of this app: the place where this code hands work to someone else
  if ((m = /\bthis\.(\w*(?:Service|Client|Gateway|Api|Provider|Manager|Handler|Facade|UseCase))\.(\w+)\s*\(/i.exec(r.s))) return { cls: 'svc', tag: `calls ${m[1]}.${m[2]}` };
  return null;
}
const enHtml = (path, r) => { const t = path && S.en.get(path + ':' + r.i); return t ? `<div class="en ${r.t === '-' ? 'en-del' : ''}"><span class="enmk">${r.t === '-' ? 'was' : '↳'}</span>${esc(t)}</div>` : ''; };
// each ⋯ in the coloured html gets the text it replaced as a tooltip
const markCuts = (html, cut) => { let k = 0; return cut.length ? html.replace(/⋯/g, () => `<span class="cut" title="${esc(cut[k++] ?? '')}">⋯</span>`) : html; };
// apply server "shortenings" to rows: one-line spans become ⋯, long literals fold their lines into one
function shorten(rows, shorts) {
  if (!S.short || !shorts?.length) return rows.map(r => ({ ...r, cut: [] }));
  const out = rows.map(r => ({ ...r, cut: [] }));
  const byN = new Map(out.map((r, i) => r.t !== '-' && r.n ? [r.n, i] : null).filter(Boolean));
  for (const sh of [...shorts].reverse()) { // right to left so columns stay valid
    const i = byN.get(sh.line), j = byN.get(sh.endLine);
    if (i == null || j == null || out.slice(i, j + 1).some(r => r.t === '-' || r.hide)) continue;
    const a = out[i], b = out[j];
    const orig = sh.line === sh.endLine ? a.s.slice(sh.col, sh.endCol) : [a.s.slice(sh.col), ...out.slice(i + 1, j).map(r => r.s), b.s.slice(0, sh.endCol)].join('\n');
    a.s = a.s.slice(0, sh.col) + sh.text + b.s.slice(sh.endCol);
    a.cut.unshift(orig);
    if (j > i) { a.cut.push(...b.cut); for (let k = i + 1; k <= j; k++) out[k].hide = true; }
  }
  return out.filter(r => !r.hide);
}
async function codeHtml(rows, lang, effects, shorts, path, snipLint) {
  if (!rows.length) return '';
  rows = shorten(rows, shorts);
  let lines;
  try {
    const m = await monacoReady;
    lines = (await m.editor.colorize(rows.map(r => r.s).join('\n'), lang, { tabSize: 2 })).split(/<br\s*\/?>/);
  } catch { lines = rows.map(r => esc(r.s)); }
  // all-new code: green everywhere is noise, so only the gutter stays green and colour is left for meaning
  const allNew = rows.every(r => r.t === '+');
  const ch = rows.filter(r => r.t !== ' ' && r.i != null);
  const bar = path && !snipLint ? `<div class="codebar">${ch.length ? `<button class="ghost" data-explain>${ch.some(r => S.en.has(path + ':' + r.i)) ? 'English shown' : 'Explain each line in English'}</button>` : ''}<button class="ghost" data-ask>Ask Claude about this</button></div>` : '';
  return `<div class="code${allNew ? ' allnew' : ''}" data-path="${esc(path ?? '')}">${bar}${rows.map((r, i) => {
    const fx = effectOf(r, effects);
    let lt = r.t !== '-' && r.n ? (snipLint ?? S.lint.get(path))?.[r.n]?.filter(x => !isIgnored({ ...x, path })) : null;
    if (lt && !lt.length) lt = null;
    return `<div class="ln t${r.t === ' ' ? 's' : r.t === '+' ? 'a' : 'd'}${fx ? ' fxl fx-' + fx.cls : ''}${lt ? ' haslint' : ''}"${r.i != null ? ` data-i="${r.i}"` : ''}><span class="no">${r.o ?? ''}</span><span class="no">${r.n ?? ''}</span><span class="mk">${r.t === ' ' ? '' : r.t}</span><span class="src">${markCuts(lines[i] ?? '', r.cut)}</span>${lt ? lt.map(x => `<span class="linttag ${x.tool}" title="${esc(x.message)}">${TOOLMK[x.tool] ?? '⚠'} ${esc(x.rule)}</span>`).join('') : ''}${fx ? `<span class="fxtag">${esc(fx.tag)}</span>` : ''}</div>${enHtml(path, r)}${lt ? `<div class="en lintmsg">${lt.map(x => `<div><span class="enmk">${TOOLMK[x.tool] ?? '⚠'}</span><span class="lmsg"><b>${esc(TOOLS[x.tool] ?? x.tool)}:</b> ${esc(x.message)}</span>${fixBtn({ ...x, path, line: r.n })}</div>`).join('')}</div>` : ''}`;
  }).join('')}</div>`;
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
    ${riskList([f.risk, ...staticRisks(f.facts)].filter(Boolean))}
    <div class="fx">${uniqFacts(f.facts.filter(x => x.kind !== 'route' && x.kind !== 'trigger')).map(chip).join('')}</div>
    <div class="split"><div class="diagram" id="fd"></div><div id="units">${LEGEND}${f.units.map(id => unitShell(id)).join('')}</div></div>`;
  const g = graph('TD');
  for (const ef of f.facts.filter(x => (x.kind === 'route' || x.kind === 'trigger') && x.unit === f.entry)) {
    const [shape, cls] = factNode(ef);
    const producer = ef.kind === 'trigger' && S.review.flows.find(x => x.id !== f.id && x.facts.some(y => y.kind === 'publish' && y.target === ef.target));
    g.node('E' + ef.target, shape, cls, producer ? () => goFlow(producer.id) : null);
  }
  for (const id of f.units) {
    const u = U(id);
    g.node('U' + id, `["${L(u.name)}<br/><span style='font-size:11px;opacity:.75'>${L(short(say(u), 60))}</span>"]`, u.change === 'added' ? 'add' : u.change ? 'chg' : 'same', () => jumpUnit(id));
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
    <div class="usum">${sayMark(u)}${esc(say(u))}</div>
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
    ? `${u.core ? '' : `<div class="collapse" data-open="${esc(key)}">▾ hide code</div>`}${await codeHtml(rows, fd.lang, fd.effects, fd.shorts, fd.path)}`
    : foldHtml(u.core ? 'closed:' + id : key, u.sig || u.name, u.core ? '(hidden)' : 'show code', rows.length, !!u.change);
}

// ---------- files ----------
async function renderFiles(path) {
  const r = S.review;
  const files = r.files;
  if (!path && files.length) path = (r.tasks[0]?.files[0] ?? files[0].path);
  const q = S.filter.toLowerCase();
  const seen = new Set();
  const groups = S.groupBy === 'layer' ? byLayer(files.map(f => f.path), p => p).map(([l, ps]) => [LAYER[l][0], ps])
    : [...r.tasks.map(t => [t.title, t.files.filter(p => !seen.has(p) && seen.add(p))]), ['Generated / lock files', files.map(f => f.path).filter(p => !seen.has(p))]];
  const list = groups.map(([title, ps]) => {
    const fs = ps.map(p => files.find(f => f.path === p)).filter(f => f?.path.toLowerCase().includes(q));
    return fs.length ? `<div class="g">${esc(title)} (${fs.length})</div>` + fs.map(f => `<div class="fi ${f.path === path ? 'on' : ''}" data-file="${esc(f.path)}" title="${esc(f.path)}">
      <span class="s-${f.status}">${f.status}</span><span class="nm">${esc(f.path)}</span>${S.groupBy === 'layer' ? '' : layerTag(f.path)}<span class="muted">+${f.add} −${f.del}</span></div>`).join('') : '';
  }).join('');
  const meta = files.find(f => f.path === path);
  const inFlows = r.flows.filter(f => f.units.some(id => U(id)?.file === path));
  $('#view').innerHTML = `<div class="files">
    <div class="flist"><div class="groupby">Group by <button class="ghost ${S.groupBy === 'layer' ? '' : 'on'}" data-groupby="task">task</button><button class="ghost ${S.groupBy === 'layer' ? 'on' : ''}" data-groupby="layer">layer</button></div><input id="ffilter" placeholder="Filter files" value="${esc(S.filter)}">${list || '<div class="empty">No changed files.</div>'}</div>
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
    if (open) return `${b.code ? '' : `<div class="collapse" data-open="${esc(key)}">▾ fold</div>`}${await codeHtml(rows, fd.lang, fd.effects, fd.shorts, fd.path)}`;
    return foldHtml(b.code ? 'closed:' + key : key, u ? (u.sig || u.name) : b.label, u ? say(u) : '', rows.length, b.changed);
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

// ---------- guided tour: one thing per screen, words first, Next/Back ----------
// steps: intro → per task (what & why → one step per user action, followed end to end → leftovers) → what to check
function tourSteps() {
  const r = S.review, steps = [{ kind: 'intro' }];
  r.tasks.forEach((t, ti) => {
    steps.push({ kind: 'task', ti });
    const mine = new Set(t.read), seen = new Set();
    for (const fid of t.flows) {
      const f = r.flows.find(x => x.id === fid);
      const ids = f?.status !== 'affected' ? f?.units.filter(id => mine.has(id)) : null;
      if (!ids?.length || ids.every(id => seen.has(id))) continue;
      steps.push({ kind: 'flow', ti, fid, ids, seen: new Set(seen) });
      ids.forEach(id => seen.add(id));
    }
    const rest = t.read.filter(id => !seen.has(id));
    rest.filter(id => U(id)?.core).forEach(id => steps.push({ kind: 'unit', ti, id }));
    const small = rest.filter(id => !U(id)?.core);
    if (small.length) steps.push({ kind: 'small', ti, ids: small });
  });
  steps.push({ kind: 'check' }); // always: lint + written rules + the notes' questions
  steps.push({ kind: 'done' });
  return steps;
}
const goTour = i => go('#/tour/' + i);
// static checks: what the change made (added lines / changed files). Each finding is shown in its code, with why it matters,
// a Fix button (Claude Code edits the worktree) and an Ignore button (old code you do not want to touch now).
const TOOLS = { eslint: 'Lint (project ESLint)', biome: 'Lint (Biome)', tsc: 'Types (tsc)', knip: 'Unused code (Knip)', jscpd: 'Copy-paste (jscpd)', semgrep: 'Security (Semgrep)', rules: 'Your written rules' };
const TOOLMK = { rules: '✎', jscpd: '⧉', semgrep: '⛨', knip: '∅', tsc: 'T' };
const WHY = {
  noExplicitAny: '`any` turns off type checks for this value. Wrong data can then pass through with no error.',
  useConst: 'The value never changes. `const` tells the reader that, and stops a change by mistake later.',
  useImportType: 'These imports are only types. `import type` makes that clear and removes them from the built code.',
  useOptionalChain: '`a?.b` does the same as `a && a.b` and is easier to read.',
  noDoubleEquals: '`==` converts types before it compares, so `"1" == 1` is true. `===` does not convert.',
  noUnusedVariables: 'Nothing uses this. It is leftover code.', noUnusedImports: 'Nothing uses this import. It is leftover code.',
  noExcessiveCognitiveComplexity: 'This function has too many branches and loops to keep in your head. Bugs hide in the paths nobody reads. Split it into smaller functions.',
  duplicate: 'The same code is in two places. A later fix in one copy will miss the other copy.',
  'unused-export': 'Nothing imports this export. It may be leftover code.', 'unused-file': 'Nothing imports this file. It may be a leftover copy.',
  'unused-dependency': 'The package is installed but no code uses it. It makes installs slower and bigger.',
  'unlisted-dependency': 'The code uses a package that package.json does not list. A clean install will fail.',
};
const TOOLWHY = { eslint: "The project's own ESLint rules say this line is wrong.", biome: 'Biome found a pattern that often causes bugs or makes code hard to read.', tsc: 'TypeScript says this code is not correct for its types. It can fail when it runs.',
  semgrep: 'Semgrep found a pattern that can be a security problem.', rules: "This line breaks a rule in the repo's written rules.", knip: 'Knip found code that nothing uses.', jscpd: 'Copied code.' };
const BIG = new Set(['noExcessiveCognitiveComplexity', 'duplicate', 'unused-file']); // fixes that usually touch many lines
const FIXES = []; // ponytail: findings by index for the buttons; grows per render, small
const fixState = new Map(); // finding key -> 'running' | answer
const fkey = f => `${f.tool}|${f.rule}|${f.path}|${f.text ?? f.line}`;
const rkey = f => `${f.tool}|${f.rule}`;
const ignored = () => new Set(store.get('ign:' + S.wt, []));
const isIgnored = (f, ign = ignored()) => ign.has(fkey(f)) || ign.has(rkey(f));
function ignore(k) { const s = ignored(); s.add(k); store.set('ign:' + S.wt, [...s]); route(true); }
function fixBtn(f) {
  const ign = `<button class="ghost fixbtn" data-ignore="${FIXES.push(f) - 1}" title="Hide this one. Use it for old code you do not want to change now.">Ignore</button>`;
  if (!S.review?.checks?.canFix) return ign;
  const st = fixState.get(fkey(f));
  if (st === 'running') return '<span class="fixst">Claude is fixing…</span>';
  if (st) return `<span class="fixst${/^(Too big|Failed)/.test(st) ? ' no' : ''}" title="${esc(st)}">${/^(Too big|Failed)/.test(st) ? '' : '✓ '}${esc(st.slice(0, 140))}</span>${ign}`;
  return `<button class="ghost fixbtn" data-fix="${FIXES.push(f) - 1}"${BIG.has(f.rule) ? ' title="Big change: Claude stops if it needs more than about 30 lines"' : ''}>${BIG.has(f.rule) ? 'Try to fix' : 'Fix'}</button>${ign}`;
}
async function fixIt(i, btn) {
  const f = FIXES[i], k = fkey(f);
  fixState.set(k, 'running'); btn.outerHTML = '<span class="fixst">Claude is fixing…</span>';
  const r = await api('/api/fix?' + new URLSearchParams(P()), {}, { method: 'POST', body: JSON.stringify(f) }).catch(e => ({ ok: false, answer: e.message }));
  fixState.set(k, (r.ok ? '' : 'Failed: ') + r.answer);
  S.files.clear(); await loadReview(); route(true); // the file changed: reload it and the checks
}
// one finding, shown in its code: filled in after render by fillSnips (colouring is async)
const SNIPS = [];
const snip = f => `<div class="fsnip"><a class="fsloc" data-file="${esc(f.path)}" data-line="${f.line}">${esc(f.path)}:${f.line}</a><div data-snip="${SNIPS.push(f) - 1}"></div></div>`;
async function fillSnips() {
  for (const el of document.querySelectorAll('[data-snip]')) {
    const f = SNIPS[+el.dataset.snip];
    el.removeAttribute('data-snip');
    if (!f?.code?.length) { el.innerHTML = `<div class="en lintmsg"><div><span class="lmsg">${esc(f?.message ?? '')}</span>${f ? fixBtn(f) : ''}</div></div>`; continue; }
    const ext = f.path.split('.').pop();
    el.outerHTML = await codeHtml(f.code, { ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript', json: 'json' }[ext] ?? 'plaintext', {}, [], f.path, { [f.line]: [f] });
  }
}
function checksHtml(r) {
  const c = r.checks ?? {}, ign = ignored();
  const raw = [...(c.findings ?? []), ...(c.rules ?? []).map(h => ({ ...h, tool: 'rules' }))];
  const all = raw.filter(f => !isIgnored(f, ign)), nIgn = raw.length - all.length;
  const group = fs => {
    const byRule = {};
    fs.forEach(f => (byRule[f.rule] ??= []).push(f));
    return Object.entries(byRule).sort((a, b) => b[1].length - a[1].length).map(([rule, fs]) => {
      const f0 = fs[0], why = WHY[rule] ?? TOOLWHY[f0.tool] ?? '';
      return `<div class="chk"><div class="chkh"><span class="linttag ${f0.tool}">${TOOLMK[f0.tool] ?? '⚠'} ${esc(rule)}</span> <b>${fs.length}×</b>
        ${BIG.has(rule) ? '<span class="bigtag" title="The fix may change many lines. It can be out of scope for this change.">big change</span>' : ''}
        <button class="ghost fixbtn" data-ignorerule="${FIXES.push(f0) - 1}" title="Hide every ${esc(rule)} finding in this repo">Ignore all</button></div>
        ${why ? `<div class="why">${md(why)}</div>` : ''}
        ${fs.slice(0, 3).map(snip).join('')}
        ${fs.length > 3 ? `<details class="more"><summary>${fs.length - 3} more</summary>${fs.slice(3, 40).map(snip).join('')}${fs.length > 40 ? `<div class="muted">+${fs.length - 40} more. Open the files to see them.</div>` : ''}</details>` : ''}</div>`;
    }).join('');
  };
  const tools = ['eslint', 'biome', 'tsc', 'semgrep', 'jscpd', 'knip'].filter(t => !/does not use/.test(c.tools?.[t] ?? '')).map(t => {
    const fs = all.filter(f => f.tool === t), st = c.tools?.[t];
    const why = !st ? (c.state === 'running' ? 'running…' : '') : /^\d+ found$/.test(st) ? '' : st.replace(/^\d+ found · /, '');
    return `<div class="tourq">${TOOLS[t]} · ${/^\d/.test(st ?? "") ? fs.length : ""}${why ? ` <span class="muted">${esc(why)}</span>` : ""}</div>${fs.length ? group(fs) : ''}`;
  }).join('');
  const st = c.rulesState?.state, rules = all.filter(f => f.tool === 'rules');
  const rulesPart = !c.rulesFile ? '<div class="muted">No written rules: the repo has no CLAUDE.md or AGENTS.md and you have no ~/.claude/CLAUDE.md.</div>'
    : st === 'done' ? (rules.length ? group(rules) : `<div class="muted">The change follows the rules in ${esc(c.rulesFile)}.</div>`)
    : st === 'running' ? `<div class="muted">Claude is checking the change against ${esc(c.rulesFile)}…</div>`
    : `${st === 'error' ? `<div class="warn">The check failed: ${esc(c.rulesState.error)}</div>` : ''}<button class="ghost" data-rulescheck>Check the change against ${esc(c.rulesFile)}</button>`;
  const note = `<div class="muted">Only problems on lines this change added. Old code is not checked.${c.uses?.length ? ` The project's own tool settings win over diffmap's: ${c.uses.map(u => `<code>${esc(u)}</code>`).join(', ')}.` : ''}${c.canFix ? '' : ' Fix works only for a local worktree, not for a PR or a commit range.'}</div>`;
  const fx = c.fixing ?? {}, last = fx.running ? `<div class="fixst">Claude is fixing ${fx.running} problem${fx.running > 1 ? 's' : ''}…</div>` : fx.last ? `<div class="fixst">Last fix: ${esc(fx.last)}</div>` : '';
  const ignNote = nIgn ? `<div class="muted">${nIgn} ignored. <a data-unignore>Show them again</a></div>` : '';
  return `${note}${last}${ignNote}${tools}<div class="tourq">Written rules (${esc(c.rulesFile ?? 'none')}; the project's win)${st === 'done' ? ' · ' + rules.length : ''}</div>${rulesPart}`;
}
async function runRulesCheck() {
  await api('/api/rules-check?' + new URLSearchParams(P()), {}, { method: 'POST' }).catch(e => alert(e.message));
  for (let k = 0; k < 120; k++) { // poll until Claude answers (max ~6 min)
    await loadReview(); route(true);
    const st = S.review?.checks?.rulesState?.state;
    if (st !== 'running') break;
    await new Promise(r => setTimeout(r, 3000));
  }
}
// the pull request's own words: title, author, description (markdown shown as plain text), linked issues
function prBlock(pr, full) {
  if (!pr) return '';
  const body = pr.body.replace(/<!--[\s\S]*?-->/g, '').replace(/\r/g, '').trim();
  return `<div class="prbox">
    <div class="prmeta"><span class="prn">#${pr.number}</span> by <b>${esc(pr.author)}</b> · ${esc(pr.head)} → ${esc(pr.base)}${pr.draft ? ' · draft' : ''} · <a href="${esc(pr.url)}" target="_blank" rel="noopener">open on GitHub ↗</a></div>
    ${pr.issues.length ? `<div class="tourq">It fixes</div>${pr.issues.map(i => `<div class="prissue">#${i.number} ${esc(i.title)}</div>`).join('')}` : ''}
    ${body ? `<div class="tourq">What the author says</div><div class="prbody">${md(full ? body : body.slice(0, 700) + (body.length > 700 ? '…' : ''))}</div>` : '<div class="muted">The author wrote no description.</div>'}
  </div>`;
}
// risks a reader can see from the facts alone (Claude / notes add the deeper ones)
function staticRisks(facts) {
  const out = [], host = new Set(), q = new Set(), w = new Set();
  for (const f of facts) {
    if (f.kind === 'http') host.add(f.target.replace(/^\w+ /, ''));
    if (f.kind === 'publish') q.add(f.target);
    if (f.kind === 'db' && f.op === 'write') w.add(f.target);
  }
  for (const h of host) out.push(`If ${h} is down or slow, this step fails. Check the timeout and the error path.`);
  for (const t of q) out.push(`The work after "${t}" runs later, in another process. The caller does not see errors from it.`);
  if (w.size > 1) out.push(`It writes to ${w.size} stores (${[...w].join(', ')}). If one write fails, the other writes stay. Check for a transaction.`);
  return out;
}
const riskList = rs => rs.length ? `<div class="tourq">What can break it</div><ul class="risks">${rs.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : '';
function callersOf(id) { return Object.values(S.review.units).filter(u => u.calls.includes(id)); }

async function renderTour(i) {
  const r = S.review, steps = tourSteps();
  i = Math.max(0, Math.min(i, steps.length - 1));
  const st = steps[i], t = r.tasks[st.ti];
  const pct = Math.round((i / (steps.length - 1)) * 100);
  const nav = `<div class="tournav">
      <button class="ghost" data-tour="${i - 1}" ${i === 0 ? 'disabled' : ''}>← Back</button>
      <span class="muted">${i + 1} / ${steps.length}</span>
      ${i < steps.length - 1 ? `<button data-tour="${i + 1}">Next →</button>` : '<button data-goto="#/">Finish</button>'}</div>`;
  const where = t ? `<div class="tourwhere">Task ${st.ti + 1} of ${r.tasks.length} · ${esc(t.title)}</div>` : '';
  let body = '';
  if (st.kind === 'intro') {
    body = `<div class="tourq">What the change does</div>
      <div class="tourbig">${esc(r.pr ? r.pr.title : r.notes?.goal || r.headline || fallbackHeadline(r))}</div>
      ${r.pr ? prBlock(r.pr, true) + (r.headline ? `<div class="tourq">What the code does</div><p class="tourp">${esc(r.headline)}</p>` : '') : ''}
      <div class="tourq">It has ${r.tasks.length} part${r.tasks.length === 1 ? '' : 's'}. You read them in this order:</div>
      <ol class="tourtoc">${r.tasks.map(x => `<li><b>${esc(x.title)}</b>${x.summary ? ` <span class="muted">— ${esc(x.summary)}</span>` : ''}</li>`).join('')}</ol>`;
  } else if (st.kind === 'task') {
    const fl = t.flows.map(id => r.flows.find(f => f.id === id)).filter(f => f && f.status !== 'affected');
    const fx = uniqFacts(fl.flatMap(f => f.facts).filter(x => x.kind !== 'route' && x.kind !== 'trigger'));
    const nKey = t.read.filter(id => U(id)?.core).length;
    body = `<div class="tourbig">${esc(t.title)}</div>
      ${t.summary ? `<p class="tourp">${esc(t.summary)}</p>` : ''}
      ${t.why ? `<div class="tourq">Why it exists</div><p class="tourp">${esc(t.why)}</p>` : ''}
      ${t.how ? `<div class="tourq">How it was done</div><p class="tourp">${esc(t.how)}</p>` : ''}
      ${riskList(t.risks ?? [])}
      ${t.asked === false ? '<p class="warn">You did not ask for this part. Decide if you want to keep it.</p>' : ''}
      ${fl.length ? `<div class="tourq">Where it starts (${fl.length})</div><div class="fx">${fl.map(f => `<a data-flow="${esc(f.id)}" class="chip c-${f.kind === 'async' ? 'async' : f.kind === 'route' ? 'route' : f.kind === 'logic' ? 'logic' : 'migration'}">${esc(short(f.title, 50))}</a>`).join('')}</div>` : ''}
      ${fx.length ? `<div class="tourq">What it touches</div><div class="fx">${fx.map(chip).join('')}</div>` : ''}
      <div class="tourq">Next</div><p class="tourp">${fl.length ? `You follow ${fl.length === 1 ? 'the entry point' : `each of the ${fl.length} entry points`} from the start to the data. One entry point on each screen.` : `You read ${nKey} important part${nKey === 1 ? '' : 's'} of the code. Then you read the small parts.`}</p>`;
  } else if (st.kind === 'flow') {
    const f = r.flows.find(x => x.id === st.fid);
    const fx = uniqFacts(f.facts.filter(x => x.kind !== 'route' && x.kind !== 'trigger'));
    body = `<div class="tourq">${f.kind === 'route' ? 'Starts when a client calls' : f.kind === 'async' ? 'Starts when this job or event runs' : f.kind === 'migration' || f.kind === 'schema' ? 'Changes the database' : 'Starts here'}</div>
      <div class="tourbig"><span class="mono">${esc(f.title)}</span></div>
      ${f.ai ? `<p class="tourp">${esc(f.ai)}</p>` : ''}
      ${fx.length ? `<div class="fx">${fx.map(chip).join('')}</div>` : ''}
      ${riskList([f.risk, ...staticRisks(f.facts)].filter(Boolean))}
      <div class="tourq">Step by step</div>
      <div class="tourflow">${st.ids.map((id, k) => { const u = U(id), old = st.seen.has(id), open = u.core && !old;
        if (u.core && old) S.open.add('closed:' + id); // shown earlier: start folded
        return `<div class="unit${open ? ' open' : ''}" data-unit="${esc(id)}"><div class="usum" data-open="${u.core ? 'closed:' : 'unit:'}${esc(id)}"><span class="stepno">${k + 1}</span>${sayMark(u)}<b>${esc(u.name)}</b> — ${esc(say(u))}${old ? ' <span class="muted">(you read this before)</span>' : ''}</div><div class="ub"></div></div>`; }).join('')}</div>`;
  } else if (st.kind === 'unit') {
    const u = U(st.id), from = callersOf(st.id), to = u.calls.map(U).filter(Boolean);
    const link = x => `<a data-tourunit="${esc(x.id)}">${esc(x.name)}</a>`;
    body = `<div class="tourbig">${esc(say(u))}</div>
      <div class="tourchain">${from.length ? `<span class="muted">called by</span> ${from.slice(0, 3).map(link).join(', ')} <span class="arr">→</span> ` : ''}<b>${esc(u.name)}</b>${to.length ? ` <span class="arr">→</span> <span class="muted">calls</span> ${to.slice(0, 4).map(link).join(', ')}` : ''}</div>
      ${u.facts.length ? `<div class="fx">${uniqFacts(u.facts).map(chip).join('')}</div>` : ''}
      <div class="unit"><div class="uh"><a class="loc" data-file="${esc(u.file)}" data-line="${u.start}">${esc(u.file)}:${u.start}</a><span class="st st-${u.change ?? 'unchanged'}">${u.change ?? 'unchanged'}</span></div><div class="ub" id="tourcode"></div></div>`;
  } else if (st.kind === 'small') {
    body = `<div class="tourbig">Small parts</div><p class="tourp">These parts only pass data on, connect parts, or help other parts. Click a part to see its code.</p>
      <div class="toursmall">${st.ids.map(id => { const u = U(id); return `<div class="unit" data-unit="${esc(id)}"><div class="usum" data-open="unit:${esc(id)}">${sayMark(u)}<b>${esc(u.name)}</b> — ${esc(say(u))}</div><div class="ub"></div></div>`; }).join('')}</div>`;
  } else if (st.kind === 'check') {
    const n = r.notes ?? {};
    body = `<div class="tourbig">Check these before you accept the change</div>
      ${checksHtml(r)}
      ${n.questions?.length ? '<div class="tourq">Open questions</div>' : ''}
      ${n.questions?.length ? `<ul class="qs">${n.questions.map(q => `<li>${esc(q)}</li>`).join('')}</ul>` : ''}
      ${n.decisions?.length ? `<div class="tourq">Choices the agent made for you</div><div class="decs">${n.decisions.map(d => `<div class="dec"><b>${esc(d.chose)}</b>${d.instead ? ` <span class="muted">instead of</span> ${esc(d.instead)}` : ''}${d.why ? `<div class="muted">${esc(d.why)}</div>` : ''}</div>`).join('')}</div>` : ''}`;
  } else {
    body = `<div class="tourbig">You read the full change.</div><p class="tourp">You read ${r.tasks.length} part${r.tasks.length === 1 ? '' : 's'} and all the changed code. Use the Overview and Files tabs to find code again.</p>`;
  }
  $('#view').innerHTML = `<div class="tour">
    <div class="tourbar"><div style="width:${pct}%"></div></div>
    <div class="tourtop"><a href="#/">✕ Exit tour</a>${where}</div>
    ${body}${nav}</div>`;
  if (st.kind === 'flow') await Promise.all(st.ids.filter(id => U(id).core && !st.seen.has(id)).map(fillUnit));
  if (st.kind === 'unit') {
    const u = U(st.id), fd = await fileData(u.file).catch(() => null), range = fd?.unitRows[st.id];
    $('#tourcode').innerHTML = range ? LEGEND + await codeHtml(fd.rows.slice(range[0], range[1] + 1), fd.lang, fd.effects, fd.shorts, fd.path) : '<div class="collapse">code not available</div>';
  }
}
document.addEventListener('keydown', e => {
  if (!location.hash.startsWith('#/tour/') || e.target.closest('input,textarea')) return;
  const i = +location.hash.slice(7) || 0;
  if (e.key === 'ArrowRight') goTour(i + 1);
  if (e.key === 'ArrowLeft' && i > 0) goTour(i - 1);
});

// ---------- English for each changed line ----------
async function explainBlock(code) {
  const path = code.dataset.path, lns = [...code.querySelectorAll('.ln[data-i]')];
  const is = lns.filter(l => !l.classList.contains('ts')).map(l => +l.dataset.i);
  if (!is.length) return;
  const btn = code.querySelector('[data-explain]');
  if (btn) { btn.disabled = true; btn.textContent = 'Claude is explaining…'; }
  try {
    const { lines } = await api('/api/lines?' + new URLSearchParams(P()), {}, { method: 'POST', body: JSON.stringify({ path, from: Math.min(...is), to: Math.max(...is) }) });
    for (const [i, t] of Object.entries(lines)) S.en.set(path + ':' + i, t);
    const fd = await fileData(path);
    for (const l of lns) {
      const r = fd.rows[+l.dataset.i];
      if (r && !(l.nextElementSibling?.classList.contains('en'))) l.insertAdjacentHTML('afterend', enHtml(path, r));
    }
    if (btn) btn.textContent = 'English shown';
  } catch (e) { if (btn) { btn.disabled = false; btn.textContent = 'Failed: ' + e.message.slice(0, 80); } }
}

// ---------- chat with Claude about a piece of code ----------
// Pick code (drag-select text, or click line numbers; Shift+click picks a range) -> "Ask Claude" opens a small chat right there.
// "Move to side" docks it in a right panel that pushes the code over (it never covers it).
const QUICK = ['What does this do?', 'Why was it changed?', 'What can break it?', 'Where is it used?'];
function chatPanel() {
  let el = $('#chat');
  if (!el) {
    document.body.insertAdjacentHTML('beforeend', `<aside id="chat"><div class="chathead"><b>Ask Claude</b><span class="muted" id="chatctx"></span><span class="spacer"></span>
      <button class="ghost" data-chatdock title="Move the chat to a panel on the right"></button><button class="ghost" data-chatnew title="Start a new conversation">New</button><button class="ghost" data-chatclose aria-label="Close" title="Close (Esc)">✕</button></div>
      <div id="chatlog" class="scroll"></div>
      <form id="chatform"><textarea id="chatin" rows="2" placeholder="Ask a question. Enter sends, Shift+Enter is a new line."></textarea><button>Send</button></form></aside>`);
    el = $('#chat');
  }
  el.classList.add('on');
  return el;
}
function placeChat(anchor) {
  const el = chatPanel(), dock = store.get('chatDock', false) || !anchor;
  el.classList.toggle('dock', dock); el.classList.toggle('pop', !dock);
  el.querySelector('[data-chatdock]').textContent = dock ? '⇤ Float' : 'Move to side ⇥';
  if (!dock) {
    const w = Math.min(480, innerWidth - 24);
    el.style.left = Math.max(12, Math.min(anchor.left, innerWidth - w - 12)) + 'px';
    const below = anchor.bottom + 8, h = Math.min(innerHeight * 0.6, 460);
    el.style.top = (below + h < innerHeight ? below : Math.max(12, anchor.top - h - 8)) + 'px';
  } else el.style.left = el.style.top = '';
}
function openChat(context, anchor) {
  S.chat = { context, session: null, log: [] };
  S.chatAnchor = anchor ?? S.chatAnchor;
  placeChat(anchor);
  $('#chatctx').textContent = context ? `${context.path}${context.line ? ':' + context.line + (context.end && context.end !== context.line ? '-' + context.end : '') : ''}` : 'whole repo';
  renderChat();
  $('#chatin').focus();
}
function closeChat() { $('#chat')?.classList.remove('on'); clearPick(); }
// small markdown: code blocks, inline code, path:line links, paragraphs, lists
function md(t) {
  return esc(t).replace(/```\w*\n?([\s\S]*?)```/g, (_, c) => `<pre>${c}</pre>`)
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\b([\w./-]+\.\w+):(\d+)\b/g, (m, p, l) => `<a data-file="${p}" data-line="${l}">${m}</a>`)
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .split(/\n{2,}/).map(x => x.startsWith('<pre>') ? x
      : /^\s*[-*] /.test(x) ? `<ul>${x.split('\n').map(l => `<li>${l.replace(/^\s*[-*] /, '')}</li>`).join('')}</ul>`
      : `<p>${x.replace(/\n/g, '<br>')}</p>`).join('');
}
function renderChat() {
  const c = S.chat, busy = c.log.some(m => m.who === 'wait');
  $('#chatlog').innerHTML = (c.context?.code ? `<details class="chatcode"${c.log.length ? '' : ' open'}><summary>The code you picked (${c.context.code.split('\n').length} lines)</summary><pre>${esc(c.context.code.slice(0, 3000))}${c.context.code.length > 3000 ? '\n…' : ''}</pre></details>` : '')
    + c.log.map(m => `<div class="msg ${m.who}">${m.who === 'me' ? esc(m.text) : m.who === 'wait' ? '<span class="dots">Claude is reading the code</span>' : md(m.text)}</div>`).join('')
    + (busy ? '' : `<div class="quick">${QUICK.map(q => `<button class="ghost" data-quick="${esc(q)}">${esc(q)}</button>`).join('')}</div>`)
    + (c.log.length ? '' : '<div class="muted chathint">Claude reads the repo to answer. It does not change files.</div>');
  $('#chatlog').scrollTop = 1e9;
}
async function sendChat(text) {
  const c = S.chat;
  if (!c || !text.trim() || c.log.some(m => m.who === 'wait')) return;
  c.log.push({ who: 'me', text }, { who: 'wait' });
  renderChat();
  try {
    const r = await api('/api/chat?' + new URLSearchParams(P()), {}, { method: 'POST', body: JSON.stringify({ message: text, session: c.session, context: c.session ? undefined : c.context }) });
    c.session = r.session;
    c.log.splice(-1, 1, { who: 'ai', text: r.answer });
  } catch (e) { c.log.splice(-1, 1, { who: 'err', text: 'Claude failed: ' + e.message }); }
  if (S.chat === c) renderChat();
}
// context from a code block: the picked lines, else the selected text, else the whole block (with +/- marks so Claude sees what changed)
async function codeContext(code, selected, lines) {
  const path = code.dataset.path, fd = await fileData(path);
  const lns = lines ?? [...code.querySelectorAll('.ln[data-i]')];
  const rows = lns.map(l => fd.rows[+l.dataset.i]).filter(Boolean);
  const unit = code.closest('[data-unit]')?.dataset.unit;
  const num = r => r?.n ?? r?.o;
  const text = selected || rows.map(r => `${String(num(r) ?? '').padStart(4)} ${r.t === ' ' ? ' ' : r.t} ${r.s}`).join('\n');
  return { path, line: num(rows[0]), end: num(rows.at(-1)), unit: unit && U(unit)?.name, code: text };
}
// pick lines by clicking their numbers (Shift+click = range)
function clearPick() { document.querySelectorAll('.ln.picked').forEach(l => l.classList.remove('picked')); S.pick = null; $('#askSel')?.remove(); }
function pickLine(ln, range) {
  const code = ln.closest('.code'), all = [...code.querySelectorAll('.ln[data-i]')], i = all.indexOf(ln);
  if (!range || S.pick?.code !== code) { clearPick(); S.pick = { code, from: i }; }
  const [a, b] = [Math.min(S.pick.from, i), Math.max(S.pick.from, i)];
  all.forEach((l, k) => l.classList.toggle('picked', k >= a && k <= b));
  S.pick.lines = all.slice(a, b + 1);
  askButton(ln.getBoundingClientRect(), async r => openChat(await codeContext(code, '', S.pick.lines), r), `Ask Claude about ${b - a + 1} line${b > a ? 's' : ''}`);
}
function askButton(rect, onAsk, label = 'Ask Claude about this') {
  let b = $('#askSel');
  if (!b) { document.body.insertAdjacentHTML('beforeend', '<button id="askSel"></button>'); b = $('#askSel'); }
  b.textContent = label;
  b.style.left = Math.min(rect.left, innerWidth - 240) + 'px';
  b.style.top = Math.min(rect.bottom + 6, innerHeight - 40) + 'px';
  b.onmousedown = e => { e.preventDefault(); const r = b.getBoundingClientRect(); b.remove(); onAsk(r); };
}
// select code text -> the same button
document.addEventListener('selectionchange', () => {
  clearTimeout(S.selT);
  S.selT = setTimeout(() => {
    const sel = getSelection(), code = sel.rangeCount && sel.anchorNode?.parentElement?.closest('.code');
    if (!code || sel.isCollapsed || sel.toString().trim().length < 2) { if (!S.pick) $('#askSel')?.remove(); return; }
    const range = sel.getRangeAt(0), lines = [...code.querySelectorAll('.ln[data-i]')].filter(l => range.intersectsNode(l));
    askButton(range.getBoundingClientRect(), async r => openChat(await codeContext(code, lines.length ? '' : sel.toString(), lines.length ? lines : undefined), r));
  }, 200);
});
document.addEventListener('keydown', e => { if (e.key === 'Escape' && $('#chat.on')) closeChat(); });

// ---------- events ----------
document.addEventListener('click', async e => {
  const t = e.target.closest('[data-groupby],[data-taskorder],[data-quick],[data-chatdock],.ln[data-i] .no,[data-fix],[data-ignore],[data-ignorerule],[data-unignore],[data-rulescheck],[data-prmine],[data-pr],[data-ask-repo],[data-explain],[data-ask],[data-chatnew],[data-chatclose],.ln[data-i]:not(.ts),[data-tour],[data-tourunit],[data-goto],[data-wt],[data-task],[data-flow],[data-file],[data-open],[data-mode],[data-rmroot],#sumBtn');
  if (!t) return;
  if (t.dataset.groupby) { S.groupBy = t.dataset.groupby; store.set('groupBy', S.groupBy); return route(true); }
  if (t.dataset.taskorder) { S.taskOrder = t.dataset.taskorder; store.set('taskOrder', S.taskOrder); return route(true); }
  if (t.dataset.quick) return sendChat(t.dataset.quick);
  if (t.hasAttribute('data-chatdock')) { store.set('chatDock', !$('#chat').classList.contains('dock')); return placeChat(S.chatAnchor ?? { left: innerWidth - 500, top: 80, bottom: 80 }); }
  if (t.classList.contains('no')) return pickLine(t.closest('.ln'), e.shiftKey);
  if (t.dataset.fix) return fixIt(+t.dataset.fix, t);
  if (t.dataset.ignore) return ignore(fkey(FIXES[+t.dataset.ignore]));
  if (t.dataset.ignorerule) return ignore(rkey(FIXES[+t.dataset.ignorerule]));
  if (t.hasAttribute('data-unignore')) { store.set('ign:' + S.wt, []); return route(true); }
  if (t.hasAttribute('data-rulescheck')) return runRulesCheck();
  if (t.dataset.prmine) { S.minePRs = t.dataset.prmine === '1'; store.set('minePRs', S.minePRs); return renderSide(); }
  if (t.dataset.pr) return openPR(t.dataset.prwt, +t.dataset.pr, t);
  if (t.dataset.wt) { S.pr = null; store.set('pr', null); S.wt = t.dataset.wt; store.set('wt', S.wt); S.review = null; S.sig = null; S.lastSigChange = 0; renderSide(); go('#/'); return loadReview(); }
  if (t.hasAttribute('data-ask-repo')) return openChat(null);
  if (t.hasAttribute('data-explain')) return explainBlock(t.closest('.code'));
  if (t.hasAttribute('data-ask')) return openChat(await codeContext(t.closest('.code')), t.getBoundingClientRect());
  if (t.hasAttribute('data-chatnew')) return openChat(S.chat?.context, $('#chat').classList.contains('dock') ? undefined : S.chatAnchor);
  if (t.hasAttribute('data-chatclose')) return closeChat();
  if (t.classList.contains('ln')) { if (getSelection().isCollapsed && !S.en.has(t.closest('.code').dataset.path + ':' + t.dataset.i)) explainBlock(t.closest('.code')); return; }
  if (t.dataset.tour) return goTour(+t.dataset.tour);
  if (t.dataset.goto) return go(t.dataset.goto);
  if (t.dataset.tourunit) { const k = tourSteps().findIndex(x => x.id === t.dataset.tourunit); return k >= 0 ? goTour(k) : goFlow(S.review.flows.find(f => f.units.includes(t.dataset.tourunit))?.id); }
  if (t.dataset.task) return goTask(t.dataset.task);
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
  if (e.target.id === 'short') { S.short = e.target.checked; store.set('short', S.short); return route(true); }
  if (e.target.id === 'meLogin') { S.meLogin = e.target.value.trim(); store.set('me', S.meLogin); return renderSide(); }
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

document.addEventListener('submit', e => {
  if (e.target.id !== 'chatform') return;
  e.preventDefault();
  const i = $('#chatin'); sendChat(i.value); i.value = '';
});
document.addEventListener('keydown', e => {
  if (e.target.id === 'chatin' && e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#chatform').requestSubmit(); }
});
