/* diffmap UI: plain JS, no build. Routes: #/ (overview), #/flow/<id>, #/files/<path> */
const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem('dm:' + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('dm:' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};
const S = {
  lint: new Map(), triage: {}, counted: {}, chat: null, pr: store.get('pr', null), prs: {}, minePRs: store.get('minePRs', true), side: store.get('side', 'local'), meLogin: store.get('me', ''), wts: [], roots: [], wt: new URLSearchParams(location.search).get('wt') || store.get('wt', null), base: '', review: null, files: new Map(), open: new Set(),
  left: store.get('left', 'map'), sig: null, cv: -1, lastSigChange: 0, auto: store.get('auto', true), short: store.get('short', false), autoFired: null, fileMode: 'skim', filter: '',
};
const U = id => S.review?.units[id];
const say = u => u.note || u.ai || u.summary;
const sayMark = u => u.note ? '<span class="ai" title="from the session notes">✎</span>' : u.ai ? '<span class="ai" title="written by Claude">✦</span>' : '';
// top loading bar: on while a request you started runs (background polls pass {quiet: true} or are listed here)
const QUIET = /^\/api\/(sig|triage|worktrees|prs)$/;
let loading = 0, barT;
const bar = d => { loading += d; clearTimeout(barT); barT = setTimeout(() => document.body.classList.toggle('loading', loading > 0), loading > 0 ? 150 : 0); };
const api = async (path, params = {}, opts) => {
  const u = new URL(path, location.origin);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v ?? '');
  const show = !opts?.quiet && !QUIET.test(u.pathname);
  if (show) bar(1);
  // opts.timeout: give up after that many ms (a hung answer must not leave the page waiting for good)
  const ac = opts?.timeout ? new AbortController() : undefined, t = ac && setTimeout(() => ac.abort(), opts.timeout);
  try {
    const r = await fetch(u, ac ? { ...opts, signal: ac.signal } : opts);
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || r.statusText);
    return j;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`no answer from diffmap after ${opts.timeout / 1000} s`);
    throw e;
  } finally { clearTimeout(t); if (show) bar(-1); }
};
const P = () => ({ wt: S.wt, base: S.base });

const monacoReady = new Promise(res => {
  // workers need absolute URLs (a relative one fails to parse inside the worker)
  // same origin, so a plain URL works (a data: worker has no origin and the browser refuses its script loads: no diff highlights)
  self.MonacoEnvironment = { getWorkerUrl: () => '/vs/base/worker/workerMain.js' };
  require.config({ paths: { vs: location.origin + '/vs' } });
  require(['vs/editor/editor.main'], () => { monaco.editor.setTheme('vs-dark'); res(monaco); });
});

// ---------- fact text / chips ----------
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
    if (S.wt && new URLSearchParams(location.search).get('wt') !== S.wt) history.replaceState(null, '', wtUrl(S.wt, location.hash || '#/'));
    renderSide();
  } catch (e) { $('#wts').innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
}

