// Plain-English summaries via headless Claude Code (`claude -p`), using the user's existing Claude Code login.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const CACHE_FILE = fileURLToPath(new URL('../.cache/summaries-ste.json', import.meta.url));
interface Cache { units: Record<string, string>; flows: Record<string, string>; risks: Record<string, string>; headlines: Record<string, string> }
export const cache: Cache = (() => {
  try { return JSON.parse(readFileSync(CACHE_FILE, 'utf8')); } catch { return { units: {}, flows: {}, risks: {}, headlines: {} }; }
})();
const save = () => { mkdirSync(dirname(CACHE_FILE), { recursive: true }); writeFileSync(CACHE_FILE, JSON.stringify(cache)); };

export const enabled = process.env.DIFFMAP_CLAUDE !== '0';
const MODEL = process.env.DIFFMAP_MODEL ?? 'sonnet';

export interface Job { state: 'idle' | 'running' | 'error'; error?: string; version: number }
const jobs = new Map<string, Job>();
export const jobOf = (key: string): Job => jobs.get(key) ?? { state: enabled ? 'idle' : 'error', error: enabled ? undefined : 'disabled (DIFFMAP_CLAUDE=0)', version: 0 };

function ask(prompt: string): Promise<string> {
  return new Promise((res, rej) => {
    // cwd=tmp so the repo's CLAUDE.md/hooks don't load; prompt via stdin (no arg-length limits)
    const p = spawn('claude', ['-p', '--output-format', 'json', '--model', MODEL], { cwd: tmpdir(), shell: process.platform === 'win32', windowsHide: true });
    let out = '', err = '';
    p.stdout.on('data', d => (out += d));
    p.stderr.on('data', d => (err += d));
    const timer = setTimeout(() => p.kill(), 6 * 60_000);
    p.on('error', rej);
    p.on('close', code => {
      clearTimeout(timer);
      let j: { is_error?: boolean; result?: string } | undefined;
      try { j = JSON.parse(out); } catch { /* not json */ }
      if (code || j?.is_error) return rej(new Error(String(j?.result ?? (err || out).slice(0, 400) ?? `claude exited ${code}`)));
      res(j?.result ?? out);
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
  ask(prompt).then(text => {
    const json = JSON.parse(/\{[\s\S]*\}/.exec(text)?.[0] ?? '{}');
    for (const [k, v] of Object.entries(json.units ?? {})) if (typeof v === 'string') cache.units[k] = v;
    for (const [k, v] of Object.entries(json.flows ?? {})) if (typeof v === 'string') cache.flows[k] = v;
    for (const [k, v] of Object.entries(json.risks ?? {})) if (typeof v === 'string') (cache.risks ??= {})[k] = v;
    if (json.headline) cache.headlines[req.headlineKey] = json.headline;
    save();
    jobs.set(jobKey, { state: 'idle', version: job.version + 1 });
  }).catch(e => jobs.set(jobKey, { state: 'error', error: String(e.message ?? e), version: job.version + 1 }));
}
