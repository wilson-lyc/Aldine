import { injectToken } from './gitops.js';
import { checkCloneUrl, jsonResponse, RemoteApiError, type RemoteConnection, type RemoteOwner, type RemoteProvider, type RemoteRepo } from './remote-types.js';

/**
 * CNB (cnb.cool), a single hosted instance: REST on https://api.cnb.cool, git
 * on https://cnb.cool. Personal access tokens only, no OAuth. Every call
 * below is checked against https://api.cnb.cool/swagger.json (OpenAPI 2.0):
 *  - auth: `Authorization: Bearer <pat>` (securityDefinitions.BearerAuth);
 *    list endpoints `produce application/vnd.cnb.api+json`
 *  - GET /user → UsersResult { username, nickname }
 *  - GET /user/repos?page=&page_size=&search= → Repos4User[] {
 *    path, name, visibility_level, web_url, updated_at }; the swagger declares
 *    no total-count header, so a walk ends on an empty page
 *  - GET /{repo} → Repos4User; GET /{repo}/-/git/head → { name } (the default
 *    branch); GET /{repo}/-/git/branches?page=&page_size= → Branch[] { name }
 *  - POST /{slug}/-/repos with CreateRepoReq { name, visibility } → 201;
 *    visibility is one of `public`, `private`, `secret`
 *  - POST /{repo}/-/pulls with PullCreationForm { title, head, base, body }
 *    → Pull { number } (a string); GET /{repo}/-/pulls?state=open →
 *    PullRequest[] { number, head.ref, base.ref }, refs are `refs/heads/<name>`.
 *    Neither DTO has a URL field, so the browser URL is built from the repo
 *    path and number, the same `/-/pulls/<n>` shape the API itself uses.
 *  - GET /user/groups?page=&page_size= → OrganizationAccess[] { path, name }
 * Required token scopes: account-profile:r (connect), account-engage:r
 * (repos and groups), repo-basic-info:r and repo-code:r (read/import),
 * repo-code:rw (push), repo-pr:r (list pull requests), repo-pr:rw (create one) and
 * group-resource:rw (create a repository).
 *
 * Git over https takes the token as the basic-auth password with the fixed
 * user name `cnb`; the repo page URL is also the git URL (no .git needed).
 * Both hosts are fixed, so a connection carries no base URL. CNB_API_BASE
 * replaces the whole API prefix and exists for tests only; in a production
 * build it is ignored (with a startup warning) because it would send the
 * Bearer token to an arbitrary host and switch off the clone-URL origin check.
 */

const INSTANCE_URL = 'https://cnb.cool';
const API_URL = 'https://api.cnb.cool';
/** page_size from the swagger defaults to 10; ask for more, stop on an empty page. */
const PAGE = 100;
/** Upper bound on pages walked, so a server that never returns an empty page cannot pin the request. */
const MAX_PAGES = 40;

/**
 * The `CNB_API_BASE` override is test-only. Left honoured in production it
 * would redirect requests carrying `Authorization: Bearer <pat>` to any host
 * and make `apiOverridden()` skip the clone-URL origin check entirely. Honour
 * it only for a loopback mock in a non-production build: any other value is
 * ignored, so the origin/https check stays on and no token leaves the box.
 */
function testOverride(): string | undefined {
  const base = process.env.CNB_API_BASE;
  if (!base || process.env.NODE_ENV === 'production') return undefined;
  try {
    const u = new URL(base);
    if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]')) {
      return base.replace(/\/+$/, '');
    }
  } catch { /* a malformed override is ignored, not acted on */ }
  return undefined;
}
if (process.env.CNB_API_BASE && testOverride() === undefined) {
  console.warn('[CNB] CNB_API_BASE is set but will be ignored: the override is test-only, must point at a local mock, and is disabled when NODE_ENV=production. Otherwise it would send access tokens to another host and disable clone-URL validation.');
}

export function apiBase(): string {
  return testOverride() ?? API_URL;
}

async function apiResponse(conn: RemoteConnection, path: string, init: RequestInit = {}): Promise<{ body: any; headers: Headers }> {
  return jsonResponse(`${apiBase()}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${conn.token}`,
      accept: 'application/vnd.cnb.api+json',
      'user-agent': 'aldine',
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
  }, 'CNB');
}

async function api(conn: RemoteConnection, path: string, init: RequestInit = {}): Promise<any> {
  return (await apiResponse(conn, path, init)).body;
}

/** Walk `path` page by page until an empty page or the page cap; a short page is not the end. */
async function pageAll(conn: RemoteConnection, path: string): Promise<any[]> {
  const sep = path.includes('?') ? '&' : '?';
  const all: any[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { body } = await apiResponse(conn, `${path}${sep}page=${page}&page_size=${PAGE}`);
    const list = body as any[] | null;
    if (!Array.isArray(list)) throw new RemoteApiError(`CNB returned a non-list for ${path}`, 502);
    if (!list.length) return all;
    all.push(...list);
  }
  throw new RemoteApiError(`CNB lists more than ${all.length} entries, more than can be read in one request`, 502);
}

export function mapRepo(r: any): RemoteRepo {
  const path: string = r.path || '';
  const visibility = String(r.visibility_level ?? r.visibility ?? '').toLowerCase();
  return {
    fullName: path,
    name: r.name || path.split('/').at(-1) || '',
    owner: path.split('/')[0] || '',
    // A missing visibility is treated as private: a repository we cannot classify must not be offered as public.
    private: visibility ? visibility !== 'public' : true,
    defaultBranch: 'main',
    // The repo page URL is the git URL on CNB; mock repos use a file:// web_url.
    cloneUrl: r.web_url || `${INSTANCE_URL}/${path}`,
    updatedAt: r.updated_at || r.created_at || '',
  };
}

