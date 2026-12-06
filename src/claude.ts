// Plain-English summaries via headless Claude Code (`claude -p`), using the user's existing Claude Code login.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';

const CACHE_FILE = fileURLToPath(new URL('../.cache/summaries-ste.json', import.meta.url));
export interface Diagram { kind: string; summary: string; before: string; nodes: { id: string; label: string; type: string; code: string; unit: string; state: string }[]; edges: { from: string; to: string; label: string; state: string }[] }
interface Cache { diagrams?: Record<string, Diagram>; units: Record<string, string>; flows: Record<string, string>; risks: Record<string, string>; headlines: Record<string, string>; lines?: Record<string, string>; rules?: Record<string, RuleHit[]> }
export interface RuleHit { path: string; line: number; rule: string; message: string; severity?: 'high' | 'medium' | 'low'; old?: boolean }
const SEV = ['high', 'medium', 'low'];
export const CHECK_V = '8'; // the check prompt's version: part of the cache key
/** one finding per line (the worst one), most severe first */
export function mergeHits(hits: RuleHit[]): RuleHit[] {
  const at = new Map<string, RuleHit>();
  for (const h of hits) {
    const k = h.path + ':' + h.line, o = at.get(k);
    if (!o) { at.set(k, { ...h }); continue; }
    const worse = SEV.indexOf(h.severity ?? 'medium') < SEV.indexOf(o.severity ?? 'medium') ? h : o;
    // ponytail: the worst finding's wording only (two reads name one rule in two ways); "already there" only when every read says so
    const { old: _, ...rest } = worse;
    at.set(k, { ...rest, ...(h.old && o.old ? { old: true } : {}) });
  }
  return [...at.values()].sort((a, b) => SEV.indexOf(a.severity ?? 'medium') - SEV.indexOf(b.severity ?? 'medium'));
}
export const cache: Cache = (() => {
  try { return JSON.parse(readFileSync(CACHE_FILE, 'utf8')); } catch { return { units: {}, flows: {}, risks: {}, headlines: {} }; }
})();
// the cache file is written at most every 2 s, in the background: it was written whole, and blocking, after every answer
// (each Words chunk), and grew without end. Past its limit a part keeps its newest entries
const LIMITS: Partial<Record<keyof Cache, number>> = { lines: 60_000, units: 20_000, flows: 5_000, risks: 5_000, headlines: 2_000, diagrams: 500, rules: 2_000 };
let saveT: NodeJS.Timeout | undefined, writing = false, again = false;
const save = () => { saveT ??= setTimeout(flush, 2_000); };
async function flush() {
  saveT = undefined;
  if (writing) { again = true; return; }
  writing = true;
  for (const [k, max] of Object.entries(LIMITS) as [keyof Cache, number][]) {
    const part = cache[k] as Record<string, unknown> | undefined, keys = part ? Object.keys(part) : [];
    for (let i = 0; part && i < keys.length - max; i++) delete part[keys[i]];
  }
  try { await mkdir(dirname(CACHE_FILE), { recursive: true }); await writeFile(CACHE_FILE + '.tmp', JSON.stringify(cache)); await rename(CACHE_FILE + '.tmp', CACHE_FILE); }
  catch (e) { console.warn('could not save the Claude cache:', (e as Error).message); }
  writing = false;
  if (again) { again = false; save(); }
}
// written before diffmap stops, so the last answers are not lost
const flushNow = () => { if (saveT) { clearTimeout(saveT); saveT = undefined; try { writeFileSync(CACHE_FILE, JSON.stringify(cache)); } catch { /* best effort */ } } };
process.on('exit', flushNow);
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => { flushNow(); process.exit(0); });

export const enabled = process.env.DIFFMAP_CLAUDE !== '0';
const MODEL = process.env.DIFFMAP_MODEL ?? 'sonnet';

export interface Job { state: 'idle' | 'running' | 'error'; error?: string; version: number }
const jobs = new Map<string, Job>();
export const jobOf = (key: string): Job => jobs.get(key) ?? { state: enabled ? 'idle' : 'error', error: enabled ? undefined : 'disabled (DIFFMAP_CLAUDE=0)', version: 0 };