async function loadReview(quiet) {
  if (!S.wt) { $('#view').innerHTML = '<div class="empty">No git repos found. Add a folder on the left.</div>'; return; }
  S.base = S.pr?.wt === S.wt ? 'pr:' + S.pr.n : store.get('base:' + S.wt, '');
  renderTop();
  const asked = S.wt + '|' + S.base;
  try {
    const r = await api('/api/review', P(), { quiet, timeout: 180000 });
    if (asked !== S.wt + '|' + S.base) return; // you picked another branch meanwhile: this answer is stale
    S.reviewErr = 0;
    if (S.review?.sig !== r.sig) { S.files.clear(); PSEUDO.clear(); psGen++; if (S.sig) S.lastSigChange = Date.now(); } // words are by row: another branch or diff has other rows
    S.review = r; S.sig = r.sig; S.cv = r.claude.version;
    if (S.reviewPrompt === undefined) { S.reviewPrompt = ''; api('/api/review-prompt', P()).then(j => { S.reviewPrompt = j.prompt; }).catch(() => {}); }
    if (S.wts.length) renderSide(); // the open change's triage line counts from the loaded review
  } catch (e) {
    if (asked !== S.wt + '|' + S.base) return; // a late error from a branch you left: not about this one
    S.reviewErr = Date.now(); // the live check tries again a bit later
    if (quiet && S.review) { console.warn('refresh failed, showing the last one:', e.message); return; } // a refresh failed: keep what you see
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
  if (!S.auto || !c?.enabled || !c.missing || !S.review.files?.length || c.state === 'running' || S.autoFired === S.sig) return;
  if (Date.now() - S.lastSigChange < 15000) return; // wait until Claude Code stops editing for a bit
  S.autoFired = S.sig;
  summarizeNow();
}
async function summarizeNow() {
  try { const j = await api('/api/summarize', P(), { method: 'POST' }); S.review.claude = { ...S.review.claude, ...j }; renderTop(); } catch (e) { console.warn(e); }
}

// live updates: diff changes and finished Claude jobs
setInterval(async () => {
  if (!S.wt || document.hidden) return;
  if (!S.review) { if (S.reviewErr && Date.now() - S.reviewErr > 15000) { S.reviewErr = Date.now(); loadReview(true); } return; } // could not read it: try again every 15 s
  if (S.polling) return; // the last check is still going (a slow refresh): never pile them up
  S.polling = true;
  try {
    const s = await api('/api/sig', P(), { timeout: 30000 });
    if (S.ui && s.ui !== S.ui) return location.reload(); // diffmap itself was updated
    S.ui = s.ui;
    if (s.sig !== S.sig || s.claude.version !== S.cv) {
      const live = $('#live'); if (live) { live.classList.add('flash'); setTimeout(() => live.classList.remove('flash'), 600); }
      await loadReview(true);
    } else if (S.review.notesHelp?.job.state === 'running') await loadReview(true); // Claude is writing notes: refresh so the card follows the job (done or failed)
    else maybeAutoSummarize();
  } catch { /* server restarting */ } finally { S.polling = false; }
}, 3000);
setInterval(() => loadWorktrees(), 15000);

// ---------- sidebar ----------
// open pull requests of each repo, under its worktrees (read-only, from GitHub)
function prItems(repo, wt) {
  const p = S.prs[repo];
  if (!p) return '';
  if (p.error) return ''; // one line for all repos, at the top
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
  endChat(); S.wt = wt; S.pr = { wt, n }; store.set('pr', S.pr); store.set('wt', wt);
  S.review = null; S.sig = null; S.lastSigChange = 0; renderSide(); go('#/'); loadReview();
}
// one line per agent's change, so you can pick what to review first without opening each: problems, missing tests or notes, files another agent also edits
function triageLine(w) {
  const t = S.triage[w.path]?.data;
  if (!t || !t.files.length) return '';
  const cur = w.path === S.wt && !S.pr && S.review ? S.review : null;
  // what you counted when you opened it (it knows your ignores), while its files stay the same
  const k = t.files.join();
  if (cur) S.counted[w.path] = { n: todoCount(cur), k };
  const seen = S.counted[w.path]?.k === k ? S.counted[w.path].n : null;
  const n = seen ?? (t.lint ?? 0) + (t.risks ?? 0);
  const shares = S.wts.filter(o => o !== w && o.repo === w.repo && S.triage[o.path]?.data)
    .map(o => [o.branch, S.triage[o.path].data.files.filter(f => t.files.includes(f)).length]).filter(([, k]) => k);
  const bits = [
    cur || seen != null || t.lint != null || t.risks != null ? (n ? `<b class="bad">${n} to do</b>` : '<span class="good">nothing to do</span>') : '<span>not opened</span>',
    t.code && !t.tests ? '<b class="bad">no tests</b>' : '',
    t.notes ? '' : 'no notes',
    shares.length ? `<span class="warnc" title="These changes edit the same files: merge one, then check the other">shares files with ${shares.slice(0, 3).map(([b, k]) => `${esc(b.split('/').pop())} (${k})`).join(', ')}${shares.length > 3 ? ` +${shares.length - 3}` : ''}</span>` : '',
  ].filter(Boolean);
  return `${t.subject ? `<div class="tsub">${esc(t.subject)}</div>` : ''}<div class="tri">${bits.join(' · ')}</div>`;
}
function loadTriage(ws) {
  for (const w of ws) {
    const key = `${w.changes}|${w.ahead}|${w.path === S.wt ? S.review?.sig : ''}|${S.review?.claude?.version ?? ''}`;
    if (S.triage[w.path]?.key === key) continue;
    S.triage[w.path] = { key, data: S.triage[w.path]?.data };
    api('/api/triage', { wt: w.path }).then(d => { S.triage[w.path].data = d; renderSide(); }).catch(() => {});
  }
}
function renderSide() {
  const item = w => `<div class="wt ${w.path === S.wt && !S.pr ? 'on' : ''}" data-wt="${esc(w.path)}" title="${esc(w.path)}">
      ${w.changes ? `<span class="badge" title="uncommitted files">${w.changes}</span>` : ''}${w.ahead ? `<span class="badge up" title="commits not on main">${w.ahead}↑</span>` : ''}
      ${w.main ? '' : `<a class="delwt" data-delwt="${esc(w.path)}" title="Delete this folder and its branch">✕</a>`}<span class="br">${esc(w.branch)}</span>${triageLine(w)}<div class="p">${esc(w.path)}</div></div>`;
  for (const w of S.wts) if (!S.prs[w.repo]) {
    S.prs[w.repo] = { loading: true };
    api('/api/prs', { wt: w.path }).then(r => { S.prs[w.repo] = r; if (r.me && !S.meLogin) { S.meLogin = r.me; store.set('me', r.me); } if (r.prs?.length || r.error || S.side === 'gh') renderSide(); }).catch(() => { S.prs[w.repo] = { prs: [] }; });
  }
  const byRepo = list => { const by = {}; list.forEach(w => (by[w.repo] ??= []).push(w)); return Object.entries(by); };
  const group = list => byRepo(list).map(([repo, ws]) => `<div class="repo">${esc(repo)}</div>${ws.map(item).join('')}`).join('');
  // two parts: work on this machine (worktrees), then GitHub (open PRs), each grouped by repo
  const active = S.wts.filter(w => w.changes || w.ahead || w.path === S.wt);
  const clean = S.wts.filter(w => !active.includes(w));
  // list only: the triage line (files, tests, notes) is read for the branch you open, never for every branch at once
  loadTriage(active.filter(w => w.path === S.wt && (w.changes || w.ahead)));
  const anyPR = Object.values(S.prs).some(p => p.prs?.length);
  const err = Object.values(S.prs).find(p => p.error)?.error;
  const gh = byRepo(S.wts.filter((w, i, a) => S.prs[w.repo]?.prs?.length && a.findIndex(x => x.repo === w.repo) === i))
    .map(([repo, ws]) => `<div class="repo">${esc(repo)}</div>${prItems(repo, ws[0].path)}`).join('');
  const local = S.side !== 'gh';
  $('#wts').innerHTML = `<div class="sidetabs"><a data-side="local" class="${local ? 'on' : ''}">Local <span class="muted">${active.length}</span></a><a data-side="gh" class="${local ? '' : 'on'}">GitHub <span class="muted">${gh.match(/data-pr="/g)?.length || ''}</span></a></div>`
    + (local ? (group(active) || '<div class="prmore muted">No local changes</div>') + (clean.length ? `<details class="clean"${S.cleanOpen ? ' open' : ''}><summary>No changes (${clean.length})</summary>${group(clean)}</details>` : '')
    : (err ? `<div class="prerr" title="${esc(err)}">Some pull requests did not load (hover for why)</div>` : '')
      + (anyPR ? `<div class="prfilter"><span>Pull requests</span><button class="ghost ${S.minePRs ? 'on' : ''}" data-prmine="1" title="PRs opened by ${esc(S.meLogin || '?')}">Mine</button><button class="ghost ${S.minePRs ? '' : 'on'}" data-prmine="0">All</button>
    ${S.minePRs ? `<input id="meLogin" value="${esc(S.meLogin)}" placeholder="your GitHub login" title="Your GitHub login. Change it if it is wrong.">` : ''}</div>` + gh : `<div class="prmore muted">${Object.values(S.prs).some(p => p.loading) ? 'Loading pull requests…' : 'No open pull requests'}</div>`));
  filterSide();
  $('#roots').innerHTML = S.roots.map(r => `<div><span>${esc(r)}</span><a data-rmroot="${esc(r)}" title="remove">✕</a></div>`).join('');
}

// the search box over the list: hides branches (and PRs) whose branch, repo, path or title does not match; a repo with none left hides too
function filterSide() {
  const q = ($('#sideq')?.value ?? '').trim().toLowerCase(), wts = $('#wts');
  wts.querySelectorAll('.wt').forEach(e => { let r = e.previousElementSibling; while (r && !r.classList.contains('repo')) r = r.previousElementSibling;
    e.hidden = !!q && !(e.textContent + ' ' + e.title + ' ' + (r?.textContent ?? '')).toLowerCase().includes(q); });
  wts.querySelectorAll('.repo').forEach(r => { let e = r.nextElementSibling, any = false; while (e && !e.classList.contains('repo')) { if (e.classList.contains('wt') && !e.hidden) any = true; e = e.nextElementSibling; } r.hidden = !any && !!q; });
  const c = wts.querySelector('details.clean'); if (c && q) c.open = true;
}
document.addEventListener('input', e => { if (e.target.id === 'sideq') filterSide(); });
document.addEventListener('keydown', e => { if (e.target.id === 'sideq' && e.key === 'Escape') { e.target.value = ''; filterSide(); e.stopPropagation(); } }, true);

// ---------- header: what you look at, and three tabs. Settings hide behind ⚙ ----------
function renderTop() {
  const w = S.wts.find(x => x.path === S.wt);
  const r = S.review, c = r?.claude;
  // ponytail: no "working" pill; the about line already says when Claude is still writing. Only a failure is worth a badge
  const pill = !c?.enabled ? '' : c.state === 'error' ? `<span class="pill error" title="${esc(c.error)}">Claude failed (hover)</span>` : '';
  const open = $('#top details.settings')?.open ? ' open' : '';
  $('#top').innerHTML = `
    <div class="title">${w ? `${esc(w.repo)} <span class="branch">${esc(w.branch)}</span>` : ''}</div>
    ${r ? `<span class="stats" title="${esc(r.base.label)}">${r.stats.files} files <span class="a">+${r.stats.add}</span> <span class="d">−${r.stats.del}</span></span>` : ''}
    ${w ? `<button class="ghost" data-pull title="${S.base.startsWith('pr:') ? 'Fetch this pull request again from GitHub' : 'Get this branch again from git: fetch, then move it forward to its upstream if it is behind (never merges, never touches your uncommitted work)'}">${S.pulling ? 'Pulling…' : '⟳ Pull'}</button>` : ''}
    <span class="spacer"></span>${pill}
    <button class="ghost" data-goto-open title="Any function, file or DB table in the repo (Ctrl+P)">Go to… <span class="muted">Ctrl+P</span></button>
    <button class="ghost" data-ask-repo>Ask Claude</button>
    <details class="settings"${open}><summary>Settings</summary><div class="menu">
      <label>Compare to <input id="base" value="${esc(S.base)}" placeholder="auto (main)" title="Empty = merge-base with main + uncommitted work. A branch name = merge-base with it. a..b = commit range."></label>
      ${r ? `<div class="muted">Now: ${esc(r.base.label)}</div>` : ''}
      ${c?.enabled ? `<button class="ghost" id="sumBtn" ${c.state === 'running' ? 'disabled' : ''}>Summarize with Claude now</button>
      <label><input type="checkbox" id="auto" ${S.auto ? 'checked' : ''}> Summarize by itself when the code stops changing</label>` : '<div class="muted">Claude is off (set DIFFMAP_CLAUDE=1).</div>'}
      <label><input type="checkbox" id="short" ${S.short ? 'checked' : ''}> Shorten code (hide types and long values)</label>
      <button class="ghost" data-checkscfg title="Turn check tools on or off, and rules you never want to see">Static check rules…</button>
    </div></details>`;
  const hash = location.hash || '#/', n = r ? todoCount(r) : 0;
  $('#tabs').innerHTML = [['#/', 'Flow', !/^#\/(files|todo)/.test(hash)], ['#/todo', `To do${n ? ` <span class="cnt">${n}</span>` : ''}`, hash.startsWith('#/todo')], ['#/files/', 'Files', hash.startsWith('#/files')]]
    .map(([h, t, on]) => `<a href="${h}" class="${on ? 'on' : ''}">${t}</a>`).join('');
}

// ---------- routing ----------
let lastRoute = '';
async function route(keepScroll) {
  if (!S.review) return;
  const view = $('#view');
  const raw = location.hash || '#/';
  let h; try { h = decodeURIComponent(raw.split('?')[0]); } catch { return go('#/'); }
  const scroll = keepScroll && raw === lastRoute ? view.scrollTop : 0;
  const ae = document.activeElement, focus = ae && ae !== document.body ? { id: ae.id, a: ae.selectionStart, b: ae.selectionEnd } : null;
  lastRoute = raw;
  // left the page the hidden findings were hidden on: they show again
  const here = S.wt + '|' + (h.startsWith('#/todo') ? 'todo' : h.startsWith('#/files') ? 'files' : 'flow'); // a step is still the Flow page
  if (HIDDEN.at !== here) HIDDEN = { at: here, keys: new Set() };
  renderTop();
  view.classList.remove('flowv');
  if (h.startsWith('#/files/')) await renderFiles(h.slice(8));
  else if (h.startsWith('#/todo')) renderTodo();
  else await renderFlowPage(h.startsWith('#/step/') ? h.slice(7) : '');
  view.scrollTop = scroll;
  // a live refresh must not take your cursor out of a text box
  if (focus?.id && document.activeElement === document.body) { const el = document.getElementById(focus.id); if (el) { el.focus(); try { el.setSelectionRange(focus.a, focus.b); } catch {} } }
  fillSnips();
}
window.addEventListener('hashchange', () => route(false));
const go = h => { location.hash = h; };
// the branch lives in the URL (?wt=…#/route), so Back/Forward move between branches and a link names its branch
const wtUrl = (wt, h = '#/') => '?wt=' + encodeURIComponent(wt) + h;
function switchWt(wt, push) {
  endChat(); S.pr = null; store.set('pr', null); S.wt = wt; store.set('wt', wt);
  S.review = null; S.sig = null; S.reviewErr = 0; S.lastSigChange = 0; S.filter = ''; gotoHits = []; if ($('#gotoin')) $('#gotoin').value = '';
  $('#view').innerHTML = '<div class="empty">Loading…</div>';
  if (push) history.pushState(null, '', wtUrl(wt));
  renderSide();
  return loadReview();
}
// delete a local branch: its worktree folder and the branch, after one confirm that says what is lost
async function deleteWt(wt) {
  const w = S.wts.find(x => x.path === wt);
  if (!w) return;
  const lost = [w.changes ? `${w.changes} uncommitted file${w.changes === 1 ? '' : 's'}` : '', w.ahead ? `${w.ahead} commit${w.ahead === 1 ? '' : 's'} not on main` : ''].filter(Boolean).join(' and ');
  if (!confirm(`Delete branch "${w.branch}" and its folder?\n${w.path}${lost ? `\n\nThis loses ${lost}.` : ''}`)) return;
  try {
    const r = await api('/api/worktree/delete', { wt }, { method: 'POST' });
    S.roots = r.roots; S.wts = r.worktrees; delete S.triage[wt];
    if (S.wt === wt) { const next = (S.wts.find(x => x.changes || x.ahead) ?? S.wts[0])?.path; if (next) return switchWt(next, true); S.wt = null; S.review = null; $('#view').innerHTML = ''; }
    renderSide();
  } catch (e) { alert('Could not delete: ' + e.message); }
}
window.addEventListener('popstate', () => { const wt = new URLSearchParams(location.search).get('wt'); if (wt && wt !== S.wt) switchWt(wt, false); });
const goFile = (p, line) => go('#/files/' + encodeURIComponent(p) + (line ? '?line=' + line : ''));

// ---------- overview ----------
function fallbackHeadline(r) {
  const n = k => r.flows.filter(f => f.kind === k && f.status !== 'affected').length;
  const parts = [[n('route'), 'route', 'routes'], [n('async'), 'job/event handler', 'job/event handlers'], [n('migration'), 'migration', 'migrations'],
    [n('schema'), 'schema change', 'schema changes'], [n('logic'), 'file with other changed logic', 'files with other changed logic']]
    .filter(([c]) => c).map(([c, one, many]) => `${c} ${c > 1 ? many : one}`);
  return !r.stats.files ? 'Nothing changed on this branch compared to main.' : parts.length ? `Touches ${parts.join(', ')}.` : r.flows.some(f => f.status === 'affected') ? `Changes code that ${r.flows.filter(f => f.status === 'affected').length} existing entry point${r.flows.filter(f => f.status === 'affected').length > 1 ? 's run' : ' runs'}.` : 'No routes, jobs or DB changes found. See Files.';
}


// layers: what part of the stack a file is, in reading order (data first)
const LAYER = { schema: ['Schema & data models', 'schema'], migrations: ['Migrations', 'migration'], dto: ['DTOs & types', 'DTO'], routes: ['Routes / API', 'route'],
  services: ['Logic', 'logic'], db: ['DB access', 'DB'], jobs: ['Jobs & events', 'job'], logic: ['Other logic', 'logic'], wiring: ['Wiring (modules, setup)', 'wiring'],
  config: ['Config', 'config'], tests: ['Tests', 'test'], docs: ['Docs', 'doc'], other: ['Other', 'other'], generated: ['Generated / lock files', 'generated'] };
const layerOfPath = p => S.review.files.find(f => f.path === p)?.layer ?? 'other';
/** [layer, items][] in layer order; key(item) gives the item's file path */
function byLayer(items, key) {
  const m = new Map(Object.keys(LAYER).map(l => [l, []]));
  for (const x of items) m.get(layerOfPath(key(x))).push(x);
  return [...m].filter(([, xs]) => xs.length);
}


const short = (s, n = 70) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s ?? '');

// ---------- the diagram: how the code works, before any code. Claude's in plain words (a fix: old path red, new path green),
// else one drawn from the call graph. Click a box to read its code below.
// a big map is wanted, not an error: Mermaid's own limits (500 arrows, 50k characters) are raised on purpose; the server caps arrows at 400
mermaid.initialize({ startOnLoad: false, theme: 'base', securityLevel: 'loose', maxEdges: 2000, maxTextSize: 2_000_000, flowchart: { htmlLabels: true, curve: 'basis', useMaxWidth: true, nodeSpacing: 28, rankSpacing: 38, padding: 12, subGraphTitleMargin: { top: 6, bottom: 10 } },
  themeVariables: { fontSize: '14px', fontFamily: "Outfit, system-ui, sans-serif", background: '#201f19', primaryColor: '#313029', primaryTextColor: '#dfdedb', primaryBorderColor: '#4a483f', lineColor: '#7a776c', edgeLabelBackground: '#201f19', tertiaryColor: '#201f19' } });
const ML = s => String(s ?? '').replace(/"/g, "'").replace(/<\/?[a-z][^<>]*>/gi, '').replace(/</g, '‹').replace(/>/g, '›').replace(/#/g, '♯');
const SHAPE = { start: ['(["', '"])'], decision: ['{{"', '"}}'], data: ['[("', '")]'], screen: ['[/"', '"/]'], outside: ['>"', '"]'], step: ['["', '"]'] };
const DEFS = `
classDef new fill:#173d24,stroke:#3fb950,stroke-width:2px,color:#e6ffec
classDef chg fill:#1d2f4d,stroke:#3794ff,stroke-width:2px,color:#e6f0ff
classDef same fill:#313029,stroke:#625f55,color:#c9c8c2
classDef rem fill:#3d1717,stroke:#f85149,stroke-width:2px,stroke-dasharray:6 4,color:#ffd7d5
classDef data fill:#2e2b1d,stroke:#a89f6b,color:#f0ead0
classDef start fill:#1c2540,stroke:#7d9cf0,stroke-width:1.5px,color:#e8edff
classDef step fill:#313029,stroke:#4a483f,color:#dfdedb
classDef decision fill:#33291a,stroke:#c9963a,color:#f5e6c8
classDef screen fill:#12302c,stroke:#3aa893,color:#dcfff7
classDef outside fill:#12302c,stroke:#3aa893,color:#dcfff7`;
// a box -> its function: Claude's unit id, else the name in the box (the match earliest in the steps wins)
// the name Claude wrote in a box, tidied: "await this.orders.cancel(id)" -> "orders.cancel"
const codeName = c => String(c ?? '').replace(/^\s*(await|new|return)\s+/, '').replace(/^this\./, '').replace(/\(.*$/s, '').replace(/[^\w$.]/g, '').replace(/^\.+|\.+$/g, '');
const unitFor = n => {
  if (U(n.unit)) return n.unit;
  const code = codeName(n.code);
  if (!code) return;
  const hit = u => u && (u.name === code || u.name.endsWith('.' + code) || code.endsWith('.' + u.name));
  const m = u => u?.change && hit(u);
  // a changed function first (on a step, then anywhere), then an unchanged one the change reaches (a caller, a helper)
  return flatSteps().find(s => m(U(s.id)))?.id ?? Object.values(S.review.units).find(m)?.id ?? Object.values(S.review.units).find(hit)?.id;
};
// a box whose function diffmap does not know from the change: find it by name over the whole repo, then open its file there
async function openByName(code) {
  const parts = codeName(code).split('.'), name = parts.pop(), of = parts.pop() ?? '';
  if (!name) return;
  const d = await api('/api/def', { ...P(), name, of, from: '' }, { quiet: true }).catch(e => ({ error: e.message }));
  if (d.error || !d.file) return note(`Could not find ${codeName(code)} in the code${d.error ? ': ' + d.error : ''}.`);
  goFile(d.file, d.line);
}
// nothing existed before (no function changed, no code file deleted): no "old way", no fix framing, whatever the diagram says
const allNew = r => !Object.values(r.units).some(u => u.change === 'changed') && !r.files.some(f => f.status === 'D' && !['tests', 'docs', 'generated'].includes(f.layer));
function diagramOf(r) {
  const d = r.diagram;
  if (!d) return d;
  // the picture is about new code only (each box with code is a function this change added): there was no old way either
  const us = d.nodes.map(unitFor).filter(Boolean), newOnly = us.length && us.every(id => U(id).change === 'added');
  if (!newOnly && !allNew(r)) return d;
  const nodes = d.nodes.filter(n => n.state !== 'removed'), ids = new Set(nodes.map(n => n.id));
  return { ...d, kind: d.kind === 'fix' ? 'feature' : d.kind, before: '', nodes: nodes.map(n => ({ ...n, state: 'new' })),
    edges: d.edges.filter(e => e.state !== 'removed' && ids.has(e.from) && ids.has(e.to)).map(e => ({ ...e, state: 'new' })) };
}
// colour by change only when old and new mix (a fix, an edit). All new: green everywhere is noise, so colour by what the box is
const changeColours = d => !!d && [...d.nodes, ...d.edges].some(x => x.state === 'removed' || x.state === 'same' || x.state === 'changed');
const ST = s => s === 'removed' ? 'rem' : s === 'new' || s === 'added' ? 'new' : s === 'changed' ? 'chg' : 'same';
function diagramSrc(r) {
  const lines = ['flowchart TD'], clicks = {}, codes = {}, links = [];
  const d = diagramOf(r);
  if (d) {
    const id = new Map(d.nodes.map((n, i) => [n.id, 'n' + i]));
    const mixed = changeColours(d);
    d.nodes.forEach((n, i) => {
      const [a, b] = SHAPE[n.type] ?? SHAPE.step;
      lines.push(`n${i}${a}${ML(n.label)}${n.code ? `<br/><span class='dcode'>${ML(n.code)}</span>` : ''}${b}:::${mixed ? ST(n.state) : SHAPE[n.type] ? n.type : 'step'}`);
      const u = unitFor(n); if (u) clicks['n' + i] = u; else if (codeName(n.code)) codes['n' + i] = n.code;
    });
    d.edges.forEach(e => { lines.push(`${id.get(e.from)} ${e.state === 'removed' ? '-.->' : e.state === 'new' ? '==>' : '-->'}${e.label ? `|"${ML(e.label)}"|` : ''} ${id.get(e.to)}`); links.push(e.state); });
  } else {
    // ponytail: drawn from the call graph: changed functions and what starts them, capped at 30 boxes
    const ids = new Map(), node = (k, text, cls, unit) => { if (!ids.has(k)) { const n = 'n' + ids.size; ids.set(k, n); lines.push(`${n}${text}:::${cls}`); if (unit) clicks[n] = unit; } return ids.get(k); };
    const edge = (a, b, label) => { if (a !== b && !lines.includes(`${a} --> ${b}`)) { lines.push(`${a} -->${label ? `|"${ML(label)}"|` : ''} ${b}`); links.push(''); } };
    const main = paths().filter(p => !p.affected), tight = main.filter(p => !p.loose);
    for (const p of tight.length ? tight : main) {
      if (ids.size > 30) break;
      let start = null;
      if (p.kind === 'route' || p.kind === 'async') start = node('E' + p.title, `(["${ML(p.title)}"])`, 'start');
      const stack = [];
      for (const s of p.steps) {
        const u = U(s.id);
        stack.length = s.d;
        const parent = stack.filter(Boolean).at(-1) ?? start;
        if (!u.change && s.d) continue; // unchanged helpers stay out of the picture
        const n = node('U' + s.id, `["${ML(u.name.split('.').pop())}<br/><span class='dcode'>${ML(u.file.split('/').pop())}</span>"]`, u.change === 'changed' ? 'chg' : 'step', s.id);
        if (parent) edge(parent, n);
        stack[s.d] = n;
        for (const f of uniqFacts(u.facts.filter(x => x.kind === 'db' || x.kind === 'publish' || x.kind === 'http')))
          edge(n, node('R' + f.kind + f.target, f.kind === 'db' ? `[("${ML(f.target)}")]` : f.kind === 'http' ? `>"${ML(f.target)}"]` : `[/"${ML(f.target)}"/]`, 'data'), f.kind === 'db' ? (f.op === 'write' ? 'writes' : 'reads') : f.kind === 'publish' ? 'sends' : 'calls');
      }
    }
    if (!ids.size) return null;
  }
  if (d && !changeColours(d)) links.length = 0; // all new: plain arrows
  links.forEach((st, k) => { if (st === 'removed') lines.push(`linkStyle ${k} stroke:#f85149,stroke-width:2px`); if (st === 'new') lines.push(`linkStyle ${k} stroke:#3fb950,stroke-width:2.5px`); });
  return { src: lines.join('\n') + DEFS, clicks, codes };
}
let mmId = 0;
async function drawDiagram(el, r) {
  const g = diagramSrc(r);
  if (!g) { el.innerHTML = '<div class="muted">No functions changed, so there is nothing to draw. See Files.</div>'; return; }
  try {
    const { svg } = await mermaid.render('mm' + (++mmId), g.src); el.innerHTML = svg;
    // fit the pane, but never shrink the words below ~80%: a wide picture scrolls sideways instead
    const vb = el.querySelector('svg')?.viewBox?.baseVal; if (vb?.width) el.querySelector('svg').style.minWidth = Math.round(Math.min(vb.width * 0.8, Math.max(el.clientWidth, vb.width * 0.45))) + 'px';
  }
  catch (e) { el.innerHTML = `<pre class="err">${esc(e.message)}</pre>`; return; }
  el.querySelectorAll('g.node').forEach(n => {
    const m = /flowchart-(n\d+)-\d+$/.exec(n.id), id = m && g.clicks[m[1]], code = m && g.codes?.[m[1]];
    if (id) { n.classList.add('dlink'); n.dataset.unit = id; n.addEventListener('click', () => openUnit(id)); return; }
    // a function the change does not list (a removed one's name may still be found): look it up by name when clicked
    if (code) { n.classList.add('dlink'); n.addEventListener('click', () => openByName(code)); }
  });
  zoomable(el);
  markDiagram();
}
// ---------- zoom for the diagrams (How it works, System): + / − / reset, Ctrl+wheel or a trackpad pinch around the pointer,
// drag the background to move. The zoom stays while the map is redrawn (opening a part), until you reset it ----------
S.zoom = {};
const zoomNow = el => { const sv = el.querySelector('svg'), vb = sv?.viewBox?.baseVal; return S.zoom[el.id] ?? (vb?.width ? sv.getBoundingClientRect().width / vb.width : 1); };
function zoomable(el) {
  const sv = el?.querySelector('svg'), vb = sv?.viewBox?.baseVal;
  if (!sv || !vb?.width) return;
  el.classList.add('zoomable');
  el.insertAdjacentHTML('afterbegin', `<div class="zoombar"><button class="ghost" data-zoom="-1" title="Zoom out (Ctrl+wheel)">−</button><button class="ghost zpct" data-zoom="0" title="Back to the normal size"></button><button class="ghost" data-zoom="1" title="Zoom in (Ctrl+wheel)">+</button></div>`);
  if (S.zoom[el.id]) setZoom(el, S.zoom[el.id]); else el.querySelector('.zpct').textContent = Math.round(zoomNow(el) * 100) + '%';
  if (el.dataset.zw) return; // the listeners stay on the pane; only its picture is redrawn
  el.dataset.zw = '1';
  el.addEventListener('wheel', e => {
    if (!(e.ctrlKey || e.metaKey) || !el.querySelector('svg')) return; // a plain wheel still scrolls
    e.preventDefault();
    setZoom(el, zoomNow(el) * Math.exp(-e.deltaY * 0.0025), { x: e.clientX, y: e.clientY });
  }, { passive: false });
  // drag the background to move around (a click on a box still opens it)
  el.addEventListener('mousedown', e => {
    if (e.button !== 0 || e.target.closest('g.node, .zoombar, a, button, input') || !el.querySelector('svg')) return;
    const x0 = e.clientX, y0 = e.clientY, l0 = el.scrollLeft, t0 = el.scrollTop; let moved = false;
    const move = m => { if (!moved && Math.hypot(m.clientX - x0, m.clientY - y0) < 4) return; moved = true; el.classList.add('panning'); el.scrollLeft = l0 - (m.clientX - x0); el.scrollTop = t0 - (m.clientY - y0); m.preventDefault(); };
    const up = () => { removeEventListener('mousemove', move); removeEventListener('mouseup', up); el.classList.remove('panning'); if (moved) addEventListener('click', c => c.stopPropagation(), { capture: true, once: true }); };
    addEventListener('mousemove', move); addEventListener('mouseup', up);
  });
}
function setZoom(el, z, at) {
  const sv = el.querySelector('svg'), vb = sv?.viewBox?.baseVal;
  if (!vb?.width) return;
  z = Math.min(4, Math.max(0.15, z));
  // keep the point under the pointer (or the middle of the pane) where it is
  const box = el.getBoundingClientRect(), was = sv.getBoundingClientRect();
  const ax = at?.x ?? box.left + box.width / 2, ay = at?.y ?? box.top + box.height / 2;
  const fx = (ax - was.left) / was.width, fy = (ay - was.top) / was.height;
  S.zoom[el.id] = z;
  el.classList.add('zoomed');
  Object.assign(sv.style, { width: vb.width * z + 'px', height: vb.height * z + 'px', maxWidth: 'none', minWidth: '0', maxHeight: 'none' });
  const now = sv.getBoundingClientRect();
  el.scrollLeft += now.left + fx * now.width - ax; el.scrollTop += now.top + fy * now.height - ay;
  const pct = el.querySelector('.zpct'); if (pct) pct.textContent = Math.round(z * 100) + '%';
}
// Pull: get the branch again from git, then read it again
document.addEventListener('click', async e => {
  if (!e.target.closest('[data-pull]') || S.pulling) return;
  S.pulling = true; renderTop();
  const r = await api('/api/pull?' + new URLSearchParams(P()), {}, { method: 'POST', timeout: 330000 }).catch(err => ({ error: err.message }));
  S.pulling = false;
  note(r.error ?? r.say);
  await loadWorktrees(true); await loadReview();
});
document.addEventListener('click', e => {
  const b = e.target.closest('[data-zoom]'), el = b?.closest('.zoomable');
  if (!el) return;
  const k = +b.dataset.zoom;
  if (k) return setZoom(el, zoomNow(el) * (k > 0 ? 1.25 : 0.8));
  delete S.zoom[el.id]; el.classList.remove('zoomed'); // reset: drawn again at its normal size
  el.id === 'sys' ? drawSystem() : drawDiagram(el, S.review);
});
// a box -> its step below (or its file when it is on no path)
function openUnit(id) {
  const x = flatSteps().find(s => s.id === id);
  if (!x) { const u = U(id); return goFile(u.file, u.start); }
  selectStep(`${x.pi}.${x.si}`);
}
function diagramHtml(r) {
  const d = diagramOf(r), st = r.diagramState?.state, c = r.claude;
  const note = d ? '' : st === 'running' || c?.state === 'running' ? 'Claude is drawing this in plain words…'
    : st === 'error' ? `Claude could not draw it: ${r.diagramState.error}` : c?.enabled ? 'Drawn from the code. Claude draws it in plain words when it summarizes (Settings).' : 'Drawn from the code.';
  return `<section class="dgm">
    ${d?.summary ? `<p class="dsum">${esc(d.summary)}</p>` : ''}${d?.before ? `<p class="dbefore"><b>Before:</b> ${esc(d.before)}</p>` : ''}
    ${changeColours(d) ? `<div class="dleg">${[...d.nodes, ...d.edges].some(n => n.state === 'removed') ? '<span class="lg rem">old way (gone now)</span>' : ''}<span class="lg new">new</span><span class="lg chg">changed</span><span class="lg same">unchanged</span></div>` : ''}
    <div id="dgm" class="diagram"></div>
    <div class="muted dnote">Click a box to read its code: a step of this change opens on the right, any other function opens in its file.${note ? ' ' + esc(note) : ''}</div></section>`;
}

// ---------- Flow: the code in the order it runs ----------
// One path per entry point (route, job/event). Code with no entry point: one path per function that nothing else in the change calls,
// followed call by call. Left: the paths, one step per function. Right: the code of the step you picked. ← → walk every step.
const PKIND = { route: 'API', async: 'job / event', schema: 'data model', migration: 'migration', logic: 'code' };
function paths() {
  if (S.pathsOf === S.review) return S.paths;
  const r = S.review, list = [];
  // read each function once: a function already shown on an earlier path is one grey "see above" line, not walked again
  const shown = new Set();
  const walk = (root, allowed) => {
    const out = [], seen = new Set();
    const go = (id, d) => {
      if (seen.has(id) || !allowed.has(id) || out.length >= 40) return; seen.add(id);
      if (shown.has(id)) return void out.push({ id, d, ref: true });
      shown.add(id); out.push({ id, d }); for (const c of U(id)?.calls ?? []) go(c, d + 1);
    };
    go(root, 0);
    return out;
  };
  // in the order of the agent's tasks (the core one first), not alphabetically
  const taskOf = f => { const i = (r.tasks ?? []).findIndex(t => t.flows?.includes(f.id)); return i < 0 ? 99 : i; };
  const flows = [...r.flows].sort((a, b) => +(a.status === 'affected') - +(b.status === 'affected') || taskOf(a) - taskOf(b));
  for (const f of flows) {
    const allowed = new Set(f.units), affected = f.status === 'affected';
    if (f.kind === 'route' || f.kind === 'async') list.push({ f, kind: f.kind, title: f.title, steps: walk(f.entry, allowed), affected });
    else if (f.kind === 'logic') {
      const called = new Set(f.units.flatMap(id => U(id)?.calls ?? []));
      const roots = f.units.filter(id => !called.has(id));
      const starts = roots.filter(id => U(id)?.calls.some(c => allowed.has(c))), alone = roots.filter(id => !starts.includes(id));
      for (const id of starts) list.push({ f, kind: 'logic', title: f.title.split('/').pop(), steps: walk(id, allowed) });
      // ponytail: functions that call nothing in the change and nobody in it calls them: one path per file, no order to follow
      if (alone.length) list.push({ f, kind: 'logic', title: f.title.split('/').pop(), file: starts.length ? 'not called by the parts above' : '', steps: alone.map(id => ({ id, d: 0 })), loose: true });
    } else list.push({ f, kind: f.kind, title: f.title, steps: f.units.map(id => ({ id, d: 0 })) });
  }
  for (const p of list) p.task = r.tasks?.[taskOf(p.f)];
  // loose functions (nothing calls them, they call nothing here: data, constants, leftovers) are not steps to follow; they stay under "other changed files"
  // ...but a loose path that holds a changed function or method (a new query nobody calls yet) is real work: keep it
  const real = p => p.steps.some(s => ['function', 'method'].includes(U(s.id)?.kind) && U(s.id)?.change);
  const out = list.some(p => !p.loose && !p.affected) ? list.filter(p => !p.loose || real(p)) : list;
  S.paths = out.filter(p => p.steps.some(s => !s.ref)); S.pathsOf = S.review;
  return S.paths;
}
// problems (not ignored) inside a function: the To do items you see on this step
function problemsIn(u, ign = ignored()) {
  const c = S.review.checks ?? {};
  return [...(c.findings ?? []), ...(c.rules ?? []).map(h => ({ ...h, tool: claudeTool(h) }))].filter(f => f.path === u.file && f.line >= u.start && f.line <= u.end && !isIgnored(f, ign)).length;
}
// a monorepo: which services (folders with their own package.json, go.mod…) the change edits
const svcOf = f => (S.review?.services ?? []).find(d => f.startsWith(d + '/')) ?? '';
// one look for a service everywhere (header, step, map): its own colour, picked from its folder so it never changes.
// None of them is green, red, blue or amber: those already mean added, removed, changed and the box in focus
// (by the service's place in the repo's sorted list, so two services only share a colour past eight)
const SVC_HUES = ['#d4895a', '#6fc7d4', '#c9b07a', '#c9828f', '#a8b866', '#8fa3b8', '#e0b48a', '#7fc0b0'];
const svcHue = d => { const i = [...(S.review?.services ?? [])].sort().indexOf(d); return SVC_HUES[(i < 0 ? [...d].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) : i) % SVC_HUES.length]; };
const svcChip = (d, more = '', tag = 'span') => `<${tag} class="svc" style="--sv:${svcHue(d)}" title="${esc(d)}"${tag === 'a' ? ` data-svcfiles="${esc(d)}"` : ''}><i></i>${esc(d.split('/').pop())}${more ? `<em>${esc(more)}</em>` : ''}</${tag}>`;
function svcLine(r) {
  if (!r.services?.length) return '';
  const by = new Map(); for (const f of r.files) { const d = svcOf(f.path); by.set(d, (by.get(d) ?? 0) + 1); }
  if (!by.size) return '';
  return `<div class="svcs"><span class="lbl">Services</span>${[...by].map(([d, n]) => d ? svcChip(d, `${n} file${n > 1 ? 's' : ''}`, 'a') : `<span class="svc root"><i></i>repo root<em>${n}</em></span>`).join('')}</div>`;
}
function about(r) {
  const n = r.notes, c = r.claude;
  const [first, ...more] = r.headline?.split(/(?<=\.)\s+/) ?? [];
  const title = r.pr?.title || n?.goal || first || fallbackHeadline(r);
  const said = title === first ? more.join(' ') : r.headline ?? '';
  return `<div class="about"><h1>${esc(title)}</h1>
    ${svcLine(r)}${said ? `<p>${esc(said)}</p>` : c?.enabled && c.state === 'running' ? '<p class="muted">Claude is writing what this change does…</p>' : ''}
    ${r.pr ? `<details class="more"><summary>What the PR author wrote</summary>${prBlock(r.pr, true)}</details>` : ''}${notesCard(r)}</div>`;
}
// no notes from the agent: the agent knows why it did things, so ask it first (/diffmap-notes); else Claude reads the code and writes them
function notesCard(r) {
  const h = r.notesHelp;
  if (!h || !r.stats.files) return ''; // nothing changed: nothing to write notes about
  const failed = h.job.state === 'error' ? ` <span class="bad" title="${esc(h.job.error)}">failed (hover)</span>` : '';
  if (h.job.state === 'running') return '<div class="notescard"><b>The agent left no notes.</b> <span class="muted">Claude is writing them… this page reloads when they land.</span></div>';
  // the agent's own chat is found: one click runs /diffmap-notes in a copy of it (the original chat is not touched)
  // one line, so the code keeps the room; the other ways fold away
  const other = `<details class="inl"><summary>other ways</summary><ol>
    <li>${h.skill ? 'Skill installed ✓' : '<button class="ghost" data-notes="skill">Install the /diffmap-notes skill</button>'}</li>
    <li>In the agent's own session, run <code>/diffmap-notes</code> <button class="ghost" data-notes="copy">Copy</button>. This page reloads when the notes land.</li>
    ${h.agent ? '<li><a data-notes="write">Let Claude write them from the code</a> (the why is a guess)</li>' : ''}</ol></details>`;
  return `<div class="notescard"><b>No notes from the agent.</b> <span class="muted">Notes say why each part exists.</span>
    ${h.agent ? `<button data-notes="agent" title="Runs /diffmap-notes in a copy of the chat that made this change: the why is the agent's own">Ask the agent's chat</button>`
      : '<button class="ghost" data-notes="write" title="No Claude Code chat found for this folder. Claude reads the code, so the why is a guess">Let Claude write them</button>'}${failed} ${other}</div>`;
}
const flatSteps = () => paths().flatMap((p, pi) => p.steps.map((s, si) => ({ pi, si, ...s }))).filter(s => !s.ref);
// picking a step only redraws the right side, so the path list keeps its place
function selectStep(key) {
  const flat = flatSteps(), cur = flat.find(x => `${x.pi}.${x.si}` === key);
  if (!cur || !$('#stepv')) return go('#/step/' + key);
  history.pushState(null, '', '#/step/' + key); lastRoute = location.hash;
  document.querySelectorAll('.step.on').forEach(e => e.classList.remove('on'));
  const el = $(`.step[data-step="${key}"]`);
  if (el) { const d = el.closest('details'); if (d) d.open = true; el.classList.add('on'); el.scrollIntoView({ block: 'nearest' }); }
  $('#stepv').scrollTop = 0;
  return renderStep(cur, flat).then(fillSnips);
}
async function renderFlowPage(key) {
  const r = S.review, ps = paths(), ign = ignored(), flat = flatSteps();
  // no step picked: open the code of the picture's first box, so the picture and the code agree
  const boxed = diagramOf(r)?.nodes.map(unitFor).find(id => flat.some(s => s.id === id));
  let cur = flat.find(x => `${x.pi}.${x.si}` === key) ?? flat.find(s => s.id === boxed) ?? flat[0];
  const inPaths = new Set(flat.map(x => U(x.id)?.file));
  const rest = r.files.filter(f => !inPaths.has(f.path) && f.layer !== 'generated');
  const pathHtml = (p, pi) => `<div class="path${p.affected ? ' affected' : ''}">
    <div class="ptitle" data-step="${pi}.0" title="Read this path from its first step"><span class="pk k-${p.kind}">${esc(p.affected ? 'unchanged, runs new code' : PKIND[p.kind])}</span><span class="pname">${esc(p.title)}</span>${p.file ? `<span class="pfile">${esc(p.file)}</span>` : ''}</div>
    ${p.steps.map((s, si) => { const u = U(s.id), n = problemsIn(u, ign), on = cur && cur.pi === pi && cur.si === si;
      if (s.ref) { const x = flat.find(y => y.id === s.id); return `<a class="step ref" ${x ? `data-step="${x.pi}.${x.si}"` : ''} style="--d:${Math.min(s.d, 6)}" title="Read on an earlier path"><span class="sn">↳</span><span class="sname">${esc(u.name.split('.').pop())}</span><span class="muted">see above</span></a>`; }
      return `<a class="step${on ? ' on' : ''}${u.change ? '' : ' same'}" data-step="${pi}.${si}" style="--d:${Math.min(s.d, 6)}"><span class="sn">${s.d ? '↳' : '●'}</span><span class="sname" title="${esc(u.name)} · ${esc(u.file)}">${u.name.includes('.') ? `<span class="cls">${esc(u.name.slice(0, u.name.lastIndexOf('.') + 1))}</span>` : ''}${esc(u.name.split('.').pop())}</span>${n ? `<span class="pb" title="${n} problem${n > 1 ? 's' : ''} to look at">${n}</span>` : ''}${uniqFacts(u.facts.filter(x => x.kind !== 'route' && x.kind !== 'trigger')).slice(0, 2).map(x => `<span class="sfx c-${x.kind}">${esc(factText(x))}</span>`).join('')}</a>`; }).join('')}</div>`;
  const main = ps.filter(p => !p.affected), aff = ps.filter(p => p.affected);
  // one screen, no page scroll: what it is about on top; the picture (or the step list) left; the code of the picked step right
  const left = ['steps', 'sys'].includes(S.left) ? S.left : 'map';
  // a live refresh redraws the page: keep where each pane was scrolled
  const keep = ['.paths', '#dgm', '#sys', '#stepv'].map(q => [q, $(q)?.scrollTop, $(q)?.scrollLeft]);
  $('#view').innerHTML = `${about(r)}
    <div class="fp show-${left}${S.fold ? ' fold-' + S.fold : ''}"${S.lw ? ` style="--lw:${S.lw}px"` : ''}><section class="lpane">
      <div class="ltabs"><button class="ghost${left === 'map' ? ' on' : ''}" data-left="map">How it works</button><button class="ghost${left === 'steps' ? ' on' : ''}" data-left="steps">Every step (${flat.length})</button><button class="ghost${left === 'sys' ? ' on' : ''}" data-left="sys" title="The whole system around this change: who calls it, what it calls, what data it touches">System</button></div>
      <div class="lbody lmap">${diagramHtml(r)}</div>
      <div class="lbody lsys"><div class="systool" id="systool"></div><div id="sys" class="diagram"></div></div>
      <nav class="lbody paths">
      ${main.length ? '' : aff.length ? '<div class="muted">No new entry points. The changed code runs from these existing ones:</div>' : '<div class="muted">No functions changed. See Files.</div>'}
      ${ps.map((p, pi) => p.affected ? '' : (p.task && p.task !== ps[pi - 1]?.task ? `<div class="taskh"><b>${esc(p.task.title)}</b>${p.task.why ? `<span class="muted">${esc(p.task.why)}</span>` : ''}</div>` : '') + pathHtml(p, pi)).join('')}
      ${aff.length ? `<details class="more affd"${(cur && ps[cur.pi].affected) || S.affOpen || !main.length ? ' open' : ''}><summary>${aff.length} old entry point${aff.length > 1 ? 's' : ''} that now run changed code</summary>${ps.map((p, pi) => p.affected ? pathHtml(p, pi) : '').join('')}</details>` : ''}
      ${rest.length ? `<a class="restf" href="#/files/">+ ${rest.length} other changed file${rest.length > 1 ? 's' : ''} (no functions: ${esc([...new Set(rest.map(f => (LAYER[f.layer] ?? LAYER.other)[1]))].join(', '))})</a>` : ''}
    </nav></section><div class="split" data-split title="Drag to resize · double-click to reset"><button class="ghost" data-fold="left" title="${S.fold === 'code' ? 'Show the code' : 'Hide this side: the code gets the whole width'}">◀</button><button class="ghost" data-fold="code" title="${S.fold === 'left' ? 'Show the left side' : 'Hide the code: the picture gets the whole width'}">▶</button></div><section class="stepv" id="stepv"></section></div>`;
  $('#view').classList.add('flowv');
  await Promise.all([left === 'map' && drawDiagram($('#dgm'), r), left === 'sys' && drawSystem(), cur && renderStep(cur, flat)]);
  for (const [q, t, l] of keep) if ($(q) && t != null) { $(q).scrollTop = t; $(q).scrollLeft = l; }
  $('.paths .step.on')?.scrollIntoView({ block: 'nearest' });
}
// the left pane: the picture or every step. The picture is drawn when it is shown (it needs its real size)
async function showLeft(which) {
  S.left = which; store.set('left', which);
  const fp = $('.fp'); if (!fp) return;
  for (const k of ['map', 'steps', 'sys']) fp.classList.toggle('show-' + k, which === k);
  document.querySelectorAll('[data-left]').forEach(b => b.classList.toggle('on', b.dataset.left === which));
  if (which === 'map' && !$('#dgm svg')) await drawDiagram($('#dgm'), S.review);
  if (which === 'sys' && !$('#sys svg')) await drawSystem();
  markDiagram();
  $('.paths .step.on')?.scrollIntoView({ block: 'nearest' });
}
// the box of the function you read is marked in the picture
function markDiagram() {
  const id = S.stepId;
  document.querySelectorAll('#dgm g.node').forEach(n => n.classList.toggle('dsel', n.dataset.unit === id));
}
async function renderStep(cur, flat) {
  const ps = paths(), p = ps[cur.pi], u = U(cur.id), k = flat.indexOf(cur);
  S.stepId = cur.id;
  const link = id => { const x = flat.find(s => s.id === id); return x ? `<a data-step="${x.pi}.${x.si}">${esc(U(id).name)}</a>` : `<span>${esc(U(id)?.name ?? id)}</span>`; };
  const from = Object.values(S.review.units).filter(x => x.calls.includes(u.id)), to = u.calls.filter(id => U(id));
  const nav = `<div class="stepnav"><button class="ghost" ${k ? `data-step="${flat[k - 1].pi}.${flat[k - 1].si}"` : 'disabled'}>Back</button><span class="muted">${k + 1} of ${flat.length}</span>${k < flat.length - 1 ? `<button data-step="${flat[k + 1].pi}.${flat[k + 1].si}">Next step</button>` : '<a class="btn" href="#/todo">Go to To do</a>'}</div>`;
  // a task's risks (from the agent's notes) show on the first step of that task
  const taskRisks = cur.si === 0 && p.task && ps.findIndex(x => x.task === p.task) === cur.pi ? p.task.risks ?? [] : [];
  // each risk says who raised it: the notes (the agent's, or Claude's from the code), Claude's summary, or diffmap's own reading of the code (no AI)
  const seenR = new Set(), risks = cur.si === 0 && p.f ? [...taskRisks.map(t => [t, notesSrc()]), [p.f.risk, 'summary'], ...staticRisks(p.f.facts).map(t => [t, 'code'])]
    .filter(([t]) => t && !seenR.has(t) && seenR.add(t)) : [];
  $('#stepv').innerHTML = `
    <div class="stephead"><h2>${esc(u.name)}</h2><span class="st st-${u.change ?? 'unchanged'}">${u.change ?? 'unchanged'}</span>${svcOf(u.file) ? svcChip(svcOf(u.file)) : ''}<a class="loc" data-file="${esc(u.file)}" data-line="${u.at ?? u.start}">${esc(u.file)}:${u.at ?? u.start}</a></div>
    <div class="usum">${sayMark(u)}${esc(say(u))}</div>
    ${from.length || to.length ? `<div class="nbrs">${from.length ? `<span class="muted">Called by</span> ${from.slice(0, 4).map(x => link(x.id)).join(', ')}` : ''}${from.length && to.length ? ' <span class="arr">·</span> ' : ''}${to.length ? `<span class="muted">Calls</span> ${to.slice(0, 5).map(link).join(', ')}` : ''}</div>` : ''}
    ${fileBar(u.file, u.at ?? u.start)}<div id="stepcode"><div class="muted">Loading code…</div></div>
    <div class="muted codehint">${wordsSwitch()}<span>Click a name to see what it is and where it is used; Ctrl+click to go to it. Hover a line to see it in words; W shows all of it in words.</span></div>
    ${risks.length ? `<div class="risks"><b>What can break it</b><ul>${risks.map(([x, src]) => `<li>${srcTag(src)} ${esc(x)}</li>`).join('')}</ul></div>` : ''}
    ${cur.si === 0 && p.f?.ai ? `<details class="more pathmore"><summary>What this whole path does</summary><div class="pathsum">${esc(p.f.ai)}</div></details>` : ''}${nav}`;
  const fd = await fileData(u.file).catch(() => null), range = fd?.unitRows[u.id];
  if (S.stepId !== cur.id) return; // another step was picked while this one loaded
  markDiagram();
  const html = range ? await codeHtml(fd.rows.slice(range[0], range[1] + 1), fd.lang, fd.effects, fd.shorts, fd.path) : '<div class="muted">Code not available.</div>';
  if (S.stepId === cur.id && $('#stepcode')) $('#stepcode').innerHTML = html;
}
document.addEventListener('keydown', e => {
  if (!$('#stepv') || e.target.closest('input,textarea') || !['ArrowRight', 'ArrowLeft'].includes(e.key)) return;
  const b = $(`.stepnav [data-step]:${e.key === 'ArrowRight' ? 'last-child' : 'first-child'}`);
  if (b) selectStep(b.dataset.step);
});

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
// each ⋯ in the coloured html gets the text it replaced as a tooltip
const markCuts = (html, cut) => { let k = 0; return cut.length ? html.replace(/⋯/g, () => `<span class="cut" data-cut="${esc(cut[k++] ?? '')}">⋯</span>`) : html; };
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
    // Monaco is 3.7 MB: until it is loaded, show plain text (the next render colours it)
    const m = await Promise.race([monacoReady, new Promise(r => setTimeout(r, 300))]);
    if (!m) throw 0;
    lines = (await m.editor.colorize(rows.map(r => r.s).join('\n'), lang, { tabSize: 2 })).split(/<br\s*\/?>/);
  } catch { lines = rows.map(r => esc(r.s)); }
  // all-new code: green everywhere is noise, so only the gutter stays green and colour is left for meaning
  const allNew = rows.every(r => r.t === '+');
  const bar = path && !snipLint ? `<div class="codebar"><button class="ghost" data-ask>Ask Claude about this</button></div>` : '';
  return `<div class="code${allNew ? ' allnew' : ''}" data-path="${esc(path ?? '')}">${bar}${rows.map((r, i) => {
    const fx = effectOf(r, effects);
    let lt = r.t !== '-' && r.n ? (snipLint ?? S.lint.get(path))?.[r.n]?.filter(x => !isIgnored({ ...x, path })) : null;
    if (lt && !lt.length) lt = null;
    return `<div class="ln t${r.t === ' ' ? 's' : r.t === '+' ? 'a' : 'd'}${fx ? ' fxl fx-' + fx.cls : ''}${lt ? ' haslint' : ''}"${r.i != null ? ` data-i="${r.i}"` : ''}><span class="no">${r.o ?? ''}</span><span class="no">${r.n ?? ''}</span><span class="mk">${r.t === ' ' ? '' : r.t}</span><span class="src">${markCuts(lines[i] ?? '', r.cut)}</span>${lt ? lt.map(x => `<span class="linttag ${x.tool}" title="${esc(x.message)}">${TOOLMK[x.tool] ?? '⚠'} ${esc(x.rule)}</span>`).join('') : ''}${fx ? `<span class="fxtag">${esc(fx.tag)}</span>` : ''}</div>${lt ? `<div class="en lintmsg">${lt.map(x => `<div><span class="enmk">${TOOLMK[x.tool] ?? '⚠'}</span><span class="lmsg">${srcTag(x.tool)} ${esc(x.message)}</span>${fixBtn({ ...x, path, line: r.n })}</div>`).join('')}</div>` : ''}`;
  }).join('')}</div>`;
}
const foldHtml = (key, sig, what, n, changed) => `<div class="fold ${changed ? 'changed' : ''}" data-open="${esc(key)}" title="click to show the code">
  <span class="arrow">▸</span><code>${esc(sig)}</code><span class="what">${esc(what ?? '')}</span><span class="lines">${n} line${n === 1 ? '' : 's'}${changed ? ' · changed' : ''}</span></div>`;


// ---------- files ----------
async function renderFiles(path) {
  const mine = S.fileSeq = (S.fileSeq ?? 0) + 1; // a newer render (another file, another branch) wins
  const r = S.review;
  const files = r.files;
  const q = S.filter.toLowerCase();
  const groups = byLayer(files.map(f => f.path), p => p).map(([l, ps]) => [LAYER[l][0], ps]);
  if (!path) path = groups.flatMap(g => g[1]).find(p => !p.startsWith('.diffmap/')) ?? files[0]?.path;
  // All files: the whole repo, to read code the change never touched
  const all = S.fileScope === 'all';
  if (all && S.treeFor !== r.sig) { const t = await api('/api/tree', P(), { quiet: true }).catch(() => ({ files: [] })); if (mine !== S.fileSeq) return; S.tree = t.files; S.treeFor = r.sig; }
  const scope = `<div class="fscope"><button class="ghost${all ? '' : ' on'}" data-fscope="changed">Changed (${files.length})</button><button class="ghost${all ? ' on' : ''}" data-fscope="all">All files</button></div>`;
  const treeHits = all ? S.tree.filter(p => p.toLowerCase().includes(q)) : [];
  const list = all ? treeHits.slice(0, 500).map(p => { const f = files.find(x => x.path === p), cut = p.lastIndexOf('/') + 1;
    return `<div class="fi ${p === path ? 'on' : ''}" data-file="${esc(p)}" title="${esc(p)}">${f ? `<span class="s-${f.status}">${f.status}</span>` : '<span></span>'}<span class="nm"><span class="muted">${esc(p.slice(0, cut))}</span>${esc(p.slice(cut))}</span></div>`; }).join('')
    + (treeHits.length > 500 ? `<div class="muted">+${treeHits.length - 500} more: type to narrow</div>` : '') : groups.map(([title, ps]) => {
    const fs = ps.map(p => files.find(f => f.path === p)).filter(f => f?.path.toLowerCase().includes(q));
    return fs.length ? `<div class="g">${esc(title)} (${fs.length})</div>` + fs.map(f => `<div class="fi ${f.path === path ? 'on' : ''}" data-file="${esc(f.path)}" title="${esc(f.path)}">
      <span class="s-${f.status}">${f.status}</span><span class="nm">${esc(f.path)}</span><span class="muted">+${f.add} −${f.del}</span></div>`).join('') : '';
  }).join('');
  const keepPane = $('.fpane')?.scrollTop, keepList = $('.flist')?.scrollTop;
  const meta = files.find(f => f.path === path);
  const inFlow = path && flatSteps().find(x => U(x.id)?.file === path);
  $('#view').innerHTML = `<div class="files">
    <div class="flist">${scope}<input id="ffilter" placeholder="Filter files" value="${esc(S.filter)}">${list || `<div class="empty">${files.length || all ? 'No file matches.' : 'No changed files.'}</div>`}</div>
    <div class="fpane">${path ? `
      <div class="fhead"><span class="path">${esc(path)}</span>${meta ? `<span class="s-${meta.status}">${meta.status}</span><span class="muted">${meta.from ? `moved from ${esc(meta.from)} · ` : ''}+${meta.add} −${meta.del}</span>` : '<span class="st st-unchanged">unchanged</span>'}
        <span class="spacer"></span>${wordsSwitch()}
        ${meta ? `<button class="ghost ${S.fileMode === 'skim' ? 'on' : ''}" data-mode="skim">Skim</button><button class="ghost ${S.fileMode === 'diff' ? 'on' : ''}" data-mode="diff">Full diff</button>` : ''}</div>
      ${inFlow ? `<div class="infl"><a data-step="${inFlow.pi}.${inFlow.si}">See this file in the Flow →</a></div>` : ''}
      <div id="fbody"></div>` : ''}</div></div>`;
  if (!path) return;
  const fd = await fileData(path).catch(e => ({ error: e.message }));
  const body = $('#fbody');
  if (mine !== S.fileSeq || !body) return;
  if (fd.error || !fd.loaded) { body.innerHTML = `<div class="empty">${esc(fd.error ?? (meta?.binary ? 'Binary file.' : meta?.big ? 'Too big to show (over 2 MB): diffmap lists it but never reads it.' : meta ? 'Not shown here (generated, lock or very large file). Full diff shows it.' : 'Not found in this repo.'))}</div>`; return; }
  if (S.fileMode === 'diff' && meta) return showMonaco(body, fd);
  // a jump to a line (Ctrl+click, Ctrl+P) opens the block that holds it, even in an unchanged file
  const line = +new URLSearchParams(location.hash.split('?')[1] ?? '').get('line'), at = line ? fd.rows.findIndex(x => x.t !== '-' && x.n === line) : -1;
  const parts = await Promise.all(fd.blocks.map(async (b, i) => {
    if (b.hidden && !(at >= b.from && at <= b.to)) return '';
    const u = b.unit && U(b.unit);
    const key = `blk:${path}:${b.unit ?? i}`;
    const rows = fd.rows.slice(b.from, b.to + 1);
    const open = (at >= b.from && at <= b.to) || (b.code ? !S.open.has('closed:' + key) : S.open.has(key));
    if (open) return `<div class="collapse" data-open="${esc(b.code ? 'closed:' + key : key)}">▾ fold</div>${await codeHtml(rows, fd.lang, fd.effects, fd.shorts, fd.path)}`;
    return foldHtml(b.code ? 'closed:' + key : key, u ? (u.sig || u.name) : b.label, u ? say(u) : '', rows.length, b.changed);
  }));
  if (mine !== S.fileSeq) return;
  body.innerHTML = `<div class="box">${parts.join('')}</div>`;
  // same file again (a fold, a live refresh): stay where you were
  const again = S.lastFile === path && S.lastLine === line && keepPane != null;
  if (again) $('.fpane').scrollTop = keepPane;
  if (keepList) $('.flist').scrollTop = keepList;
  S.lastFile = path; S.lastLine = line;
  const el = line && [...body.querySelectorAll('.ln')].find(el => el.children[1].textContent === String(line));
  if (el) { if (!again) el.scrollIntoView({ block: 'center' }); el.classList.add('jumped'); } // a live refresh keeps your scroll, not the jump
}

let diffEditor;
async function showMonaco(body, fd) {
  body.innerHTML = '<div id="monaco"></div>';
  const m = await monacoReady;
  diffEditor?.dispose();
  diffEditor = m.editor.createDiffEditor($('#monaco'), { readOnly: true, automaticLayout: true, theme: 'vs-dark', renderSideBySide: true, hideUnchangedRegions: { enabled: true }, minimap: { enabled: false } });
  const txt = keep => fd.rows.filter(r => r.t === ' ' || r.t === keep).map(r => r.s).join('\n');
  diffEditor.setModel({ original: m.editor.createModel(txt('-'), fd.lang), modified: m.editor.createModel(txt('+'), fd.lang) });
  const line = +new URLSearchParams(location.hash.split('?')[1] ?? '').get('line');
  if (line) { const ed = diffEditor.getModifiedEditor(); ed.revealLineInCenter(line); ed.setSelection(new m.Range(line, 1, line, 1e4)); }
}

// static checks: what the change made (added lines / changed files). Each finding is shown in its code, with why it matters,
// a Fix button (Claude Code edits the worktree) and an Ignore button (old code you do not want to touch now).
const TOOLS = { eslint: 'Lint (project ESLint)', biome: 'Lint (Biome)', tsc: 'Types (tsc)', knip: 'Unused code (Knip)', jscpd: 'Copy-paste (jscpd)', semgrep: 'Security (Semgrep)', rules: 'Your written rules', risk: 'Common risk', you: 'How you review' };
// Claude's hits: a written rule, or one of the common risks it checks on every change
const CLAUDE_TOOLS = new Set(['rules', 'risk', 'you']), claudeTool = h => /^risk: /.test(h.rule) ? 'risk' : /^you: /.test(h.rule) ? 'you' : 'rules';
const TOOLMK = { rules: '✎', risk: '⚠', you: '◉', jscpd: '⧉', semgrep: '⛨', knip: '∅', tsc: 'T' };
// who raised a finding or a risk, on every one: AI (Claude), a linter, a scanner, the agent's notes, or diffmap's code analysis (no AI)
const SRC = {
  eslint: ['lint', 'Linter · ESLint'], biome: ['lint', 'Linter · Biome'], knip: ['lint', 'Unused code · Knip'], jscpd: ['lint', 'Copy-paste · jscpd'],
  tsc: ['types', 'Type checker · tsc'], semgrep: ['sec', 'Security scan · Semgrep'],
  rules: ['ai', 'AI · Claude, written rules'], risk: ['ai', 'AI · Claude, common risks'], you: ['ai', 'AI · Claude, how you review'], summary: ['ai', 'AI · Claude summary'],
  notes: ['notes', "Agent's notes"], notesai: ['ai', 'AI · Claude, notes from the code'], code: ['code', 'Code analysis · no AI'],
};
const srcTag = k => { const [c, t] = SRC[k] ?? ['code', k]; return `<span class="srctag src-${c}" title="Where this came from">${esc(t)}</span>`; };
// the notes: the agent's own (its /diffmap-notes or a copy of its chat), or diffmap's Claude reading the code when the agent left none
const notesSrc = () => S.review?.notes?.writtenBy === 'diffmap' ? 'notesai' : 'notes';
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
  semgrep: 'Semgrep found a pattern that can be a security problem.', rules: "This line breaks a rule in the repo's written rules.", risk: 'A mistake AI-written code often makes and no linter sees.', knip: 'Knip found code that nothing uses.', jscpd: 'Copied code.' };
const BIG = new Set(['noExcessiveCognitiveComplexity', 'duplicate', 'unused-file']); // fixes that usually touch many lines
const FIXES = []; // ponytail: findings by index for the buttons; grows per render, small
const fixState = new Map(); // finding key -> 'running' | answer
const fkey = f => `${f.tool}|${f.rule}|${f.path}|${f.text ?? f.line}`;
const rkey = f => `${f.tool}|${f.rule}`;
// Ignore: never show it on this branch (saved). Hide: put it away while you are on this page; leave it (another tab, page or branch)
// and come back, and it shows again. "show them" brings them back sooner
const ignoredOnly = () => new Set(store.get('ign:' + S.wt, []));
let HIDDEN = { at: '', keys: new Set() }; // the page (branch + route) the hidden ones belong to
const hiddenNow = () => HIDDEN.keys;
const ignored = () => new Set([...ignoredOnly(), ...hiddenNow()]);
const isIgnored = (f, ign = ignored()) => ign.has(fkey(f)) || ign.has(rkey(f));
function ignore(k) { const s = ignoredOnly(); s.add(k); store.set('ign:' + S.wt, [...s]); route(true); }
function hide(k) { HIDDEN.keys.add(k); route(true); }
function unhide() { HIDDEN.keys.clear(); route(true); }
// Copy: a problem as one line of text, ready to paste to an agent or a ticket
const findingText = f => `${f.path}:${f.line} ${f.rule.replace(/^(risk|you): /, '')} (${CLAUDE_TOOLS.has(f.tool) ? `Claude, ${f.severity ?? 'medium'}` : f.tool}): ${f.message}`;
async function copyText(text, btn) {
  try { await navigator.clipboard.writeText(text); }
  catch { const t = document.createElement('textarea'); t.value = text; document.body.append(t); t.select(); document.execCommand('copy'); t.remove(); }
  if (btn) { const was = btn.textContent; btn.textContent = 'Copied ✓'; setTimeout(() => { btn.textContent = was; }, 1500); }
}
// every problem To do shows (not the hidden or ignored ones), worst first, and the deleted tests
function allProblemsText() {
  const r = S.review, { all } = todoItems(r), SEV = { high: 0, medium: 1, low: 2 };
  const claude = all.filter(f => CLAUDE_TOOLS.has(f.tool)).sort((a, b) => Number(minor(a)) - Number(minor(b)) || (SEV[a.severity ?? 'medium'] - SEV[b.severity ?? 'medium']));
  const stat = all.filter(f => !CLAUDE_TOOLS.has(f.tool));
  const part = (title, fs) => fs.length ? `${title} (${fs.length}):\n${fs.map(f => '- ' + findingText(f)).join('\n')}` : '';
  const gone = goneTests(r).map(f => `- ${f.path} (deleted, -${f.del} lines)`);
  return [part('Claude checks', claude), part('Static checks', stat), gone.length ? `Tests removed (${gone.length}):\n${gone.join('\n')}` : ''].filter(Boolean).join('\n\n');
}
// Fix: Claude works out the change and shows it; nothing is written until you press Apply
function fixBtn(f) {
  const i = FIXES.push(f) - 1;
  const put = `<button class="ghost fixbtn" data-copy="${i}" title="Copy this problem as text: file:line, rule, message">Copy</button><button class="ghost fixbtn" data-hide="${i}" title="Put it away while you are on this page. Leave the page and come back, and it shows again.">Hide</button><button class="ghost fixbtn" data-ignore="${i}" title="Never show it on this branch: old code you will not change.">Ignore</button>`;
  if (!S.review?.checks?.canFix) return put;
  const st = fixState.get(fkey(f));
  if (st === 'running') return '<span class="fixst">Claude is working out a fix…</span>';
  if (st === 'applying') return '<span class="fixst">Applying…</span>';
  if (st?.edits) return fixPlanHtml(st, i);
  if (st) return `<span class="fixst${st.ok ? '' : ' no'}" title="${esc(st.say)}">${st.ok ? '✓ ' : ''}${esc(st.say.slice(0, 160))}</span>${st.ok ? '' : `<button class="ghost fixbtn" data-fix="${i}">Try again</button>`}${put}`;
  return `<button class="ghost fixbtn" data-fix="${i}" title="Claude works out the fix and shows it to you first">${BIG.has(f.rule) ? 'Try to fix' : 'Fix'}</button>${put}`;
}
// the proposed fix: what it changes in words, then the lines before (red) and after (green), with the lines both share in grey
function fixPlanHtml(plan, i) {
  const one = e => {
    let a = 0, z = 0; const o = e.old, n = e.new;
    while (a < o.length && a < n.length && o[a] === n[a]) a++;
    while (z < o.length - a && z < n.length - a && o[o.length - 1 - z] === n[n.length - 1 - z]) z++;
    const ctx = (ls, from) => ls.map((l, k) => `<div class="fxs"><span class="no">${from + k}</span>  ${esc(l)}</div>`).join('');
    return `<div class="fxd"><div class="fxloc">${esc(e.path)}:${e.line + a}</div>${ctx(o.slice(Math.max(0, a - 2), a), e.line + Math.max(0, a - 2))}${o.slice(a, o.length - z).map((l, k) => `<div class="fxdel"><span class="no">${e.line + a + k}</span>- ${esc(l)}</div>`).join('')}${n.slice(a, n.length - z).map(l => `<div class="fxadd"><span class="no"></span>+ ${esc(l)}</div>`).join('')}${ctx(o.slice(o.length - z, o.length - z + 2), e.line + o.length - z)}</div>`;
  };
  return `<div class="fixplan"><div class="fixsay"><b>Proposed fix:</b> ${esc(plan.say)}</div>${plan.edits.map(one).join('')}
    <div class="fixbtns"><button class="fixbtn" data-fixapply="${i}">Apply</button><button class="ghost fixbtn" data-fixcancel="${i}">Cancel</button></div></div>`;
}
async function fixIt(i, btn) {
  const f = FIXES[i], k = fkey(f);
  fixState.set(k, 'running'); btn.outerHTML = '<span class="fixst">Claude is working out a fix…</span>';
  const r = await api('/api/fix?' + new URLSearchParams(P()), {}, { method: 'POST', body: JSON.stringify(f) }).catch(e => ({ ok: false, say: e.message }));
  fixState.set(k, r.ok ? r : { ok: false, say: /^(too big|no quick|cannot)/i.test(r.say ?? '') ? r.say : 'No quick fix: ' + (r.say || 'Claude gave no answer.') });
  route(true);
}
async function applyFix(i) {
  const k = fkey(FIXES[i]), plan = fixState.get(k);
  fixState.set(k, 'applying'); route(true);
  const r = await api('/api/fix/apply?' + new URLSearchParams(P()), {}, { method: 'POST', body: JSON.stringify({ id: plan.id }) }).catch(e => ({ ok: false, say: e.message }));
  fixState.set(k, r.ok ? { ok: true, say: 'Fixed: ' + plan.say } : { ok: false, say: r.say });
  S.files.clear(); await loadReview(); route(true); // the file changed: reload it and the checks
}
// one finding, shown in its code: filled in after render by fillSnips (colouring is async)
const SNIPS = [];
const snip = f => `<div class="fsnip"><a class="fsloc" data-file="${esc(f.path)}" data-line="${f.line}">${esc(f.path)}:${f.line}</a><div data-snip="${SNIPS.push(f) - 1}"></div></div>`;
async function fillSnips() {
  // always the live page: a re-render during an await replaces the elements, so a list taken up front would fill detached ones
  for (let el; (el = document.querySelector('[data-snip]'));) {
    const f = SNIPS[+el.dataset.snip];
    el.removeAttribute('data-snip');
    if (!f?.code?.length) { el.innerHTML = `<div class="en lintmsg"><div><span class="lmsg">${esc(f?.message ?? '')}</span>${f ? fixBtn(f) : ''}</div></div>`; continue; }
    const ext = f.path.split('.').pop();
    el.outerHTML = await codeHtml(f.code, { ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript', json: 'json' }[ext] ?? 'plaintext', {}, [], f.path, { [f.line]: [f] });
  }
}
// ---------- To do: what you must act on. Static checks, then Claude's check against the written rules ----------
function todoItems(r) {
  const c = r.checks ?? {}, ign = ignored();
  const raw = [...(c.findings ?? []), ...(c.rules ?? []).map(h => ({ ...h, tool: claudeTool(h) }))];
  return { c, raw, all: raw.filter(f => !isIgnored(f, ign)) };
}
const goneTests = r => r.files.filter(f => f.layer === 'tests' && f.status === 'D');
// minor Claude findings (style / rule-only, or a problem the code had before this change) are listed but not counted
const minor = f => CLAUDE_TOOLS.has(f.tool) && f.tool !== 'you' && (f.old || f.severity === 'low'); // what you asked for is never folded away
const todoCount = r => todoItems(r).all.filter(f => !minor(f)).length + goneTests(r).length;
// a file named in the agent's words becomes a link (full path, or a name only one changed file has)
const linkFiles = (s, r) => esc(s).replace(/[\w./-]+\.\w+/g, m => {
  const hits = r.files.filter(f => f.path === m || f.path.endsWith('/' + m)), p = hits.length === 1 ? hits[0].path : r.files.find(f => f.path === m)?.path;
  return p ? `<a data-file="${esc(p)}">${m}</a>` : m;
});
function renderTodo() {
  const r = S.review, { c, raw, all } = todoItems(r), nIgn = raw.length - all.length, n = r.notes;
  const hid = hiddenNow(), ignOnly = ignoredOnly(), nHid = raw.filter(f => hid.has(fkey(f)) && !isIgnored(f, ignOnly)).length;
  // tests the change deletes: easy to miss in a long diff, and the first thing a reviewer must know
  const gone = goneTests(r), codeAdded = Object.values(r.units).some(u => u.change), testsTouched = r.files.some(f => f.layer === 'tests' && f.status !== 'D');
  const testsPart = gone.length ? `<section><h2>Tests removed <span class="cnt">${gone.length}</span></h2><div class="warn">This change deletes tests. Make sure that was on purpose.</div>
      <ul class="qs">${gone.map(f => `<li><a data-file="${esc(f.path)}">${esc(f.path)}</a> <span class="muted">−${f.del} lines</span></li>`).join('')}</ul>${codeAdded && !testsTouched ? '<div class="muted">No test was added or changed for the new code.</div>' : ''}</section>`
    : codeAdded && !testsTouched ? '<section><h2>Tests</h2><div class="muted">No test was added or changed for the new code.</div></section>' : '';
  const group = fs => {
    const byRule = {};
    fs.forEach(f => (byRule[f.rule] ??= []).push(f));
    return Object.entries(byRule).sort((a, b) => b[1].length - a[1].length).map(([rule, fs]) => {
      const f0 = fs[0], why = WHY[rule] ?? TOOLWHY[f0.tool] ?? '';
      return `<div class="chk"><div class="chkh"><span class="linttag ${f0.tool}">${TOOLMK[f0.tool] ?? '⚠'} ${esc(rule)}</span>${srcTag(f0.tool)} <b>${fs.length}×</b>
        ${BIG.has(rule) ? '<span class="bigtag" title="The fix may change many lines. It can be out of scope for this change.">big change</span>' : ''}
        <span class="spacer"></span><button class="ghost fixbtn" data-ignorerule="${FIXES.push(f0) - 1}" title="Hide every ${esc(rule)} finding on this branch">Ignore all</button></div>
        ${why ? `<div class="why">${md(why)}</div>` : ''}
        ${fs.slice(0, 3).map(snip).join('')}
        ${fs.length > 3 ? `<details class="more"><summary>${fs.length - 3} more</summary>${fs.slice(3, 40).map(snip).join('')}${fs.length > 40 ? `<div class="muted">+${fs.length - 40} more. Open the files to see them.</div>` : ''}</details>` : ''}</div>`;
    }).join('');
  };
  // Claude's findings one by one, worst first (security / money / data, then wrong behaviour); rule-only and style ones folded away
  const sevOf = f => f.severity ?? 'medium', SEVN = { high: 'serious', medium: 'wrong behaviour' };
  const claudeHtml = fs => {
    const big = fs.filter(f => !minor(f)), low = fs.filter(minor);
    return big.map(f => `<div class="chk"><div class="chkh">${f.tool === 'you' && sevOf(f) === 'low' ? '<span class="sev">look here</span>' : `<span class="sev ${sevOf(f)}">${SEVN[sevOf(f)] ?? 'look here'}</span>`}<span class="linttag ${f.tool}">${TOOLMK[f.tool] ?? '⚠'} ${esc(f.rule.replace(/^(risk|you): /, ''))}</span>${srcTag(f.tool)}</div>${snip(f)}</div>`).join('')
      + (low.length ? `<details class="more"><summary>${low.length} minor: style, written rules, or a problem the code already had before this change</summary>${group(low)}</details>` : '');
  };
  const stat = all.filter(f => !CLAUDE_TOOLS.has(f.tool)), rules = all.filter(f => CLAUDE_TOOLS.has(f.tool));
  const ran = ['eslint', 'biome', 'tsc', 'semgrep', 'jscpd', 'knip'].filter(t => !/does not use/.test(c.tools?.[t] ?? ''))
    .map(t => `<li><b>${TOOLS[t]}</b> <span class="muted">${esc(c.tools?.[t] ?? (c.state === 'running' ? 'running…' : ''))}</span></li>`).join('');
  const st = c.rulesState?.state;
  const rulesPart = !c.rulesState ? '<div class="muted">No code changed.</div>'
    : st === 'done' ? (rules.length ? claudeHtml(rules) :`<div class="ok">✓ Nothing found${c.rulesFile ? ': the change follows the written rules' : ''}.</div>`)
    : st === 'running' ? '<div class="muted">Claude is checking the change…</div>'
    : !r.claude?.enabled ? '<div class="muted">Claude is off, so nothing reads the change for these.</div>'
    : `${st === 'error' ? `<div class="warn">The check failed: ${esc(c.rulesState.error)}</div>` : '<div class="muted">Runs when Claude summarizes the change.</div>'}<button data-rulescheck>Check now</button>`;
  const fx = c.fixing ?? {}, last = fx.running ? `<div class="fixst">Claude is fixing ${fx.running} problem${fx.running > 1 ? 's' : ''}…</div>` : fx.last ? `<div class="fixst">Last fix: ${esc(fx.last)}</div>` : '';
  $('#view').innerHTML = `<div class="todo">
    <h1>To do${todoCount(r) ? ` <span class="cnt">${todoCount(r)}</span>` : ''}${all.length || goneTests(r).length ? ' <button class="ghost fixbtn" data-copyall title="Copy every problem shown here as text (not the hidden or ignored ones)">Copy all</button>' : ''}</h1>
    <p class="muted">Problems in the lines this change added. Old code is not checked. Fix shows you Claude's change before anything is written. Hide puts one away for now; Ignore hides it on this branch for good.${c.canFix ? '' : ' Fix only works on a local folder, not on a PR or a commit range.'}</p>
    ${last}${testsPart}
    <section><h2>Claude checks${rules.filter(f => !minor(f)).length ? ` <span class="cnt">${rules.filter(f => !minor(f)).length}</span>` : ''}</h2>
      <p class="muted">What linters miss: who may do an action, ids taken from the request, quiet fallbacks to the first user, checks that disagree with their message, missing state checks, weakened tests${c.rulesFile ? `, and the rules in ${esc(c.rulesFile)} (the project's rules win)` : ''}${S.reviewPrompt ? ', and how you review (◉)' : ''}.</p>${promptBox()}${rulesPart}</section>
    <section><h2>Static checks${stat.length ? ` <span class="cnt">${stat.length}</span>` : ''}</h2>
      ${stat.length ? group(stat) : c.state === 'running' ? '<div class="muted">Running…</div>' : '<div class="ok">✓ No problems found.</div>'}
      <details class="more"><summary>Which tools ran</summary><ul class="ran">${ran}</ul>${c.uses?.length ? `<div class="muted">The project's own settings win over diffmap's: ${c.uses.map(u => `<code>${esc(u)}</code>`).join(', ')}.</div>` : ''}</details></section>
    ${n?.questions?.length ? `<section><h2>Questions to answer ${srcTag(notesSrc())}</h2><ul class="qs">${n.questions.map(q => `<li>${linkFiles(q, r)}</li>`).join('')}</ul></section>` : ''}
    ${n?.decisions?.length ? `<section><h2>Choices the agent made for you ${srcTag(notesSrc())}</h2><div class="decs">${n.decisions.map(d => `<div class="dec"><b>${esc(d.chose)}</b>${d.instead ? ` <span class="muted">instead of</span> ${esc(d.instead)}` : ''}${d.why ? `<div class="muted">${linkFiles(d.why, r)}</div>` : ''}${d.file ? `<a data-file="${esc(d.file)}">${esc(d.file)}</a>` : ''}</div>`).join('')}</div></section>` : ''}
    ${nHid ? `<div class="muted hidd">${nHid} hidden for now · <a data-unhide>show them</a></div>` : ''}${nIgn - nHid ? `<details class="more ignd"><summary>${nIgn - nHid} ignored on this branch</summary><ul>${[...ignoredOnly()].map(k => { const [tool, rule, path, at] = k.split('|'); return `<li><span class="muted">${esc(TOOLS[tool] ?? tool)}</span> ${esc(rule.replace(/^(risk|you): /, ''))} ${path ? `<span class="muted">· ${esc(path)}${/^d+$/.test(at) ? ':' + at : ''}</span>` : '<span class="muted">· everywhere</span>'} <a data-unignore="${esc(k)}">show again</a></li>`; }).join('')}</ul><a data-unignore>Show all again</a></details>` : ''}</div>`;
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


// ---------- code in words: lines are translated to pseudo-code when you look (server, cached by line text):
// changed code is translated as soon as it shows; Words mode translates all code on screen; unchanged code in Code mode: a block you rest on.
// Words mode: every line reads in words; hover one and its real code pops up ----------
const PSEUDO = new Map(); // path:rowIndex -> pseudo-code
let psBusy = 0, psGen = 0; const psWait = []; // psGen: bumped when the words are cleared (other branch or diff)
S.words = store.get('words', false);
document.body.classList.toggle('words', S.words);
async function loadPseudo(code) {
  if (code.dataset.ps) return;
  const path = code.dataset.path, lns = [...code.querySelectorAll('.ln[data-i]')], is = lns.map(l => +l.dataset.i);
  // already here from another view of the same lines: no request
  if (lns.some(l => PSEUDO.has(path + ':' + l.dataset.i))) { code.dataset.ps = 'done'; return wordsIn(code); }
  code.dataset.ps = 'loading'; code.classList.add('psload');
  // an agent is editing (the diff changed in the last 5 s): wait until it stops, or every edit pays for its lines again
  for (let w; (w = 5000 - (Date.now() - (S.lastSigChange || 0))) > 0;) { await new Promise(r => setTimeout(r, w)); if (!code.isConnected) return; }
  // at most 2 of these at once: each can wait on Claude for a while, and the browser only keeps 6 requests open per server,
  // so more would hold up everything else (the map, the branch list)
  if (psBusy >= 2) await new Promise(r => psWait.push(r)); else psBusy++;
  // gone from the screen while it waited (other step, branch, file): give the turn to the next one
  if (!code.isConnected) { const next = psWait.shift(); if (next) next(); else psBusy--; return; }
  const gen = psGen, wt = S.wt;
  try {
    // the server takes 400 rows a request: a longer block (a whole unchanged file) goes in parts, or its end never got words
    const lines = {}, lo = Math.min(...is), hi = Math.max(...is);
    try {
      for (let from = lo; from <= hi; from += 400) {
        const got = await api('/api/lines?' + new URLSearchParams(P()), {}, { method: 'POST', body: JSON.stringify({ path, from, to: Math.min(hi, from + 399), pseudo: true }), quiet: true });
        got.lines ??= {}; Object.assign(lines, got.lines);
        if (gen !== psGen || !code.isConnected) break;
        for (const [i, t] of Object.entries(got.lines)) PSEUDO.set(path + ':' + i, t); // show each part as it comes
        if (from + 400 <= hi) wordsIn(code);
      }
    } finally { const next = psWait.shift(); if (next) next(); else psBusy--; }
    // the branch or diff changed while Claude worked: these rows are someone else's now, drop the answer
    if (gen !== psGen || wt !== S.wt) { delete code.dataset.ps; code.classList.remove('psload'); return; }
    for (const [i, t] of Object.entries(lines)) PSEUDO.set(path + ':' + i, t);
    code.dataset.ps = 'done';
  } catch (e) { code.dataset.ps = 'error'; code.dataset.pserr = `Could not write these lines in words: ${e.message.slice(0, 140)}. Press Words to try again.`; }
  code.classList.remove('psload');
  wordsIn(code);
  if (S.hoverLn?.closest('.code') === code) popShow(S.hoverLn);
}
function wordsIn(code) { code.querySelectorAll('.ln[data-i]').forEach(ln => (S.words ? showPseudo(ln) : hidePseudo(ln))); }
function showPseudo(ln) {
  const code = ln.closest('.code'), t = PSEUDO.get(code.dataset.path + ':' + ln.dataset.i), src = ln.querySelector('.src');
  if (!t || !src || src.dataset.code != null) return;
  src.dataset.code = src.innerHTML;
  const indent = /^\s*/.exec(src.textContent)[0];
  src.innerHTML = `${indent}<span class="pseudo">${esc(t)}</span>`;
}
function hidePseudo(ln) {
  const src = ln?.querySelector('.src');
  if (src?.dataset.code != null) { src.innerHTML = src.dataset.code; delete src.dataset.code; }
}
// the pop-up over the hovered line: its words (Code mode) or its real code (Words mode). The line itself never changes under the pointer
function popEl() { let p = $('#pspop'); if (!p) { document.body.insertAdjacentHTML('beforeend', '<div id="pspop" role="tooltip"></div>'); p = $('#pspop'); } return p; }
function popHide() { $('#pspop')?.classList.remove('on'); }
function popShow(ln) {
  const src = ln.querySelector('.src'), t = PSEUDO.get(ln.closest('.code').dataset.path + ':' + ln.dataset.i);
  const cut = S.hoverCut?.dataset.cut, html = cut ? esc(cut) : S.words ? src?.dataset.code : t && esc(t);
  if (!html || document.body.classList.contains('ctrl')) return popHide();
  const p = popEl(), r = src.getBoundingClientRect(), indent = src.querySelector('.pseudo')?.getBoundingClientRect().left ?? r.left + (/^\s*/.exec(src.textContent)[0].length * 7.7);
  p.className = S.words || cut ? 'on is-code' : 'on';
  p.innerHTML = html;
  const w = p.offsetWidth, h = p.offsetHeight;
  p.style.left = Math.max(8, Math.min(indent - 10, innerWidth - w - 8)) + 'px';
  p.style.top = (r.top - h - 6 < 8 ? r.bottom + 6 : r.top - h - 6) + 'px';
}
addEventListener('scroll', popHide, true);
function setWords(on) {
  S.words = on; store.set('words', on); document.body.classList.toggle('words', on); popHide();
  if (S.hoverLn?.isConnected) setTimeout(() => popShow(S.hoverLn));
  document.querySelectorAll('[data-words]').forEach(b => b.classList.toggle('on', (b.dataset.words === '1') === on));
  document.querySelectorAll('.code[data-ps="done"]').forEach(wordsIn);
  // a block whose words failed: try it again
  if (on) document.querySelectorAll('.code[data-ps="error"]').forEach(c => { delete c.dataset.ps; delete c.dataset.pserr; loadPseudo(c); });
  wordsOnScreen();
}
const wordsSwitch = () => `<span class="seg wordsw"><button class="ghost${S.words ? '' : ' on'}" data-words="0" title="Show the code (W)">Code</button><button class="ghost${S.words ? ' on' : ''}" data-words="1" title="Show every line in plain words (W)">Words</button></span>`;
document.addEventListener('click', e => { const c = !e.ctrlKey && !e.metaKey && e.target.closest('.cut[data-cut]'); if (c) { S.short = false; store.set('short', false); popHide(); return route(true); } const b = e.target.closest('[data-words]'); if (b) setWords(b.dataset.words === '1'); });
addEventListener('keydown', e => { if ((e.key === 'w' || e.key === 'W') && !e.ctrlKey && !e.metaKey && !e.altKey && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName) && !document.activeElement?.isContentEditable) setWords(!S.words); });
// which code gets its words by itself: the changed code (a block with added or removed lines) as soon as it shows, in Files
// and the Flow, in Code mode too, so hovering it or pressing W is instant. Unchanged code: when you hover it, or with Words on.
// Not the To do snippets (hundreds of them)
const wordsOnScreen = () => {
  if (S.review?.claude?.enabled === false) return;
  for (const c of document.querySelectorAll('.code[data-path]:not([data-path=""]):not([data-ps])'))
    if (S.words || (!c.closest('.todo') && c.querySelector('.ln.ta, .ln.td'))) loadPseudo(c);
};
new MutationObserver(() => { if (S.pick && !S.pick.code.isConnected) clearPick(); wordsOnScreen(); })
  .observe(document.body, { childList: true, subtree: true });
document.addEventListener('mouseover', e => {
  const ln = e.target.closest?.('.code .ln[data-i]'), cut = e.target.closest?.('.cut');
  if (ln === S.hoverLn && cut === S.hoverCut) return;
  S.hoverCut = cut;
  S.hoverLn = ln; popHide();
  if (!ln || !getSelection().isCollapsed) return;
  const code = ln.closest('.code');
  if (cut || code.dataset.ps === 'done') popShow(ln);
  // rest on it a moment first: moving the mouse across the page must not translate every block it passes
  else if (!code.dataset.ps && S.review?.claude?.enabled) setTimeout(() => { if (S.hoverLn === ln) loadPseudo(code); }, 600);
});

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
// another branch or PR: the chat was about the old code and runs in the old folder, so it ends
function endChat() { if (S.chat) { closeChat(); S.chat = null; } }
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
// Esc closes only the top thing: the Settings menu, else the chat, else the picked lines
document.addEventListener('keydown', e => { if (e.key !== 'Escape') return; const st = $('details.settings[open]'); if (st) st.removeAttribute('open'); else if ($('#chat.on')) closeChat(); else if (S.pick) clearPick(); });
// the Settings menu closes on Esc or a click outside it
document.addEventListener('click', e => { const d = $('details.settings[open]'); if (d && !d.contains(e.target)) d.removeAttribute('open'); });

// ---------- Ctrl/Cmd+click a name: go to where it is defined (its step when the Flow has one) ----------
// Ctrl+click reads the real name under the pointer: put the hovered line's code back while Ctrl is down
const setCtrl = on => { document.body.classList.toggle('ctrl', on); if (on) { hidePseudo(S.hoverLn); popHide(); } else if (S.words && S.hoverLn) showPseudo(S.hoverLn); };
addEventListener('keydown', e => (e.key === 'Control' || e.key === 'Meta') && setCtrl(true));
addEventListener('keyup', e => (e.key === 'Control' || e.key === 'Meta') && setCtrl(false));
addEventListener('blur', () => setCtrl(false));
addEventListener('mousemove', e => { const on = e.ctrlKey || e.metaKey; if (on !== document.body.classList.contains('ctrl')) setCtrl(on); });
function note(text) {
  const n = Object.assign(document.createElement('div'), { className: 'toast', textContent: text });
  document.body.append(n); setTimeout(() => n.remove(), Math.max(2500, String(text).length * 60)); // a long message (why a pull was refused) stays long enough to read
}
// ---------- explore the code like VS Code: click a name to see what it is (a field, a type, a function: TypeScript finds it),
// click names inside that to go deeper (◂ goes back), "used in" lists every use. Ctrl+click goes straight to it ----------
const KEYWORDS = new Set('abstract as async await break case catch class const constructor continue debugger declare default delete do else enum export extends false finally for from function get if implements import in instanceof interface is keyof let module namespace new null of private protected public readonly return set static super switch this throw true try type typeof undefined var void while with yield any boolean number string object symbol never unknown bigint'.split(' '));
// the name under the pointer, and where it is: file, line in the current code, the text before it on the line
function nameAt(e) {
  const ln = e.target.closest?.('.code .ln'), src = ln?.querySelector('.src');
  if (!src || e.target.closest('.linttag,.fxtag,.no,button,a')) return null;
  const c = document.caretRangeFromPoint(e.clientX, e.clientY);
  if (!c || !src.contains(c.startContainer)) return null;
  const pre = document.createRange(); pre.setStart(src, 0); pre.setEnd(c.startContainer, c.startOffset);
  const s = src.textContent, i = pre.toString().length, head = /[\w$]*$/.exec(s.slice(0, i))[0];
  const name = head + /^[\w$]*/.exec(s.slice(i))[0];
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) return null;
  const nos = ln.querySelectorAll('.no');
  return { name, ln, before: s.slice(0, i - head.length), line: +(nos[1]?.textContent || 0), path: src.closest('.code').dataset.path,
    of: /([\w$]+)\s*\??\.\s*$/.exec(s.slice(0, i - head.length))?.[1] ?? '' }; // usersService in usersService.update, for the old lookup
}
// its step in the Flow, when the definition is inside one
const stepAt = (file, line) => $('#stepv') && flatSteps().find(st => { const u = U(st.id); return u?.file === file && line >= u.start && line <= (u.end ?? u.start); });
// a click in the code shows where it landed: its line is lit, a caret blinks at the spot (one per window: the page and the peek)
function markHere(e) {
  const ln = e.target.closest?.('.code .ln'), src = ln?.querySelector('.src');
  if (!src || e.target.closest('.no,button,a,.linttag,.fxtag') || !getSelection().isCollapsed) return;
  const inPeek = !!ln.closest('#peek');
  document.querySelectorAll('.ln.here').forEach(l => { if (!!l.closest('#peek') === inPeek) { l.classList.remove('here'); l.querySelector('.caret')?.remove(); } });
  ln.classList.add('here');
  const c = document.caretRangeFromPoint(e.clientX, e.clientY), r = c && src.contains(c.startContainer) ? c.getBoundingClientRect() : null;
  const left = (r && (r.left || r.right) ? r.left : e.clientX) - src.getBoundingClientRect().left;
  src.insertAdjacentHTML('beforeend', `<span class="caret" style="left:${Math.max(0, left)}px"></span>`);
}
document.addEventListener('click', markHere, true); // before the name click, which stops the event
document.addEventListener('click', async e => {
  const jump = e.ctrlKey || e.metaKey;
  if (!jump && (S.words || !getSelection().isCollapsed)) return; // Words mode shows words, not names; a drag picks lines for Claude
  if (jump && e.target.closest?.('.code .ln')) { e.preventDefault(); e.stopImmediatePropagation(); setCtrl(true); } // pseudo-code may cover the line: put the real code back first
  const at = nameAt(e);
  if (!at || (!jump && KEYWORDS.has(at.name))) return;
  e.stopImmediatePropagation(); // this click is about the name: the click-outside closer must not close the window it opens
  const inPeek = !!e.target.closest('#peek');
  if (!jump) return peek(at, inPeek ? null : e);
  const d = await navDef(at);
  if (d.error) return note(d.error);
  closePeek();
  if (d.lib) return note(`${d.name} comes from ${d.file}: ${d.sig}`);
  const x = stepAt(d.file, d.line);
  x ? selectStep(`${x.pi}.${x.si}`) : goFile(d.file, d.line);
}, true);
// TypeScript's answer; for other languages (or a removed line) the old match by name over the parsed repo
async function navDef(at) {
  if (at.line && /\.(m|c)?[jt]sx?$/.test(at.path)) {
    const d = await api('/api/nav', { ...P(), op: 'def', path: at.path, line: at.line, name: at.name, before: at.before.slice(-80) }, { quiet: true }).catch(err => ({ error: err.message }));
    if (!d.error || !d.error.startsWith('TypeScript cannot')) return d;
  }
  const d = await api('/api/def', { ...P(), name: at.name, of: at.of, from: at.path }, { quiet: true }).catch(err => ({ error: err.message }));
  if (d.error) return d;
  const fd = await fileData(d.file).catch(() => null), rows = fd?.rows.filter(r => r.t !== '-') ?? [];
  const range = fd?.unitRows?.[d.id], from = range ? fd.rows[range[0]].n ?? d.line : Math.max(1, d.line - 6), to = range ? fd.rows[range[1]].n ?? d.line : d.line + 6;
  return { file: d.file, line: d.line, from, to: Math.min(to, from + 59), cut: to > from + 59, name: at.name, kind: '', sig: '', code: rows.filter(r => r.n >= from && r.n <= Math.min(to, from + 59)).map(r => r.s), guess: true };
}
// the window: a stack of what you looked at, so ◂ goes back
const PEEK = [];
const KIND_SAYS = { property: 'field', method: 'method', function: 'function', class: 'class', interface: 'type', type: 'type', enum: 'enum', parameter: 'parameter', const: 'constant', let: 'variable', var: 'variable', 'local var': 'variable', alias: 'import', module: 'module', getter: 'getter', setter: 'setter', constructor: 'constructor' };
async function peek(at, ev) {
  if (ev) PEEK.length = 0; // a click in the page starts a new trail; a click inside the window goes deeper
  const item = { at, d: null, refs: null };
  PEEK.push(item);
  showPeek(ev);
  item.d = await navDef(at);
  // clicked a function's (or field's) own name where it is written: what you want then is where it is used
  if (item.d.self && !item.d.error && !at.noSelf) { item.refs = 'loading'; item.refsFirst = true; }
  if (PEEK[PEEK.length - 1] === item) showPeek(null);
  if (item.refs === 'loading') loadRefs(item);
}
async function loadRefs(item) {
  item.refs = 'loading'; if (PEEK[PEEK.length - 1] === item) showPeek(null);
  const a = item.at;
  item.refs = await api('/api/nav', { ...P(), op: 'refs', path: a.path, line: a.line, name: a.name, before: a.before.slice(-80) }, { quiet: true }).catch(err => ({ error: err.message }));
  if (PEEK[PEEK.length - 1] === item) showPeek(null);
}
function refsHtml(r, name) {
  if (r === 'loading') return '<div class="muted peekload">Finding where it is used…</div>';
  if (r.error) return `<div class="muted peekload">${esc(r.error)}</div>`;
  const uses = r.refs.filter(x => !x.def);
  if (!uses.length) return `<div class="muted peekload">${esc(name)} is not used anywhere else in this repo.</div>`;
  const byFile = new Map(); for (const x of uses) (byFile.get(x.file) ?? byFile.set(x.file, []).get(x.file)).push(x);
  return `<div class="peekrefs"><b>Used in ${uses.length} place${uses.length === 1 ? '' : 's'}</b>${[...byFile].map(([f, xs]) => `<div class="prfile">${fileBar(f, xs[0].line)}${xs.map(x => {
    const st = stepAt(x.file, x.line);
    return `<a class="prline" ${st ? `data-step="${st.pi}.${st.si}"` : `data-file="${esc(x.file)}" data-line="${x.line}"`} data-peekclose><span class="no">${x.line}</span>${x.write ? '<span class="st">sets it</span> ' : ''}<code>${esc(x.text)}</code></a>`; }).join('')}</div>`).join('')}</div>`;
}
async function showPeek(ev) {
  const item = PEEK[PEEK.length - 1], { at, d } = item;
  let p = $('#peek');
  if (!p) { p = Object.assign(document.createElement('div'), { id: 'peek' }); document.body.append(p); }
  if (ev) { // under the word you clicked, or above it near the bottom of the window
    const w = Math.min(780, innerWidth - 32), x = Math.max(16, Math.min(ev.clientX - 40, innerWidth - w - 16)), below = ev.clientY < innerHeight * 0.55;
    Object.assign(p.style, { left: x + 'px', width: w + 'px', top: below ? ev.clientY + 16 + 'px' : '', bottom: below ? '' : innerHeight - ev.clientY + 16 + 'px' });
  }
  p.hidden = false;
  const back = PEEK.length > 1 ? `<a data-peekback title="Back to ${esc(PEEK[PEEK.length - 2].at.name)}">◂</a>` : '';
  if (!d || d.error) { p.innerHTML = `<div class="peekh">${back}<b>${esc(at.name)}</b><span class="spacer"></span><a data-peekclose title="Close (Esc)">✕</a></div><div class="muted peekload">${d ? esc(d.error) : 'Looking it up…'}</div>`; return; }
  const st = !d.lib && stepAt(d.file, d.line);
  const head = `<div class="peekh">${back}<b>${esc(d.name)}</b><span class="st">${esc(KIND_SAYS[d.kind] ?? d.kind ?? '')}</span>${d.container ? `<span class="muted">in ${esc(d.container)}</span>` : ''}
    <span class="spacer"></span>${d.lib ? '' : `<a data-peekrefs title="Every place that uses it">used in…</a>`}${st ? `<a data-step="${st.pi}.${st.si}" data-peekclose>its step →</a>` : ''}${d.lib ? '' : `<a data-file="${esc(d.file)}" data-line="${d.line}" data-peekclose>open file →</a>`}<a data-peekclose title="Close (Esc)">✕</a></div>
    ${d.sig ? `<div class="peeksig"><code>${esc(shortSig(d.sig))}</code>${d.type ? ` <a data-peektype title="Where its type is written">its type: ${esc(d.type.name)} →</a>` : ''}</div>` : ''}
    ${d.doc ? `<div class="peekdoc">${esc(d.doc)}</div>` : ''}${d.guess ? '<div class="muted peekdoc">Found by name (no TypeScript here): it may be another thing with the same name.</div>' : ''}`;
  const refs = item.refs ? refsHtml(item.refs, d.name) : '';
  // its code, numbered like the file; the line it is on is marked. Words loading is off here: the window is for reading names
  const rows = (d.code ?? []).map((s, k) => ({ t: ' ', o: d.from + k, n: d.from + k, s }));
  const code = rows.length ? fileBar(d.file, d.line) + await codeHtml(rows, /\.(m|c)?[jt]sx?$/.test(d.file) ? 'typescript' : 'plaintext', {}, [], d.lib ? '' : d.file) + (d.cut ? '<div class="muted peekmore">… open the file for the rest</div>' : '') : '';
  if (PEEK[PEEK.length - 1] !== item || p.hidden) return;
  p.innerHTML = head + (item.refsFirst ? refs + code : code + refs);
  p.querySelectorAll('.code').forEach(c => { c.dataset.ps = 'off'; c.querySelectorAll('.ln').forEach(l => l.querySelectorAll('.no')[1]?.textContent == d.line && l.classList.add('peekat')); });
}
// a function's full type can spell out its whole return object: one line, cut short (its code is right below)
const shortSig = s => { const t = s.replace(/\s+/g, ' '); return t.length > 180 ? t.slice(0, 177) + '…' : t; };
function closePeek() { const p = $('#peek'); if (p) p.hidden = true; PEEK.length = 0; }
document.addEventListener('click', e => {
  const p = $('#peek'); if (!p || p.hidden) return;
  if (e.target.closest('[data-peekback]')) { PEEK.pop(); return showPeek(null); }
  const item = PEEK[PEEK.length - 1];
  if (e.target.closest('[data-peekrefs]')) return item.refs && item.refs !== 'loading' && !item.refs.error ? (item.refs = null, showPeek(null)) : loadRefs(item);
  if (e.target.closest('[data-peektype]')) { const t = item.d.type; return peek({ name: t.name, path: t.file, line: t.line, before: '', of: '', noSelf: true }, null); }
  if (e.target.closest('[data-peekclose]') || !p.contains(e.target)) closePeek(); // "open file" / "its step" still run their own click
});
document.addEventListener('keydown', e => { if (e.key === 'Escape' && $('#peek') && !$('#peek').hidden) { closePeek(); e.stopImmediatePropagation(); } }, true);

// ---------- events ----------
document.addEventListener('click', async e => {
  const t = e.target.closest('[data-step],[data-left],[data-quick],[data-chatdock],.ln[data-i] .no,[data-fix],[data-ignore],[data-hide],[data-copy],[data-copyall],[data-unhide],[data-fixapply],[data-fixcancel],[data-ignorerule],[data-unignore],[data-rulescheck],[data-saveprompt],[data-prmine],[data-side],[data-notes],[data-pr],[data-ask-repo],[data-ask],[data-chatnew],[data-chatclose],[data-wt],[data-file],[data-open],[data-mode],[data-fscope],[data-svcfiles],[data-rmroot],[data-delwt],#sumBtn');
  if (!t) return;
  if (t.dataset.delwt) return deleteWt(t.dataset.delwt);
  if (t.dataset.step) return selectStep(t.dataset.step);
  if (t.dataset.left) return showLeft(t.dataset.left);
  if (t.dataset.quick) return sendChat(t.dataset.quick);
  if (t.hasAttribute('data-chatdock')) { store.set('chatDock', !$('#chat').classList.contains('dock')); return placeChat(S.chatAnchor ?? { left: innerWidth - 500, top: 80, bottom: 80 }); }
  if (t.classList.contains('no')) return pickLine(t.closest('.ln'), e.shiftKey);
  if (t.dataset.fix) return fixIt(+t.dataset.fix, t);
  if (t.dataset.ignore) return ignore(fkey(FIXES[+t.dataset.ignore]));
  if (t.dataset.copy) return copyText(findingText(FIXES[+t.dataset.copy]), t);
  if (t.hasAttribute('data-copyall')) return copyText(allProblemsText(), t);
  if (t.dataset.hide) return hide(fkey(FIXES[+t.dataset.hide]));
  if (t.hasAttribute('data-unhide')) return unhide();
  if (t.dataset.fixapply) return applyFix(+t.dataset.fixapply);
  if (t.dataset.fixcancel) { fixState.delete(fkey(FIXES[+t.dataset.fixcancel])); return route(true); }
  if (t.dataset.ignorerule) return ignore(rkey(FIXES[+t.dataset.ignorerule]));
  if (t.hasAttribute('data-unignore')) { const k = t.dataset.unignore; store.set('ign:' + S.wt, k ? [...ignoredOnly()].filter(x => x !== k) : []); return route(true); }
  if (t.hasAttribute('data-rulescheck')) return runRulesCheck();
  if (t.hasAttribute('data-saveprompt')) return savePrompt();
  if (t.dataset.notes) return notesAction(t.dataset.notes, t);
  if (t.dataset.side) { S.side = t.dataset.side; store.set('side', S.side); return renderSide(); }
  if (t.dataset.prmine) { S.minePRs = t.dataset.prmine === '1'; store.set('minePRs', S.minePRs); return renderSide(); }
  if (t.dataset.pr) return openPR(t.dataset.prwt, +t.dataset.pr, t);
  if (t.dataset.wt) return switchWt(t.dataset.wt, true);
  if (t.hasAttribute('data-ask-repo')) return openChat(null);
  if (t.hasAttribute('data-ask')) return openChat(await codeContext(t.closest('.code')), t.getBoundingClientRect());
  if (t.hasAttribute('data-chatnew')) return openChat(S.chat?.context, $('#chat').classList.contains('dock') ? undefined : S.chatAnchor);
  if (t.hasAttribute('data-chatclose')) return closeChat();
  if (t.dataset.file) return goFile(t.dataset.file, t.dataset.line);
  if (t.dataset.mode) { S.fileMode = t.dataset.mode; return route(true); }
  if (t.dataset.fscope) { S.fileScope = t.dataset.fscope; return route(true); }
  if (t.dataset.svcfiles) { S.filter = t.dataset.svcfiles + '/'; S.fileScope = 'changed'; const first = S.review.files.find(f => f.path.startsWith(S.filter))?.path; return first ? goFile(first) : go('#/files/'); }
  if (t.dataset.rmroot) return saveRoots(S.roots.filter(r => r !== t.dataset.rmroot));
  if (t.id === 'sumBtn') { S.autoFired = S.sig; return summarizeNow(); }
  if (t.dataset.open) {
    const k = t.dataset.open;
    S.open.has(k) ? S.open.delete(k) : S.open.add(k);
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

async function notesAction(what, el) {
  if (what === 'copy') { await navigator.clipboard.writeText('/diffmap-notes'); return note('Copied /diffmap-notes'); }
  el.disabled = true;
  try { await api(what === 'skill' ? '/api/notes/skill' : '/api/notes/write', what === 'agent' ? { ...P(), from: 'agent' } : P(), { method: 'POST' }); }
  catch (e) { el.disabled = false; return alert(e.message); }
  // the live poll reloads the page when notes.json appears; refresh now so the card shows the new state
  await loadReview(); route(true);
}

// how you review: your own words to Claude, used on every check (saved in diffmap's config.json). Lines it flags get a ◉ tag
function promptBox() {
  return `<details class="myprompt"${S.promptOpen ? ' open' : ''}><summary>How I review${S.reviewPrompt ? ' <span class="muted">(set: Claude follows it on every check)</span>' : ' <span class="muted">(tell Claude what to look for)</span>'}</summary>
    <textarea id="reviewPrompt" rows="5" placeholder="Example: Flag any DB write outside a transaction. Point me at money, auth and delete code even if it looks fine. I don't care about naming.">${esc(S.promptDraft ?? S.reviewPrompt ?? '')}</textarea>
    <button data-saveprompt>Save and check again</button></details>`;
}
async function savePrompt() {
  const j = await api('/api/review-prompt', P(), { method: 'POST', body: JSON.stringify({ prompt: $('#reviewPrompt').value }) });
  S.reviewPrompt = j.prompt; S.promptOpen = false; S.promptDraft = undefined;
  note(j.prompt ? 'Saved. Claude checks again with your prompt.' : 'Prompt cleared.');
  await runRulesCheck();
}
// a re-render (live updates) must not close the box or drop what you typed
document.addEventListener('toggle', e => { if (e.target.classList?.contains('myprompt')) S.promptOpen = e.target.open; if (e.target.classList?.contains('clean')) S.cleanOpen = e.target.open; if (e.target.classList?.contains('affd')) S.affOpen = e.target.open; }, true);
document.addEventListener('input', e => { if (e.target.id === 'reviewPrompt') S.promptDraft = e.target.value; });

// ---------- Ctrl+P: go to any function, file or DB table in the repo (read-only, like an IDE). Ctrl+click works in what it opens ----------
let gotoHits = [], gotoSel = 0, gotoT, gotoQ = '';
function openGoto() {
  if (!S.review) return;
  let box = $('#goto');
  if (!box) {
    box = Object.assign(document.createElement('div'), { id: 'goto' });
    box.innerHTML = '<div class="gotobox"><input id="gotoin" placeholder="Go to a function, file or DB table (whole repo)…" autocomplete="off"><div id="gotolist"></div><div class="muted gotohint">↑↓ to pick · Enter to open · Esc to close · a table name lists every function that touches it</div></div>';
    document.body.append(box);
    box.addEventListener('mousedown', e => { if (e.target === box) closeGoto(); });
    $('#gotoin').addEventListener('input', e => { clearTimeout(gotoT); gotoT = setTimeout(() => gotoSearch(e.target.value), 120); });
  }
  box.classList.add('on'); $('#gotoin').select(); $('#gotoin').focus();
}
const closeGoto = () => $('#goto')?.classList.remove('on');
async function gotoSearch(q) {
  const j = await api('/api/goto', { ...P(), q }, { quiet: true }).catch(() => ({ hits: [] }));
  if ($('#gotoin').value !== q) return; // typed on: an older answer
  gotoHits = j.hits; gotoQ = q; gotoSel = 0; gotoDraw();
}
const GOTOMK = { db: '⛁', fn: 'ƒ', type: 'T', other: '•', file: '▤' };
function gotoDraw() {
  $('#gotolist').innerHTML = gotoHits.map((h, i) => `<div class="gotoh ${i === gotoSel ? 'on' : ''}" data-goto="${i}"><span class="gk ${h.type}">${GOTOMK[h.type]}</span>
    <b>${esc(h.name)}</b>${h.fn ? ` <span class="muted">in ${esc(h.fn)}</span>` : ''}<span class="spacer"></span>${h.changed ? '<span class="chg">in this change</span>' : ''}<span class="muted gp">${esc(h.file)}${h.line ? ':' + h.line : ''}</span></div>`).join('')
    || ($('#gotoin').value.trim() ? '<div class="muted gotoh">Nothing found.</div>' : '');
  $('#gotolist .on')?.scrollIntoView({ block: 'nearest' });
}
function gotoOpen(i) { const h = gotoHits[i]; if (!h) return; closeGoto(); goFile(h.file, h.line || undefined); }
document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'p') { e.preventDefault(); return openGoto(); }
  if (!$('#goto.on')) return;
  if (e.key === 'Escape') closeGoto();
  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); gotoSel = Math.max(0, Math.min(gotoHits.length - 1, gotoSel + (e.key === 'ArrowDown' ? 1 : -1))); gotoDraw(); }
  else if (e.key === 'Enter') { e.preventDefault(); clearTimeout(gotoT); (gotoQ === $('#gotoin').value ? Promise.resolve() : gotoSearch($('#gotoin').value)).then(() => gotoOpen(gotoSel)); }
});
document.addEventListener('click', e => { const g = e.target.closest('[data-goto]'); if (g) gotoOpen(+g.dataset.goto); });
document.addEventListener('click', e => { if (e.target.closest('[data-goto-open]')) openGoto(); });

// ---------- System map: the whole repo around the change (or around a box you clicked): callers 2 up, callees 2 down, the routes that reach them and the data they touch.
// Plain words (what it does, for anyone) or technical (Class.method, file:line, table and route names). Click a box to centre on it ----------
const human = n => n.replace(/^Mock|DB$|Repository$|Service$|Resolver$|Controller$/g, '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase().replace(/^./, c => c.toUpperCase());
const clip = (t, n = 8) => { const w = String(t ?? '').split(/\s+/); return w.slice(0, n).join(' ') + (w.length > n ? '…' : ''); };
// what part of the system a box is: from what it does (serves a route, runs on an event, touches data), else from its file's name
// (from the file's own name, not its folders: services/audit/src/end.ts is not "logic")
const ROLE = n => { const base = n.file.split('/').pop();
  return n.facts.some(f => f.kind === 'route') ? 'API endpoint' : n.facts.some(f => f.kind === 'trigger') ? 'runs on an event or job'
    : /resolver|controller|routes?\b|handler/i.test(base) ? 'API' : /repositor|\.(model|entity|dao)\./i.test(base) || /(^|\/)(db|dao|models?)\//i.test(n.file) ? 'data access'
    : /service/i.test(base) ? 'logic' : /(^|\/)(utils?|lib|helpers?|shared|common)\//i.test(n.file) || /^(utils?|helpers?)\./i.test(base) ? 'helper' : ''; };
// what a function gets and gives, read from its signature: "gets items, total → gives id"
// ("=>" closes nothing)
const splitTop = s => { const out = []; let d = 0, cur = '', prev = ''; for (const c of s) { if ('([{<'.includes(c)) d++; else if (')]}>'.includes(c) && !(c === '>' && prev === '=')) d--; prev = c; if ((c === ',' || c === ';') && !d) { out.push(cur); cur = ''; } else cur += c; } out.push(cur); return out.map(x => x.trim()).filter(Boolean); };
const fieldsOf = t => { t = t.trim(); return /^\{[\s\S]*\}$/.test(t) ? splitTop(t.slice(1, -1)).map(x => x.split(/[?:=]/)[0].trim()).filter(Boolean) : null; };
function io(sig) {
  if (!sig) return null;
  const s = sig.replace(/@\w+\((?:[^()]|\([^()]*\))*\)\s*/g, '').replace(/\b(private|public|protected|readonly|override)\s+/g, '').replace(/\s+/g, ' '), i = s.indexOf('(');
  if (i < 0) return null;
  let d = 0, j = i; for (; j < s.length; j++) { if (s[j] === '(') d++; else if (s[j] === ')' && !--d) break; }
  const gets = splitTop(s.slice(i + 1, j)).map(p => { const c = p.search(/[?]?:(?![^{]*\})/), name = (c < 0 ? p : p.slice(0, c)).replace(/=.*$/, '').replace(/^\.\.\./, '').trim(), fd = fieldsOf(name) ?? fieldsOf(c < 0 ? '' : p.slice(c).replace(/^\??:/, ''));
    return /^\{/.test(name) || (fd && (name.length <= 2 || /^(body|input|dto|data|args|params|payload|options|opts)$/i.test(name))) ? fd?.join(', ') : fd ? `${name} (${fd.join(', ')})` : name; }).filter(Boolean);
  let ret = /^\s*:\s*(.+)$/.exec(s.slice(j + 1))?.[1]?.trim() ?? '';
  ret = ret.replace(/\s*=>?\s*$/, '').replace(/^Promise<([\s\S]*)>$/, '$1').trim(); // an arrow function's sig ends in "=>"
  const gives = /^(void|undefined|never|unknown|any)?$/.test(ret) ? '' : fieldsOf(ret)?.join(', ') ?? clip(ret, 3);
  return { gets: gets.slice(0, 4), gives };
}
// what is open on the whole-system map, per branch folder (remembered)
function sysOpen(set) {
  const all = store.get('sysOpen', {});
  if (set) { all[S.wt] = [...set]; store.set('sysOpen', all); }
  return new Set(all[S.wt] ?? []);
}
document.addEventListener('click', e => {
  const v = e.target.closest('[data-sysview]'); if (v) { S.sysView = v.dataset.sysview; store.set('sysView', S.sysView); return drawSystem(); }
  const c = e.target.closest('[data-sysclose]'); if (!c) return;
  const k = c.dataset.sysclose, open = sysOpen();
  // fold a part: and everything opened inside it
  sysOpen(k === '*' ? new Set() : new Set([...open].filter(p => p !== k && !p.startsWith(k + '/'))));
  drawSystem();
});
async function drawSystem() {
  let el = $('#sys'), tool = $('#systool');
  if (!el) return;
  // only the newest draw lands: fast clicks (mode, box, branch) start several, and an older one must never paint over a newer one
  const mine = S.sysSeq = (S.sysSeq ?? 0) + 1;
  if (!el.querySelector('svg')) el.innerHTML = '<div class="muted sysload">Drawing the map…</div>';
  // Whole system: services first, each click opens a part a level deeper. Around the change: the functions 2 calls up and down from it
  const whole = S.sysView !== 'around', open = sysOpen();
  const tech = S.sysMode === 'tech', focus = !whole && S.sysFocus && S.sysFocusWt === S.wt ? S.sysFocus : '';
  const g = await (whole ? api('/api/system', { ...P(), open: JSON.stringify([...open]) }, { quiet: true }) : api('/api/graph', { ...P(), focus, up: 2, down: 2 }, { quiet: true })).catch(e => ({ error: e.message }));
  if (mine !== S.sysSeq || !$('#sys')) return;
  el = $('#sys'); tool = $('#systool'); // the page may have been redrawn meanwhile
  const fu = focus && g.nodes?.find(n => n.id === focus);
  const viewSeg = `<span class="seg"><button class="ghost${whole ? ' on' : ''}" data-sysview="whole" title="Every service; click a part to open it">Whole system</button><button class="ghost${whole ? '' : ' on'}" data-sysview="around" title="The functions 2 calls up and down from the change">Around the change</button></span>`;
  tool.innerHTML = viewSeg + `<span class="seg"><button class="ghost${tech ? '' : ' on'}" data-sysmode="plain">Plain words</button><button class="ghost${tech ? ' on' : ''}" data-sysmode="tech">Technical</button></span><button class="ghost" data-syswide title="Use the whole width (hides the code)">${S.fold === 'code' ? '⤡ Narrow' : '⤢ Wider'}</button><button class="ghost${S.sysFit ? ' on' : ''}" data-sysfit title="Shrink the whole map to fit this pane (off: real size, scroll to move)">⛶ Fit</button>
    <span class="muted">${whole ? `The whole system${g.total ? ` (${g.total} functions)` : ''}: click a part to open it, a function to read it${g.cut ? ` · <b>${g.cut} quieter arrow${g.cut > 1 ? 's' : ''} not drawn</b> (too many to draw): open a part to see its own` : ''}` : fu ? `Around <b>${esc(tech ? fu.name : human(fu.name.split('.').pop()))}</b> · 2 up, 2 down · <a data-file="${esc(fu.file)}"${fu.state === 'removed' ? '' : ` data-line="${fu.line}"`}>open its file →</a> · <a data-sysfocus="">← back to the change</a>` : `2 up (who calls it), 2 down (what it calls) · click a box to centre on it${g.left ? ` · <b>${g.left} more changed function${g.left > 1 ? 's' : ''} not drawn</b>: click one in Every step to centre on it` : ''}`}</span>`;
  if (whole && g.opened?.length) tool.insertAdjacentHTML('beforeend', `<div class="sysgrps"><span class="muted">Open:</span>${g.opened.map(k => `<a class="sysgrp on" data-sysclose="${esc(k)}" title="Fold it back">${esc(tech ? k : k.split('/').pop())} ✕</a>`).join('')}<a data-sysclose="*">fold all</a></div>`);
  if (g.error || !(g.nodes?.length || g.parts?.length)) { el.innerHTML = `<div class="muted">${esc(g.error ?? 'No functions to draw.')}</div>`; return; }
  // before / after / diff: the same map at the base commit, now, or both with what was added (green), removed (red, dashed) and changed (blue)
  const moved = !whole && (g.nodes.some(n => n.state !== 'same') || g.edges.some(e => e[2] !== 'same'));
  const when = whole ? 'diff' : moved ? S.sysWhen ?? 'diff' : 'after';
  tool.insertAdjacentHTML('afterbegin', moved ? `<span class="seg">${[['before', 'Before'], ['after', 'After'], ['diff', 'Diff']].map(([k, t]) => `<button class="ghost${when === k ? ' on' : ''}" data-syswhen="${k}">${t}</button>`).join('')}</span>` : '');
  if (whole || (moved && when === 'diff')) tool.insertAdjacentHTML('beforeend', '<span class="dleg"><span class="lg new">added</span><span class="lg rem">removed</span><span class="lg chg">changed</span><span class="lg same">same</span></span>');
  const show = st => when === 'diff' || (when === 'before' ? st !== 'added' : st !== 'removed');
  const lines = ['flowchart TD'], clicks = {}, ids = new Map(), extra = new Map(), links = [], seen = new Set();
  const link = (l, st) => { if (seen.has(l)) return; seen.add(l); lines.push(l); links.push(when === 'diff' ? st : 'same'); };
  const nid = id => ids.get(id) ?? (ids.set(id, 's' + ids.size), ids.get(id));
  // its one-line story; a summary that only repeats the name says nothing
  // (the agent's note, Claude's line or the doc comment, never the code-derived summary "x — writes Y". Before: the old doc comment, the new text would describe new code)
  const say1 = n => { const u = S.review.units[n.id], t = (when === 'before' ? n.docBefore : (u?.note || u?.ai || n.doc))?.trim(), bare = x => x.toLowerCase().replace(/[^a-z]/g, '');
    return t && bare(t) !== bare(n.name.split('.').pop()) ? clip(t.split(/(?<=\.)\s/)[0], 9) : ''; };
  const fkey = f => f.kind + '|' + f.target + '|' + (f.op ?? '');
  // a monorepo: every box sits inside the service (the folder with its own package.json, go.mod…) it lives in
  // Before and After draw only what was connected then (or is now): start from what changed and follow that side's calls
  let shownN = g.nodes.filter(n => show(n.state));
  if (when !== 'diff') {
    const ok = new Set(shownN.filter(n => g.seeds.includes(n.id) || n.id === focus).map(n => n.id)), live = new Set(shownN.map(n => n.id));
    for (let grew = true; grew;) { grew = false; for (const [a, b, st] of g.edges) if (show(st) && live.has(a) && live.has(b) && ok.has(a) !== ok.has(b)) { ok.add(a); ok.add(b); grew = true; } }
    shownN = shownN.filter(n => ok.has(n.id));
  }
  if (!shownN.length && !g.parts?.length) { el.innerHTML = `<div class="muted">${focus ? `<b>${esc(fu?.name ?? 'This function')}</b> does not exist ${when === 'before' ? 'before' : 'after'} the change. Switch to Diff, or <a data-sysfocus="">go back to the change</a>.` : 'Nothing to draw in this view.'}</div>`; return; }
  // a service you opened is a frame around what is inside it; a closed one is a box of its own
  const svcList = [...new Set([...shownN.map(n => n.service), ...(g.parts ?? []).filter(p => p.level !== 'service').map(p => p.service)].filter(Boolean))], grouped = svcList.length > 0;
  const svcId = s => 'SVC' + svcList.indexOf(s), svcName = s => s.split('/').pop();
  const inSvc = new Map(svcList.map(s => [s, []]));
  const put = (svc, l) => (grouped && svc ? inSvc.get(svc) : lines).push(l);
  // calls into another service: an outgoing HTTP call whose path matches a route one of the services serves
  const pathOf = t => t.replace(/^\w+\s+/, '').replace(/\$\{[^}]*\}/g, '').replace(/^https?:\/\/[^/]+/, '').replace(/[?#].*$/, '') || '/';
  const routes = shownN.flatMap(n => [...n.facts, ...n.factsBefore].filter(f => f.kind === 'route' && !/^GraphQL/.test(f.target)).map(f => {
    const [verb, p = '/'] = f.target.split(/\s+/);
    return { svc: n.service, verb, target: f.target, re: new RegExp('(^|/)' + p.replace(/^\/+/, '').replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/:\w+/g, '[^/]+') + '/?$') };
  }));
  const calleeOf = (n, f) => { const verb = f.target.split(/\s+/)[0], p = pathOf(f.target);
    return routes.find(r => r.svc !== n.service && (r.verb === verb || r.verb === 'ALL') && r.re.test(p))
      ?? byName(n, f); };
  // else by name, only for an address that is not a public host: ${BILLING_URL}/x or http://billing:3000/x, never https://api.example.com
  const byName = (n, f) => { const host = /^(?:https?:\/\/)?([^/:\s$`{]+)/.exec(f.target.replace(/^\w+\s+/, ''))?.[1];
    if (host?.includes('.')) return null;
    const s = (S.review.services ?? svcList).find(s => s !== n.service && new RegExp(`(^|[^a-z])${svcName(s).replace(/[^\w-]/g, '')}([^a-z]|$)`, 'i').test(f.target));
    return s ? { svc: s } : null; };
  // two boxes with the same name (a controller's place and a service's place): add whose it is
  const short = n => human(n.name.split('.').pop()), dup = new Set(shownN.map(short).filter((t, i, a) => a.indexOf(t) !== i));
  const title1 = n => dup.has(short(n)) && n.name.includes('.') ? `${short(n)} (${n.name.split('.').slice(-2)[0].replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()})` : short(n);
  // still the same (two classes of one name in two files): add the file
  const dup2 = new Set(shownN.map(title1).filter((t, i, a) => a.indexOf(t) !== i));
  const title = n => dup2.has(title1(n)) ? `${title1(n)} · ${n.file.split('/').pop()}` : title1(n);
  for (const n of shownN) {
    const k = nid(n.id);
    const cls = n.id === (whole ? S.sysPick : focus) ? 'focus' : when === 'diff' ? { added: 'new', removed: 'rem', changed: 'chg', same: 'same' }[n.state] : when === 'before' ? 'same' : n.change === 'added' ? 'new' : n.change ? 'chg' : 'same';
    const sig = when === 'before' ? n.sigBefore : n.sig, x = io(sig), role = ROLE(n);
    const label = tech ? `${ML(n.name)}<br/><span class='dcode'>${ML(n.file)}:${n.line}</span>${sig ? `<br/><span class='dcode'>${ML(clip(sig.replace(/@\w+\((?:[^()]|\([^()]*\))*\)\s*/g, ''), 12))}</span>` : ''}`
      : `${ML(title(n))}${role ? `<br/><span class='dcode'>${role}</span>` : ''}${say1(n) ? `<br/><span class='dsay'>${ML(say1(n))}</span>` : ''}${x && (x.gets.length || x.gives) ? `<br/><span class='dcode'>${ML([x.gets.length ? 'gets ' + x.gets.join(', ') : '', x.gives ? 'gives ' + x.gives : ''].filter(Boolean).join(' → '))}</span>` : ''}`;
    put(n.service, `${k}["${label}"]:::${cls}`); clicks[k] = n.id;
    // what it touches, then or now: in diff mode a read or route only one side has is added or removed
    const now = new Set(n.facts.map(fkey)), then = new Set(n.factsBefore.map(fkey));
    const fs = uniqFacts(when === 'before' ? n.factsBefore : when === 'after' ? n.facts : [...n.facts, ...n.factsBefore]);
    for (const f of fs) {
      const st = now.has(fkey(f)) && then.has(fkey(f)) ? 'same' : now.has(fkey(f)) ? 'added' : 'removed';
      if (f.kind === 'route' || f.kind === 'trigger') {
        const gql = /^GraphQL/i.test(f.target), client = 'C' + (f.kind === 'trigger' ? 'evt' : gql ? 'gql' : 'http');
        if (!extra.has(client)) { extra.set(client, 1); lines.push(`${client}(["${f.kind === 'trigger' ? (tech ? 'Event / job' : 'Something happens') : tech ? (gql ? 'GraphQL client' : 'HTTP client') : 'App, website or another service'}"]):::start`); }
        const rk = 'R' + nid('r:' + f.target), [w1, w2, ...rest] = f.target.split(/\s+/);
        const said = tech ? f.target : gql ? `asks: ${human(rest.join(' ') || w2)} (${w2})` : f.kind === 'trigger' ? `when: ${f.target}` : `asks: ${f.target}`;
        if (!extra.has(rk)) { extra.set(rk, 1); put(n.service, `${rk}>"${ML(said)}"]:::screen`); link(`${client} --> ${rk}`, st); }
        link(`${rk} --> ${k}`, st);
      } else if (f.kind === 'http' && calleeOf(n, f)) {
        const c = calleeOf(n, f);
        // a service of this repo with nothing drawn: one box for it, outside the frames
        let to = c.target ? 'R' + nid('r:' + c.target) : svcId(c.svc);
        if (!c.target && !svcList.includes(c.svc)) { to = 'S' + nid('svc:' + c.svc); if (!extra.has(to)) extra.set(to, { def: `${to}[["${ML(svcName(c.svc))} service"]]:::outside`, users: new Set() }); }
        link(`${k} -- "${ML(tech ? f.target : 'calls ' + svcName(c.svc))}" --> ${to}`, st);
      } else if (f.kind === 'db' || f.kind === 'http' || f.kind === 'publish') {
        const dk = 'D' + nid(f.kind + ':' + f.target);
        const said = tech ? f.target : f.kind === 'db' ? human(f.target) + ' data' : f.kind === 'http' ? 'outside: ' + pathOf(f.target).replace(/^\/$/, f.target) : human(f.target);
        if (!extra.has(dk)) { const t = ML(said); extra.set(dk, { def: f.kind === 'db' ? `${dk}[("${t}")]:::data` : f.kind === 'http' ? `${dk}>"${t}"]:::outside` : `${dk}[/"${t}"/]:::outside`, users: new Set() }); }
        extra.get(dk).users.add(n.service);
        link(`${k} -- ${f.kind === 'db' ? (f.op === 'write' ? 'writes' : 'reads') : f.kind === 'http' ? 'calls' : 'sends'} --> ${dk}`, st);
      }
    }
  }
  // a table or outside call only one service uses sits inside that service; a shared one sits between them
  for (const v of extra.values()) if (v?.def) v.users.size === 1 ? put([...v.users][0], v.def) : lines.push(v.def);
  const shown = new Set(shownN.map(n => n.id));
  if (whole) {
    // a part not opened yet: one box in its service colour, how much of it the change touches; click it to open it
    for (const p of g.parts) {
      const k = nid('part:' + p.key), h = svcHue(p.service || p.key), ch = p.changed;
      const what = p.level === 'service' ? (tech ? 'service' : 'service') : p.level === 'file' ? (tech ? 'file' : 'file') : `${p.files} file${p.files === 1 ? '' : 's'}`;
      const said = `${ch ? `${ch} changed${p.added ? ` (${p.added} new)` : ''}` : 'not changed'} · ${p.fns} function${p.fns === 1 ? '' : 's'} · ${what}`;
      put(p.level === 'service' ? '' : p.service, `${k}[["<b>${ML(tech ? p.key : human(p.name.replace(/\.[mc]?[jt]sx?$/, '')).toUpperCase())}</b><br/><span class='dsay'>${ML(said)}</span><br/><span class='dcode'>▸ open</span>"]]`);
      lines.push(`style ${k} fill:${h}${ch ? '1f' : '0d'},stroke:${h}${ch ? 'dd' : '66'},stroke-width:${ch ? 2 : 1}px${ch ? '' : ',stroke-dasharray:5 4'},color:${h}`);
      clicks[k] = 'part:' + p.key;
    }
    // calls between them: how many, when more than one
    for (const [a, b, st, n] of g.edges) link(n > 1 && (a.startsWith('part:') || b.startsWith('part:')) ? `${nid(a)} -- "${n} calls" --> ${nid(b)}` : `${nid(a)} --> ${nid(b)}`, st);
  } else for (const [a, b, st] of g.edges) if (shown.has(a) && shown.has(b) && show(st)) link(`${nid(a)} --> ${nid(b)}`, st);
  // the service boxes go first (links only count after them, so linkStyle numbers stay right); a service the change touches is outlined
  // each service a tinted frame in its own colour; its label says how much of it the change touches. Untouched services the change only uses: dashed
  if (grouped) lines.splice(1, 0, ...svcList.flatMap(s => { const n = when === 'before' ? 0 : shownN.filter(x => x.service === s && x.state !== 'same').length, h = svcHue(s);
    const pn = (g.parts ?? []).filter(p => p.service === s).reduce((t, p) => t + p.changed, 0);
    return [`subgraph ${svcId(s)}["${ML((tech ? s : svcName(s)).toUpperCase())}  ·  ${n + pn ? `${n + pn} changed` : 'used'}"]`, 'direction TB', ...inSvc.get(s), 'end',
      `style ${svcId(s)} fill:${h}12,stroke:${h}${n ? 'cc' : '66'},stroke-width:${n ? 1.5 : 1}px${n ? '' : ',stroke-dasharray:5 4'},color:${h}`]; }));

  links.forEach((st, k) => { if (st === 'removed') lines.push(`linkStyle ${k} stroke:#f85149,stroke-width:2px,stroke-dasharray:6 4`); if (st === 'added') lines.push(`linkStyle ${k} stroke:#3fb950,stroke-width:2.5px`); });
  const src = lines.join('\n') + DEFS + '\nclassDef focus fill:#3a2a10,stroke:#f0b429,stroke-width:3px,color:#fff4dc';
  let svg;
  try { ({ svg } = await mermaid.render('sy' + (++mmId), src)); } catch (e) { svg = `<pre class="err">${esc(e.message)}</pre>`; }
  if (mine !== S.sysSeq || !$('#sys')) return;
  el = $('#sys'); tool = $('#systool'); // the page may have been redrawn meanwhile
  el.innerHTML = svg;
  // never shrink the text below ~70%: a big map scrolls instead
  const sv = el.querySelector('svg'), vb = sv?.viewBox?.baseVal;
  // Fit: the whole map in the pane, however small the text gets
  if (sv && S.sysFit) Object.assign(sv.style, { width: '100%', height: '100%', maxWidth: '100%', minWidth: '0' });
  else if (vb?.width) sv.style.minWidth = Math.round(Math.min(vb.width, Math.max(el.clientWidth, vb.width * 0.72))) + 'px';
  el.classList.toggle('fit', !!S.sysFit);
  zoomable(el);
  el.querySelectorAll('g.node').forEach(n => {
    const m = /flowchart-(s\d+)-\d+$/.exec(n.id), id = m && clicks[m[1]];
    if (!id) return;
    n.classList.add('dlink'); 
    if (id.startsWith('part:')) return n.addEventListener('click', () => { open.add(id.slice(5)); sysOpen(open); drawSystem(); });
    n.addEventListener('click', () => { if (whole) S.sysPick = id; else { S.sysFocus = id; S.sysFocusWt = S.wt; } drawSystem(); showSysCode(g.nodes.find(x => x.id === id)); });
  });
}
// a box on the System map: its code on the right, changed or not (a step of the change opens as that step)
async function showSysCode(n) {
  const x = n && flatSteps().find(s => s.id === n.id); if (x) return selectStep(`${x.pi}.${x.si}`);
  const v = $('#stepv'); if (!n || !v) return;
  const mine = S.sysCodeSeq = (S.sysCodeSeq ?? 0) + 1;
  const head = `<div class="sysc"><b>${esc(n.name)}</b> <span class="st st-${n.state === 'same' ? 'unchanged' : n.state}">${n.state === 'same' ? 'unchanged' : n.state}</span> <a data-file="${esc(n.file)}" data-line="${n.line}">${esc(n.file)}:${n.line}</a>${n.doc ? `<p class="muted">${esc(n.doc)}</p>` : ''}</div>`;
  if (n.state === 'removed') { v.innerHTML = head + '<div class="empty">Removed by this change: Full diff on its file shows the old code.</div>'; return; }
  v.innerHTML = head + '<div class="empty">Loading…</div>';
  const fd = await fileData(n.file).catch(e => ({ error: e.message }));
  if (mine !== S.sysCodeSeq || !$('#stepv')) return;
  if (fd.error) { v.innerHTML = head + `<div class="empty">${esc(fd.error)}</div>`; return; }
  const b = fd.blocks?.find(b => b.unit === n.id);
  const rows = b ? fd.rows.slice(b.from, b.to + 1) : fd.rows.filter(r => r.t !== '-' && r.n >= n.line && r.n < n.line + 40);
  v.innerHTML = head + fileBar(n.file, n.line) + await codeHtml(rows, fd.lang, fd.effects, fd.shorts, fd.path);
}
// ---------- Settings → Static check rules: tools on/off and rules never reported, for every repo (saved in config.json) ----------
const TOOL_SAYS = { eslint: 'ESLint (the project\'s own, local worktrees)', biome: 'Biome lint', semgrep: 'Semgrep security rules', jscpd: 'jscpd copy-paste', tsc: 'tsc type errors (local worktrees)', knip: 'Knip unused files and exports (local worktrees)' };
async function openChecksCfg() {
  const c = await api('/api/checks-config').catch(e => alert(e.message));
  if (!c) return;
  $('#top details.settings')?.removeAttribute('open');
  let d = $('#checkscfg'); if (!d) { d = document.createElement('dialog'); d.id = 'checkscfg'; document.body.append(d); }
  d.innerHTML = `<form method="dialog"><h3>Static check rules</h3><p class="muted">For every repo. Saving checks the open change again.</p>
    <fieldset><legend>Tools that run</legend>${c.tools.map(t => `<label><input type="checkbox" name="tool" value="${t}" ${c.off.includes(t) ? '' : 'checked'}> ${esc(TOOL_SAYS[t] ?? t)}</label>`).join('')}</fieldset>
    <label class="skipl">Rules you never want to see, one a line<textarea name="skip" rows="7" placeholder="noExplicitAny&#10;lint/complexity/noForEach&#10;jscpd">${esc(c.skip.join('\n'))}</textarea></label>
    <p class="muted">The rule name is the grey tag on a finding in To do. "noExplicitAny" also matches "lint/suspicious/noExplicitAny". To hide a rule on one branch only, use Ignore all in To do.</p>
    <div class="dlgbtns"><button value="cancel" class="ghost">Cancel</button><button value="save" data-savechecks>Save and check again</button></div></form>`;
  d.showModal();
}
async function saveChecksCfg() {
  const f = $('#checkscfg form');
  const off = [...f.querySelectorAll('input[name=tool]')].filter(i => !i.checked).map(i => i.value);
  const skip = f.skip.value.split('\n').map(s => s.trim()).filter(Boolean);
  try { await api('/api/checks-config', {}, { method: 'POST', body: JSON.stringify({ off, skip }) }); } catch (e) { return alert('Could not save: ' + e.message); }
  $('#checkscfg').close(); S.files.clear(); await loadReview(); route(true);
}
document.addEventListener('click', e => {
  if (e.target.closest('[data-checkscfg]')) return openChecksCfg();
  if (e.target.closest('[data-savechecks]')) { e.preventDefault(); return saveChecksCfg(); }
});
// the file the code below comes from, on top of it: folder, then the file name in bold. Click: the whole file
function fileBar(file, line) {
  const i = file.lastIndexOf('/');
  return `<a class="filebar" data-file="${esc(file)}" data-line="${line}" title="Open the whole file"><span class="fdir"><bdi dir="ltr">${esc(file.slice(0, i + 1))}</bdi></span><b>${esc(file.slice(i + 1))}</b><span class="muted">:${line}</span></a>`;
}
document.addEventListener('click', e => {
  const sw = e.target.closest('[data-syswhen]'); if (sw) { S.sysWhen = sw.dataset.syswhen; return drawSystem(); }
  if (e.target.closest('[data-syswide]')) return setFold(S.fold === 'code' ? '' : 'code');
  if (e.target.closest('[data-sysfit]')) { S.sysFit = !S.sysFit; store.set('sysFit', S.sysFit); return drawSystem(); }
  const fb = e.target.closest('[data-fold]');
  // ◀ hides the left side, ▶ hides the code; the same arrow on the folded side brings it back
  if (fb) { const k = fb.dataset.fold, back = k === 'left' ? 'code' : 'left'; return setFold(S.fold === back ? '' : S.fold === k ? '' : k); }
  const m = e.target.closest('[data-sysmode]'); if (m) { S.sysMode = m.dataset.sysmode; store.set('sysMode', S.sysMode); return drawSystem(); }
  const f = e.target.closest('[data-sysfocus]'); if (f) { S.sysFocus = ''; return drawSystem(); }
});
S.sysMode = store.get('sysMode', 'plain');
S.sysView = store.get('sysView', 'whole');
// open PRs change while you work: re-read them every 5 minutes, keeping the list on screen meanwhile
setInterval(() => {
  if (document.hidden) return;
  for (const repo of Object.keys(S.prs)) {
    const w = S.wts.find(x => x.repo === repo);
    if (w) api('/api/prs', { wt: w.path }, { quiet: true }).then(r => { S.prs[repo] = r; renderSide(); }).catch(() => {});
  }
}, 5 * 60_000);