/** `org/repo` (nested groups allowed) → API path; `..` and empty parts are refused before any network call. */
export function repoPath(fullName: string): string {
  const parts = fullName.split('/').filter(Boolean);
  if (parts.length < 2 || parts.some((p) => p === '..' || p === '.')) throw new Error('Expected "org/repo"');
  return `/${parts.map(encodeURIComponent).join('/')}`;
}

/** The swagger PR DTOs carry no URL; CNB's web path mirrors the API's `/-/pulls/<n>`. */
function prUrl(fullName: string, number: string | number): string {
  return `${INSTANCE_URL}${repoPath(fullName)}/-/pulls/${encodeURIComponent(String(number))}`;
}

const refName = (ref: unknown): string => String(ref || '').replace(/^refs\/heads\//, '');

export const cnb: RemoteProvider = {
  id: 'cnb',
  label: 'CNB',
  changeRequestLabel: 'pull request',
  selfHosted: false,
  baseUrlRequired: false,
  tokenScopeHint: 'account-profile:r and account-engage:r to connect; repo-basic-info:r and repo-code:r to read and import, repo-pr:r to list pull requests; use repo-code:rw to push, repo-pr:rw to open a pull request, and group-resource:rw to create a repository',
  pathHint: 'Expected "org/repo"',

  oauthEnabled() { return false; },
  connectUrl() { throw new Error('CNB connects with a personal access token only'); },
  async exchangeCode() { throw new Error('CNB connects with a personal access token only'); },

  instanceOrigin() { return INSTANCE_URL; },
  defaultInstanceUrl() { return INSTANCE_URL; },
  apiOverridden() { return testOverride() !== undefined; },

  async whoami(conn) {
    const u = await api(conn, '/user');
    if (!u?.username) throw new RemoteApiError('CNB did not return an account name', 502);
    return { login: u.username, name: u.nickname || u.username };
  },

  async listRepos(conn) {
    const list = await pageAll(conn, '/user/repos');
    return list.map(mapRepo).sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  },

  async searchRepos(conn, query) {
    const list = await pageAll(conn, `/user/repos?search=${encodeURIComponent(query)}`);
    return list.map(mapRepo);
  },

  async getRepo(conn, fullName) {
    const path = repoPath(fullName);
    const repo = mapRepo(await api(conn, path));
    try {
      // A repository with no commits has no HEAD; the documented default stands.
      const head = await api(conn, `${path}/-/git/head`);
      if (head?.name) repo.defaultBranch = head.name;
    } catch { /* no HEAD yet, or a token that cannot read code */ }
    checkCloneUrl(cnb, conn, repo.cloneUrl);
    return repo;
  },

  async listBranches(conn, fullName) {
    const list = await pageAll(conn, `${repoPath(fullName)}/-/git/branches`);
    return list.map((b) => b.name).filter((name): name is string => !!name);
  },

  async createRepo(conn, name, opts) {
    const slug = opts.namespace || conn.login;
    if (!slug) throw new Error('CNB needs an organisation to create the repository in');
    // CNB's third visibility is `secret`; it is the closest match to an `internal` request.
    const visibility = opts.visibility === 'internal' ? 'secret' : opts.private ? 'private' : 'public';
    const { body: created } = await apiResponse(conn, `/${encodeURIComponent(slug)}/-/repos`, {
      method: 'POST',
      body: JSON.stringify({ name, visibility }),
    });
    // Swagger declares the 201 with no response schema; jsonResponse yields
    // null for that empty body, so fall back to the slug/name we just posted.
    if (created?.path) return mapRepo(created);
    const fullName = `${slug}/${name}`;
    return { fullName, name, owner: slug, private: opts.private, defaultBranch: 'main', cloneUrl: `${INSTANCE_URL}/${fullName}`, updatedAt: '' };
  },

  async createChangeRequest(conn, fullName, opts) {
    const pr = await api(conn, `${repoPath(fullName)}/-/pulls`, {
      method: 'POST',
      body: JSON.stringify({ title: opts.title, head: opts.head, base: opts.base, body: opts.body || '' }),
    });
    const number = Number(pr?.number);
    if (!Number.isSafeInteger(number)) throw new RemoteApiError('CNB did not return a pull request number', 502);
    return { url: prUrl(fullName, number), number };
  },

  async findChangeRequest(conn, fullName, opts) {
    const list = await pageAll(conn, `${repoPath(fullName)}/-/pulls?state=open`);
    const pr = list.find((p) => refName(p.head?.ref) === opts.head && refName(p.base?.ref) === opts.base);
    if (!pr) return null;
    const number = Number(pr.number);
    if (!Number.isSafeInteger(number)) throw new RemoteApiError('CNB did not return a pull request number', 502);
    return { url: prUrl(fullName, number), number };
  },

  async listOwners(conn) {
    const groups = await pageAll(conn, '/user/groups');
    const owners: RemoteOwner[] = [{ path: conn.login, kind: 'user' }];
    const seen = new Set([conn.login]);
    for (const g of groups) {
      const path: string = g.path || g.name;
      if (typeof path === 'string' && path && !seen.has(path)) {
        seen.add(path);
        owners.push({ path, kind: 'org' });
      }
    }
    return owners;
  },

  tokenUrl(cloneUrl, token) {
    // CNB authenticates git with the fixed user name `cnb`, not the account login.
    return injectToken(cloneUrl, 'cnb', token);
  },
};
