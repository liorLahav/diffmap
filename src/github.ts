// Read-only GitHub: open PRs of a repo, PR details, and fetching a PR's commits so diffmap can show it.
// Uses the GitHub REST API with `gh auth token` when gh is logged in, else no token (public repos only).
import { execFile } from 'node:child_process';
import { git, tryGit } from './git.ts';

export interface PR { number: number; title: string; body: string; author: string; url: string; draft: boolean; head: string; base: string; issues: { number: number; title: string }[] }

let tokenP: Promise<string> | undefined;
const token = () => (tokenP ??= new Promise(r => execFile('gh', ['auth', 'token'], { windowsHide: true, timeout: 15_000 }, (e, out) => r(e ? '' : out.trim()))));

// biome-ignore lint/suspicious/noExplicitAny: raw GitHub JSON, read field by field below
async function api(path: string): Promise<any> {
  const get = (t: string) => fetch('https://api.github.com' + path, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'diffmap', ...(t ? { authorization: 'Bearer ' + t } : {}) } });
  const t = await token();
  let r = await get(t);
  if (r.status === 401 && t) r = await get(''); // bad token (e.g. stale GITHUB_TOKEN): try without
  if (!r.ok) throw Object.assign(new Error(r.status === 404 ? 'GitHub: repo not found or private (run `gh auth login`)' : `GitHub: ${r.status} ${r.statusText}`), { code: 502 });
  return r.json();
}

/** owner/repo of the origin remote, if it is GitHub */
export async function slugOf(repoPath: string): Promise<string | undefined> {
  const url = (await tryGit(repoPath, ['remote', 'get-url', 'origin'])).trim();
  return /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url)?.[1];
}

const listCache = new Map<string, { at: number; prs: Promise<Omit<PR, 'body' | 'issues'>[]> }>();
export function listPRs(slug: string) {
  const hit = listCache.get(slug);
  if (hit && Date.now() - hit.at < 60_000) return hit.prs;
  const prs = api(`/repos/${slug}/pulls?state=open&per_page=30`)// biome-ignore lint/suspicious/noExplicitAny: raw GitHub JSON
  .then((l: any[]) => l.map(p => ({
    number: p.number, title: p.title, author: p.user?.login ?? '', url: p.html_url, draft: !!p.draft, head: p.head?.ref, base: p.base?.ref,
  })));
  prs.catch(() => listCache.delete(slug));
  listCache.set(slug, { at: Date.now(), prs });
  return prs;
}

const prCache = new Map<string, Promise<PR>>();
/** PR details plus the issues its description closes ("Fixes #12") */
export function prInfo(slug: string, n: number): Promise<PR> {
  const k = slug + '#' + n;
  if (!prCache.has(k)) {
    const p = api(`/repos/${slug}/pulls/${n}`).then(async p => {
      const nums = [...new Set([...String(p.body ?? '').matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)/gi)].map(m => +m[1]))].slice(0, 5);
      const issues = await Promise.all(nums.map(i => api(`/repos/${slug}/issues/${i}`).then(x => ({ number: i, title: x.title as string })).catch(() => ({ number: i, title: '' }))));
      return { number: n, title: p.title, body: p.body ?? '', author: p.user?.login ?? '', url: p.html_url, draft: !!p.draft, head: p.head?.ref, base: p.base?.ref, issues };
    });
    p.catch(() => prCache.delete(k));
    prCache.set(k, p);
  }
  return prCache.get(k)!;
}

/** fetch the PR head and its base branch into local refs: refs/diffmap/pr/N and refs/diffmap/pr/N-base */
export async function fetchPR(repoPath: string, slug: string, n: number) {
  prCache.delete(slug + '#' + n);
  const pr = await prInfo(slug, n);
  await git(repoPath, ['fetch', '--no-tags', 'origin', `+pull/${n}/head:refs/diffmap/pr/${n}`, `+refs/heads/${pr.base}:refs/diffmap/pr/${n}-base`]);
  return pr;
}

let meP: Promise<string> | undefined;
/** your GitHub login: from the API when gh is logged in, else your git user.name (often the same) */
export function me(repoPath: string): Promise<string> {
  return (meP ??= api('/user').then(u => u.login as string).catch(async () => (await tryGit(repoPath, ['config', 'user.name'])).trim()));
}