/** Tokens spent by diffmap's own Claude calls since the server started: logged per call, totals at /api/usage */
export const usage = { calls: 0, input: 0, output: 0, usd: 0 };
function countUsage(model: string, u: Record<string, number>, usd: number, label?: string) {
  const cached = (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
  const input = (u.input_tokens ?? 0) + cached, output = u.output_tokens ?? 0;
  usage.calls++; usage.input += input; usage.output += output; usage.usd += usd;
  // what the call was for, and how much of "in" was the same set-up as the call before (cached): a big cached part on a
  // Words call means Claude Code's own prompt or tools came along
  console.log(`claude ${model}${label ? ' ' + label : ''}: ${input} in (${cached} cached), ${output} out, $${usd.toFixed(4)} (total ${usage.calls} calls, ${usage.input + usage.output} tokens, $${usage.usd.toFixed(2)})`);
}

function ask(prompt: string, o: { cwd?: string; model?: string; args?: string[]; env?: Record<string, string>; label?: string } = {}): Promise<string> {
  // one-shot calls save no chat: it would land in the branch folder's chat list and hide the agent's own chat
  return askFull(prompt, { ...o, args: ['--no-session-persistence', ...(o.args ?? [])] }).then(r => r.result);
}
// a bare call, for prompts that hold everything Claude needs: a short system prompt of our own and no tools, MCP servers,
// skills, hooks or user settings. Claude Code's own system prompt and tool list cost ~40k tokens (and start-up time) a call
const SYS = 'You explain code changes to developers who did not write them. Follow the instructions in the message exactly and answer in the format it asks for.';
const bare = (system: string) => ['--system-prompt', system, '--tools', '', '--strict-mcp-config', '--disable-slash-commands', '--setting-sources', 'project'];
// calls that read the repo load only the tools they use (Read/Grep/Glob, +Edit to fix), and not the user's MCP servers and skills:
// the full tool list is most of Claude Code's ~40k start-up tokens (an Ask Claude question measured 47.6k -> 13.8k)
const LEAN = ['--strict-mcp-config', '--disable-slash-commands', '--tools', 'Read,Grep,Glob'];
/** stop a process and the ones it started. Windows: through the shell it runs in, so taskkill the whole tree; elsewhere SIGTERM, then SIGKILL */
export function killTree(p: import('node:child_process').ChildProcess) {
  if (p.exitCode != null || p.signalCode != null) return;
  if (process.platform === 'win32' && p.pid) { spawn('taskkill', ['/pid', String(p.pid), '/t', '/f'], { windowsHide: true }).on('error', () => p.kill()); return; }
  p.kill();
  setTimeout(() => { if (p.exitCode == null && p.signalCode == null) p.kill('SIGKILL'); }, 5_000).unref();
}
let winShell = false;
function askFull(prompt: string, o: { cwd?: string; model?: string; args?: string[]; env?: Record<string, string>; label?: string } = {}): Promise<{ result: string; session?: string }> {
  return new Promise((res, rej) => {
    // default cwd=tmp so the repo's CLAUDE.md/hooks don't load; prompt via stdin (no arg-length limits)
    // Windows runs claude through a shell, which would split an argument at its spaces and drop an empty one: quote those
    const args = ['-p', '--output-format', 'json', '--model', o.model ?? MODEL, ...(o.args ?? [])];
    const q = (a: string) => (!a || /[\s"]/.test(a)) ? `"${a.replace(/"/g, '\\"')}"` : a;
    // Windows: claude.exe runs without a shell, so every argument arrives as it is (an empty "--tools" value included: through cmd
    // it could get lost, and then Claude Code loads all its tools, ~20k tokens a call). An npm install (claude.cmd) needs the shell
    const p = winShell ? spawn('claude', args.map(q), { cwd: o.cwd ?? tmpdir(), env: o.env && { ...process.env, ...o.env }, shell: true, windowsHide: true })
      : spawn('claude', args, { cwd: o.cwd ?? tmpdir(), env: o.env && { ...process.env, ...o.env }, windowsHide: true });
    let out = '', err = '', done = false;
    p.stdout.on('data', d => (out += d));
    p.stderr.on('data', d => (err += d));
    p.stdin.on('error', () => { /* it ended before reading the prompt: 'close' says why */ });
    // past the time limit: give up at once (never wait on a process that ignores the stop), and stop it and all it started
    const timer = setTimeout(() => {
      done = true;
      rej(new Error('Claude Code took more than 6 minutes and was stopped. Try again.'));
      killTree(p);
    }, 6 * 60_000);
    p.on('error', e => {
      clearTimeout(timer);
      if (done) return;
      done = true;
      // no claude.exe on PATH: an npm install's claude.cmd, which only runs through the shell. Try once that way
      if (process.platform === 'win32' && !winShell && (e as NodeJS.ErrnoException).code === 'ENOENT') { winShell = true; askFull(prompt, o).then(res, rej); return; }
      rej(e);
    });
    p.on('close', (code, signal) => {
      clearTimeout(timer);
      if (done) return;
      done = true;
      let j: { is_error?: boolean; result?: string; session_id?: string; total_cost_usd?: number; usage?: Record<string, number> } | undefined;
      try { j = JSON.parse(out); } catch { /* not json */ }
      if (j?.usage) countUsage(o.model ?? MODEL, j.usage, j.total_cost_usd ?? 0, o.label);
      // an error with no text (login expired, rate limit, no credit) came back as a raw JSON dump: say it in words
      // stopped by a signal (code null) is a failure too: its empty answer must never be saved as "nothing found"
      if (code !== 0 || j?.is_error) return rej(new Error(j?.result ? String(j.result) : j ? 'Claude Code answered with an error and no text. Run `claude` in a terminal to check the login and limits.' : (err || out).trim().slice(0, 300) || (code == null ? `Claude Code was stopped (${signal ?? 'killed'})` : `claude exited with code ${code}`)));
      res({ result: j?.result ?? out, session: j?.session_id });
    });
    p.stdin.end(prompt);
  });
}

export interface Request {
  headlineKey: string;
  units: { key: string; name: string; file: string; code: string }[];
  flows: { key: string; title: string; path: string }[];
}

const PROMPT = `You explain a code change (often written by an AI agent) to a developer who has NOT read it.
The reader knows what the fix was for. They need to know HOW it was done and WHAT CAN BREAK it.
Diff lines start with "+" (added) or "-" (removed).

Write in ASD-STE100 Simplified Technical English:
- Max 20 words per sentence. One idea per sentence.
- Active voice, present tense. Say who does the action ("The service saves the gig", not "The gig is saved").
- Simple, common words. No idioms, no filler ("basically", "handles", "leverages", "ensures").
- Use the same word for the same thing every time.
- Use code names only when the reader needs them to find the code.

Return ONLY a JSON object, no prose, no markdown fence:
{"headline": "...", "flows": {"<key>": "..."}, "risks": {"<key>": "..."}, "units": {"<key>": "..."}}
- headline: 1-2 sentences. What the whole change does, and how.
- flows: one sentence per entry point: what happens, step by step, when it runs.
- risks: one sentence per entry point: the most likely way this breaks (bad input, missing check, outside service down, partial write, race). Write "" if nothing stands out.
- units: one sentence each: what the code does. If it changed, say what changed.
`;

/** Runs one Claude call for everything missing; results land in the cache. One job per worktree at a time. */
export function summarize(jobKey: string, req: Request) {
  const job = jobOf(jobKey);
  if (!enabled || job.state === 'running') return;
  const units = req.units.filter(u => !cache.units[u.key]);
  const flows = req.flows.filter(f => !cache.flows[f.key]);
  const needHeadline = !cache.headlines[req.headlineKey];
  if (!units.length && !flows.length && !needHeadline) return;
  let budget = 150_000; // ponytail: one capped prompt; split into batches if huge diffs get truncated summaries
  const unitText = units.filter(u => (budget -= u.code.length + 200) > 0)
    .map(u => `### unit ${u.key}\n${u.name} (${u.file})\n${u.code}`).join('\n\n');
  const flowText = flows.map(f => `- ${f.key}: ${f.title} :: ${f.path}`).join('\n');
  const prompt = `${PROMPT}\n## Entry points (key: title :: call path)\n${flowText || '(none)'}\n\n## Units\n${unitText || '(none)'}\n${needHeadline ? '' : '\n(headline not needed, return "")'}`;
  jobs.set(jobKey, { state: 'running', version: job.version });
  ask(prompt, { args: bare(SYS) }).then(text => {
    const json = JSON.parse(/\{[\s\S]*\}/.exec(text)?.[0] ?? '{}');
    for (const [k, v] of Object.entries(json.units ?? {})) if (typeof v === 'string') cache.units[k] = v;
    for (const [k, v] of Object.entries(json.flows ?? {})) if (typeof v === 'string') cache.flows[k] = v;
    for (const [k, v] of Object.entries(json.risks ?? {})) if (typeof v === 'string') (cache.risks ??= {})[k] = v;
    if (json.headline) cache.headlines[req.headlineKey] = json.headline;
    save();
    jobs.set(jobKey, { state: 'idle', version: job.version + 1 });
  }).catch(e => jobs.set(jobKey, { state: 'error', error: String(e.message ?? e), version: job.version + 1 }));
}

/** A plain-words diagram of how the changed code works; for a fix, the old path and the new path in one picture. One call per change, cached. */
export const diagramDone = { version: 0 }; // bumps when a diagram lands or fails, so the page refreshes
const diagramJobs = new Map<string, { state: 'running' | 'error'; error?: string }>();
export const diagramJob = (key: string) => cache.diagrams?.[key] ? { state: 'done' as const } : diagramJobs.get(key) ?? { state: 'idle' as const };
export function drawDiagram(key: string, code: string) {
  if (!enabled || diagramJobs.get(key)?.state === 'running' || cache.diagrams?.[key]) return;
  diagramJobs.set(key, { state: 'running' });
  const prompt = `You draw a diagram of a code change for a developer who has NOT read the code. They must understand what the code does from the picture alone.
Draw how the code runs, step by step: from what starts it (a user action, an API call, a job, an event) to where it ends (data saved, a screen, an answer, an outside service).
First decide the kind of change:
- "feature": new behaviour. Draw the new flow. Steps that existed before are "same", new ones "new", edited ones "changed".
- "fix": a bug fix. Draw the OLD path and the NEW path in ONE diagram. Steps and arrows that do not happen any more are "removed". New ones are "new". The reader must see where the old way went wrong.
- "refactor": the same behaviour with a new structure. Show the old structure as "removed" and the new one as "new".
The old way must be true to the old code:
- Build every "removed" box and arrow from the removed ("-") lines, with the unchanged (" ") lines around them. Read them first: what called what, in which order, under which condition.
- Label an old box by what the old code DID ("Reads prices for each product"), never by the bug or its effect ("Reads too much").
- An old step that the new code still does is "same", not "removed". Do not draw an old step you cannot point to in those lines; leave it out.
- The red path is the real old steps, one box per step, in the order the old code ran them, joined by "removed" arrows, so the reader can follow the old way from where it left the shared path to where it came back (or ended). Never fold several old steps into one vague box, and never skip an old step that did real work (a read, a write, a call, a check, a loop).
- Whatever the kind (a feature too), if removed lines did a real step that is gone now, draw it as "removed".
Rules:
- 4 to 18 nodes: up to 8 for the old way, the rest for the new and shared steps. Leave out small helpers. One node per real step.
- label: plain words, max 7 words, what happens ("Picks a random squadron"). No code names in labels.
- code: the function name for this step, or "". unit: the unit id from the list below when one matches, else "".
- type: "start" (what starts it), "step", "decision" (a check that splits the path; label the arrows "yes"/"no" or the case), "data" (a store, table, list in memory), "screen" (what the user sees), "outside" (another service).
- Say only what the code shows. Never give a count, size or amount ("40 tables", "twice") unless the code states it literally.
${STE}
Return ONLY JSON, no prose:
{"kind":"feature|fix|refactor","summary":"one sentence: what the picture shows","before":"for a fix: one sentence, what went wrong before; else \"\"","nodes":[{"id":"a","label":"...","type":"step","code":"","unit":"","state":"new|changed|same|removed"}],"edges":[{"from":"a","to":"b","label":"max 4 words or \"\"","state":"new|same|removed"}]}

The change ("+" added, "-" removed, " " unchanged). Each unit starts with "### <unit id>":
${code}`;
  ask(prompt, { args: bare(SYS) }).then(text => {
    const j = JSON.parse(/\{[\s\S]*\}/.exec(text)?.[0] ?? '{}');
    const str = (x: unknown) => typeof x === 'string' ? x : '';
    const nodes = (Array.isArray(j.nodes) ? j.nodes : []).filter((n: { id?: unknown }) => typeof n?.id === 'string').slice(0, 30)
      .map((n: Record<string, unknown>) => ({ id: str(n.id), label: str(n.label), type: str(n.type), code: str(n.code), unit: str(n.unit), state: str(n.state) }));
    const ids = new Set(nodes.map((n: { id: string }) => n.id));
    const edges = (Array.isArray(j.edges) ? j.edges : []).filter((e: { from?: string; to?: string }) => ids.has(e?.from) && ids.has(e?.to)).slice(0, 60)
      .map((e: Record<string, unknown>) => ({ from: str(e.from), to: str(e.to), label: str(e.label), state: str(e.state) }));
    if (!nodes.length) throw new Error('Claude returned no diagram');
    (cache.diagrams ??= {})[key] = { kind: str(j.kind), summary: str(j.summary), before: str(j.before), nodes, edges };
    save();
    diagramJobs.delete(key);
    diagramDone.version++;
  }).catch(e => { diagramJobs.set(key, { state: 'error', error: String(e.message ?? e) }); diagramDone.version++; });
}

const STE = `Write in ASD-STE100 Simplified Technical English: max 20 words per sentence, one idea per sentence, active voice, present tense, simple common words, no filler.`;
const sha = (x: string) => createHash('sha1').update(x).digest('hex');
const trivial = (s: string) => /^[\s{}()[\];,]*$/.test(s); // also ") {" and "});": they mean nothing alone

// line translation is one short call per chunk: at most 3 claude processes at once, the rest wait their turn
let lineSlots = 3;
const lineQueue: (() => void)[] = [];
async function lineSlot<T>(fn: () => Promise<T>, first = false): Promise<T> {
  // first: lines someone is looking at go ahead of the background warm-up
  if (lineSlots > 0) lineSlots--; else await new Promise<void>(r => (first ? lineQueue.unshift(r) : lineQueue.push(r)));
  try { return await fn(); } finally { const next = lineQueue.shift(); if (next) next(); else lineSlots++; }
}
// lines Claude is translating right now, by cache key: a second ask for them waits for that answer instead of asking again.
// Only lines whose chunk has started are here, so lines you are looking at never wait behind the queued background warm-up
const inflight = new Map<string, Promise<unknown>>();
/** One English sentence (or a pseudo-code line) per line. Cached by the line's text, so any slice of the file hits it. Returns text by row index; trivial lines are skipped. */
export function explainLines(path: string, rows: { t: string; s: string }[], pseudo = false, first = false): Promise<Record<number, string>> {
  return explainNow(path, rows, pseudo, first);
}
async function explainNow(path: string, rows: { t: string; s: string }[], pseudo: boolean, first = false): Promise<Record<number, string>> {
  cache.lines ??= {};
  // the line plus the 2 real lines before it: "return y * 2;" means something else in each function
  // ponytail: a line at the very top of a slice has less context, so it can miss the cache once; fine
  const near = (i: number) => { const out: string[] = []; for (let j = i - 1; j >= 0 && out.length < 2; j--) if (rows[j].t !== '-' && !trivial(rows[j].s)) out.push(rows[j].s.trim()); return out.join('\n'); };
  const key = (i: number) => sha((pseudo ? 'pseudo\n' : '') + path + '\n' + rows[i].t + rows[i].s.trim() + '\n' + near(i));
  // pseudo-code: every line you can hover (unchanged ones too); English: only the changed ones
  const want = rows.map((_r, i) => i).filter(i => (pseudo || rows[i].t !== ' ') && !trivial(rows[i].s));
  const todo = want.filter(i => !cache.lines![key(i)]);
  // a big file goes in chunks of 80 lines side by side; each chunk sees 30 lines around it for context
  const chunks: number[][] = [];
  for (let k = 0; k < todo.length; k += 80) chunks.push(todo.slice(k, k + 80));
  const runs = await Promise.allSettled(chunks.map(chunk => lineSlot(async () => {
    // done or started elsewhere while this chunk waited for its turn: only the rest is asked
    const missing = chunk.filter(i => !cache.lines![key(i)] && !inflight.has(key(i)));
    if (!missing.length) return;
    const job = translate(missing);
    for (const i of missing) inflight.set(key(i), job);
    try { await job; } finally { for (const i of missing) if (inflight.get(key(i)) === job) inflight.delete(key(i)); }
  }, first)));
  // lines another run was translating when this one came: wait for its answer
  await Promise.allSettled([...new Set(want.map(i => inflight.get(key(i))).filter(Boolean))]);
  const out = Object.fromEntries(want.filter(i => cache.lines![key(i)]).map(i => [i, cache.lines![key(i)]]));
  // say why nothing came, instead of an empty answer the screen cannot tell from "still working"
  const failed = runs.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed && !Object.keys(out).length) throw failed.reason;
  return out;

  async function translate(missing: number[]) {
    // what Claude sees: each asked line with 4 lines around it, gaps shown as "…". It used to see everything from the first
    // asked line to the last, which in a slice with cached lines in between was the whole slice (~25k tokens a call), and it
    // then answered every line it saw (~10k tokens out) while only the asked ones were kept
    const shown = new Set<number>();
    for (const i of missing) for (let j = Math.max(0, i - 4); j <= Math.min(rows.length - 1, i + 4); j++) shown.add(j);
    const order = [...shown].sort((a, b) => a - b), lines: string[] = [];
    order.forEach((i, k) => { if (k && i !== order[k - 1] + 1) lines.push('    …'); lines.push(`${String(i).padStart(3)} ${rows[i].t === ' ' ? ' ' : rows[i].t} ${rows[i].s}`); });
    const code = lines.join('\n');
    const only = `Answer ONLY for lines ${missing.join(', ')}. Do not answer any other line: the others are there only to show the context.`;
    const prompt = pseudo ? `Rewrite each listed line of this code as pseudo-code that a developer who does not know this code reads at a glance.
Say what the line MEANS here, in plain words and the names of things in this app (gig, worker, squadron), not the syntax or the types.
Keep the shape: "if … then", "for each …", "return …", "save … to …", "ask … for …". No indentation, only the words.
Max 10 words a line. Lines with "-" were removed: say what they did. Skip a line that only opens or closes a block.
${only}
Return ONLY JSON: {"<line number>": "pseudo-code", ...}

File: ${path}
${code}` : `Explain each listed line of this code change to a developer who does not know this code.
"+" lines were added, "-" lines were removed. For a removed line, say what it did before.
Say what the line does and why it matters here, not the syntax. Max 15 words each.
${STE}
${only}
Return ONLY JSON: {"<line number>": "sentence", ...}

File: ${path}
${code}`;
    const text = await ask(prompt, { model: process.env.DIFFMAP_LINE_MODEL ?? 'haiku', args: bare(SYS), label: `words ${missing.length} lines`,
      // no thinking: haiku spent ~90% of its output (and ~40s a chunk) thinking about one-line translations
      env: { MAX_THINKING_TOKENS: '0' } });
    const found = /\{[\s\S]*\}/.exec(text)?.[0];
    let json: Record<string, unknown>;
    try { json = JSON.parse(found ?? ''); } catch { throw new Error(`Claude answered without the lines in words: ${text.trim().slice(0, 120) || '(empty)'}`); }
    // keep every line it answered that is one we translate (it was paid for), not only the asked ones
    const ok = new Set(want);
    for (const [k, t] of Object.entries(json)) {
      const i = Number(k);
      if (Number.isInteger(i) && ok.has(i) && shown.has(i) && typeof t === 'string' && !/^skip\b/i.test(t) && !cache.lines![key(i)]) cache.lines![key(i)] = t;
    }
    save();
  }
}

/** Chat about code. Runs Claude Code in the worktree, read-only, and keeps the conversation with --resume. */
export async function chat(cwd: string, message: string, session?: string): Promise<{ answer: string; session?: string }> {
  // session goes to a shell on Windows (spawn shell:true): anything but an id would be command injection
  if (session !== undefined && !/^[\w-]{1,100}$/.test(String(session))) throw Object.assign(new Error('bad session id'), { code: 400 });
  const r = await askFull(session ? message : `You help a developer understand code in this repository. They did not write it.
Answer the question. Read files in the repo when you need to. Do not change any file.
How to answer:
- Start with the answer in one or two sentences. Then add only the details that help, as a short list.
- Point to code as path:line. Quote at most a few lines of code.
- If you are not sure, say what you checked and what is still unknown.
${STE}

${message}`, {
    cwd,
    args: [...LEAN, '--allowedTools', 'Read', 'Grep', 'Glob', '--disallowedTools', 'Edit', 'Write', 'Bash', 'NotebookEdit', ...(session ? ['--resume', session] : [])],
  });
  return { answer: r.result, session: r.session ?? session };
}

// what AI-written code most often gets wrong and no linter sees. Checked on every change, rules file or not
export const RISKS = `- An action that changes data and never checks that the caller may do it (the caller's id is not compared with the owner).
- The caller's identity (userId, customerId, workerId…) taken from request arguments instead of the authenticated request.
- A fallback that quietly picks a default or the first user / row (list()[0], users[0]) when the real one is missing.
- A bound or condition that disagrees with its own error message, name or comment (says 1-5, checks < 0).
- A state change that does not check the current state first (cancel or edit something already done or closed).
- A test removed, or changed so that it accepts a known bug.
- A change described as a refactor, cleanup or "no behaviour change" that does change behaviour (compare the removed lines with the added ones: a call that used to succeed now returns early, or used to fail and now works).
- A failure that looks like success: a refused or impossible action returns the unchanged row, true or an empty result instead of an error or null.
- A guard added to one entry point but not to its siblings that do the same kind of thing (blocked in take but not in create).`;
/** Does the change follow the repo's own written rules (CLAUDE.md / AGENTS.md), and does it avoid the common risks above? One Claude call per change, cached. */
const ruleJobs = new Map<string, { state: 'running' | 'error'; error?: string }>();
export const rulesJob = (key: string) => cache.rules?.[key] ? { state: 'done' as const } : ruleJobs.get(key) ?? { state: 'idle' as const };
export function checkRules(key: string, rulesFile: string, rules: string, code: string, cwd?: string, mine?: string) {
  if (!enabled || ruleJobs.get(key)?.state === 'running' || cache.rules?.[key]) return;
  ruleJobs.set(key, { state: 'running' });
  const prompt = `${rules ? `These are the rules for code in this repository (from ${rulesFile}). Project rules come from the repository; "your rules" are the developer's own.
When a project rule and one of your rules disagree, the project rule wins: do not report the conflicting rule of yours. Use your rules only where they do not conflict.
<rules>
${rules}
</rules>
` : 'This repository has no written rules.\n'}
${mine ? `The reviewer told you how they review. Follow it: report what they asked for with "from": "reviewer". Also report, with "from": "reviewer", places they would want to look at under these instructions even when you are not sure it is wrong (say so in the message).
<reviewer>
${mine}
</reviewer>
` : ''}Also check these common risks (report them with "from": "risk"):
${RISKS}

Below is a code change. Lines start with "+" (added), "-" (removed) or " " (context); each line has "path:line" before it.
Work through it function by function. For each added or changed function ask: who may call it, and is that checked? Which states or values does it accept, and should it accept all of them? What happens when it fails? Does it do what its name, its error messages and the agent's description say? Do its siblings (the other entry points that do the same kind of thing) get the same checks?
Then for each added or changed test: does it assert behaviour that you found to be a bug? Was a test removed?
Report every place where the change breaks one of the rules or is wrong in one of these ways. Point at the ADDED line (for a removed test: the first removed line).
One finding per problem: when several rules or risks point at the same problem, report it once and name them together.
Only rules that apply to code (skip workflow rules like "commit often"). Do not report style a linter would catch unless a rule names it. Do not invent rules. ${cwd ? "You are in the repository with the change applied and may Read and Grep its files: look up the siblings of a changed function, its callers and what it calls before you judge it. Report only what you have seen, in the change or in a file you read." : "Report only what you can see in the change, not guesses about code you cannot see."} Never report a name, member or type as missing or wrong: the type checker already checks those, and you do not see every file.
severity: "high" = security, money, data loss or wrong data saved; "medium" = wrong behaviour, a crash, a broken build or test; "low" = breaks a written rule or style with no effect on behaviour.
new: false when this change only repeats a problem the code already had (the same pattern is in the removed or unchanged lines, or the agent's notes say the whole code base works this way), or when it makes an old problem smaller. true when this change brings the problem in, and also when the agent says it fixed or removed the problem but it is still there.
${STE}
Return ONLY JSON: [{"path": "...", "line": 12, "severity": "high" or "medium" or "low", "new": true or false, "rule": "the rule or risk, quoted short", "from": "project" or "yours" or "risk"${mine ? ' or "reviewer"' : ''}, "message": "what goes wrong, one sentence"}]. Return [] if nothing is wrong.

${code}`;
  const parse = (text: string): RuleHit[] => {
    const arr = JSON.parse(/\[[\s\S]*\]/.exec(text)?.[0] ?? '[]');
    return (Array.isArray(arr) ? arr : []).filter(h => h && typeof h.path === 'string').map(h => ({ path: h.path, line: Number(h.line) || 0, severity: SEV.includes(h.severity) ? h.severity : 'medium', ...(h.new === false ? { old: true } : {}),
      rule: (h.from === 'yours' ? 'yours: ' : h.from === 'risk' ? 'risk: ' : h.from === 'reviewer' ? 'you: ' : '') + String(h.rule ?? ''), message: String(h.message ?? '') }));
  };
  // ponytail: two independent reads, merged: one read alone missed a real auth hole about one time in two. local worktrees also get Read/Grep (siblings, callers)
  const read = () => ask(prompt, cwd ? { cwd, args: [...LEAN, '--allowedTools', 'Read', 'Grep', 'Glob', '--disallowedTools', 'Edit', 'Write', 'Bash', 'NotebookEdit'] } : { args: bare(SYS) });
  Promise.allSettled([read(), read()]).then(rs => {
    const ok = rs.flatMap(r => r.status === 'fulfilled' ? [r.value] : []);
    if (!ok.length) throw (rs[0] as PromiseRejectedResult).reason;
    // only answers with a list count: an answer that is no list is not "nothing found", and must not be saved as that
    const lists = ok.flatMap(t => { try { return /\[[\s\S]*\]/.test(t) ? [parse(t)] : []; } catch { return []; } });
    if (!lists.length) throw new Error('Claude answered without a list of findings. Try again.');
    (cache.rules ??= {})[key] = mergeHits(lists.flat());
    save();
    ruleJobs.delete(key);
  }).catch(e => ruleJobs.set(key, { state: 'error', error: String(e.message ?? e) }));
}

/** No notes from the agent: Claude reads the change and writes .diffmap/notes.json the /diffmap-notes way. Read-only tools; the server writes the file. */
const notesJobs = new Map<string, { state: 'running' | 'error'; error?: string }>();
export const notesJob = (wt: string) => notesJobs.get(wt) ?? { state: 'idle' as const };
export function writeNotes(wt: string, skill: string, code: string, save: (json: unknown) => void, session?: string) {
  if (!enabled || notesJobs.get(wt)?.state === 'running') return;
  notesJobs.set(wt, { state: 'running' });
  ask(`${skill}

${session ? 'You made this change earlier in this conversation. Write the notes from what you know: what the user asked, what you decided and why, what you left out. The change is below so you need not re-read it.'
  : 'You did NOT write this change: an agent did, and left no notes. Read the change below and the code around it (you may Read and Grep files here) and write the notes as if you were that agent, from what the code shows.'}
Where you do not know why something was done, do not guess: put it in "questions". Do not run commands and do not write files.
Return ONLY the notes JSON object.

${code}`, { cwd: wt, args: [...LEAN, ...(session ? ['--resume', session, '--fork-session'] : []), '--allowedTools', 'Read', 'Grep', 'Glob', '--disallowedTools', 'Edit', 'Write', 'Bash', 'NotebookEdit'] })
    .then(t => { save(JSON.parse(/\{[\s\S]*\}/.exec(t)?.[0] ?? 'x')); notesJobs.delete(wt); })
    .catch(e => notesJobs.set(wt, { state: 'error', error: String(e.message ?? e) }));
}

/** Work out a fix for one finding, without changing anything: Claude reads the repo and answers with the exact text to replace.
 * The reader sees it and applies it (server: /api/fix/apply). One at a time per worktree. */
export interface FixPlan { ok: boolean; say: string; edits?: { path: string; old: string; new: string }[] }
const fixes = new Map<string, { chain: Promise<unknown>; running: number; last?: string }>();
export const fixJob = (wt: string) => { const f = fixes.get(wt); return { running: f?.running ?? 0, last: f?.last }; };
export function fixFinding(wt: string, f: { path: string; line: number; tool: string; rule: string; message: string }): Promise<FixPlan> {
  const slot = fixes.get(wt) ?? { chain: Promise.resolve(), running: 0 };
  fixes.set(wt, slot);
  slot.running++;
  const job = slot.chain.then(() => askFull(`Work out the fix for one problem in this repository. Read the code you need, but do NOT edit any file: the developer reads your fix first and applies it. ${STE}
Problem found by ${f.tool} (${f.rule}) at ${f.path}:${f.line}:
${f.message}

Rules:
- Change only what is needed to fix this problem. Do not change behaviour, names or formatting elsewhere.
- If the right fix is to delete leftover code, do it only when nothing uses it.
- If the fix needs more than about 30 changed lines, or changes how other code calls this code, give no edits: say what the full fix needs.
- If you cannot fix it safely, give no edits and say why.
Return ONLY JSON, no prose:
{"say": "one sentence: what the fix changes, or why there is no quick fix", "edits": [{"path": "path from the repo root", "old": "the exact current text to replace, copied character for character, with enough lines around it to occur only once in the file", "new": "the text to put in its place"}]}`, {
    cwd: wt,
    args: ['--no-session-persistence', '--strict-mcp-config', '--disable-slash-commands', '--tools', 'Read,Grep,Glob', '--allowedTools', 'Read', 'Grep', 'Glob', '--disallowedTools', 'Edit', 'MultiEdit', 'Write', 'Bash', 'NotebookEdit'],
  })).then(r => {
    let j: { say?: unknown; edits?: unknown };
    try { j = JSON.parse(/\{[\s\S]*\}/.exec(r.result)?.[0] ?? ''); } catch { return { ok: false, say: r.result.trim().slice(0, 300) || 'Claude gave no fix.' }; }
    const edits = (Array.isArray(j.edits) ? j.edits : []).filter((e): e is { path: string; old: string; new: string } => !!e && typeof e.path === 'string' && typeof e.old === 'string' && !!e.old && typeof e.new === 'string');
    return { ok: edits.length > 0, say: String(j.say ?? ''), edits };
  }, e => ({ ok: false, say: String((e as Error).message ?? e) }))
    .finally(() => { slot.running--; });
  slot.chain = job.then(r => { slot.last = `${f.path}:${f.line} ${f.rule}: ${r.say}`; });
  return job;
}