// the map is sized to its pane when drawn: redraw it when the window changes size
// ---------- the Flow page split: fold either side, drag the bar between them ----------
S.fold = store.get('fold', ''); S.lw = store.get('lw', 0); S.sysFit = store.get('sysFit', false);
// the pictures are drawn for their pane's size: redraw them once it changed
function redrawPanes() { if ($('.fp.show-sys #sys svg')) drawSystem(); if ($('.fp.show-map #dgm svg')) drawDiagram($('#dgm'), S.review).then(markDiagram); }
function setFold(f) {
  S.fold = f; store.set('fold', f);
  const fp = $('.fp'); if (!fp) return;
  fp.classList.remove('fold-left', 'fold-code'); if (f) fp.classList.add('fold-' + f);
  $('[data-fold="left"]')?.setAttribute('title', f === 'code' ? 'Show the code' : 'Hide this side: the code gets the whole width');
  $('[data-fold="code"]')?.setAttribute('title', f === 'left' ? 'Show the left side' : 'Hide the code: the picture gets the whole width');
  redrawPanes();
}
document.addEventListener('mousedown', e => {
  const bar = e.target.closest('[data-split]');
  if (!bar || e.target.closest('button') || e.button !== 0) return;
  const fp = bar.closest('.fp'); if (!fp || S.fold) return;
  e.preventDefault(); document.body.classList.add('dragging');
  const move = ev => { const r = fp.getBoundingClientRect(); S.lw = Math.round(Math.max(240, Math.min(r.width - 300, ev.clientX - r.left))); fp.style.setProperty('--lw', S.lw + 'px'); };
  const up = () => { removeEventListener('mousemove', move); removeEventListener('mouseup', up); document.body.classList.remove('dragging'); store.set('lw', S.lw); redrawPanes(); };
  addEventListener('mousemove', move); addEventListener('mouseup', up);
});
document.addEventListener('dblclick', e => { if (!e.target.closest('[data-split]') || e.target.closest('button')) return; S.lw = 0; store.set('lw', 0); $('.fp')?.style.removeProperty('--lw'); redrawPanes(); });
addEventListener('resize', () => { clearTimeout(S.sysRz); S.sysRz = setTimeout(() => { if ($('.fp.show-sys #sys svg')) drawSystem(); }, 250); });
