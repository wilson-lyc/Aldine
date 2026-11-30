/**
 * CNB as a remote provider, against an in-process mock of the endpoints
 * apps/server/src/cnb.ts calls. Repository shapes follow
 * https://api.cnb.cool/swagger.json; the one test deviation is `web_url`
 * pointing at a real bare repository (`file://…`) so a clone can be inspected.
 * No call leaves the process: CNB_API_BASE is set before the provider is
 * imported, and every git operation targets the local bare repo.
 */
import { check, eq, throws } from './assert.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aldine-cnb-'));
process.env.DATA_DIR = path.join(tmp, 'data');
process.env.META_DIR = path.join(tmp, 'secrets');
delete process.env.REMOTE_PROVIDERS;

const git = (args, cwd) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
const bare = path.join(tmp, 'paper.git');
const seed = path.join(tmp, 'seed');
git(['init', '-q', '--bare', '-b', 'main', bare]);
git(['clone', '-q', bare, seed]);
fs.writeFileSync(path.join(seed, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nCNB\n\\end{document}\n');
git(['add', '-A'], seed);
git(['-c', 'commit.gpgsign=false', '-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '-q', '--no-gpg-sign', '-m', 'init'], seed);
git(['push', '-q', 'origin', 'main'], seed);

const LOGIN = 'e2e-user';
const repos = new Map();
const addRepo = (fullName, opts = {}) => {
  const [owner, name] = fullName.split('/');
  repos.set(fullName, {
    id: String(100 + repos.size), fullName, owner, name, bare,
    private: opts.private ?? true,
    updatedAt: opts.updatedAt || '2026-02-02T00:00:00Z',
    createdAt: '2026-01-01T00:00:00Z',
  });
};
addRepo(`${LOGIN}/paper`);
addRepo('e2e-org/shared', { private: false, updatedAt: '2026-03-03T00:00:00Z' });
addRepo(`${LOGIN}/older`, { updatedAt: '2025-01-01T00:00:00Z' });
const groups = [{ path: 'e2e-org', name: 'E2E Org' }, { path: 'other-org', name: 'Other' }];
const pulls = [];
const flags = { maxItems: 100, failNextCreate: false, failNextPull: false, emptyCreateBody: false };
const recorded = [];

const repoJson = (r) => ({
  id: r.id, name: r.name, path: r.fullName,
  visibility_level: r.private ? 'Private' : 'Public',
  web_url: `file://${r.bare}`,
  created_at: r.createdAt, updated_at: r.updatedAt,
});
const branches = (r) => git(['--git-dir', r.bare, 'for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n').filter(Boolean);

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://mock');
  recorded.push(`${req.method} ${u.pathname}${u.search}`);
  const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (u.pathname === '/__requests') return send(200, recorded);
  const m = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
  if (!m || m[1] === 'bad') return send(401, { message: 'token is required' });

  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    try { handle(); } catch (err) { send(500, { message: String(err?.message || err) }); }
  });

  function handle() {
    const body = raw ? JSON.parse(raw) : {};
    const segs = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const paginate = (list) => {
      const size = Math.min(Number(u.searchParams.get('page_size')) || 10, flags.maxItems);
      const page = Math.max(Number(u.searchParams.get('page')) || 1, 1);
      return list.slice((page - 1) * size, page * size);
    };

    if (req.method === 'GET' && u.pathname === '/user') return send(200, { id: '7', username: LOGIN, nickname: 'E2E User' });
    if (segs[0] === 'user' && segs[1] === 'repos' && req.method === 'GET') {
      const q = (u.searchParams.get('search') || '').toLowerCase();
      const list = [...repos.values()].filter((r) => !q || r.name.toLowerCase().includes(q) || r.fullName.toLowerCase().includes(q));
      return send(200, paginate(list.map(repoJson)));
    }
    if (segs[0] === 'user' && segs[1] === 'groups' && req.method === 'GET') return send(200, paginate(groups));

    if (req.method === 'POST' && segs[1] === '-' && segs[2] === 'repos') {
      const owner = segs[0];
      if (flags.failNextCreate) { flags.failNextCreate = false; return send(500, { message: 'create failed (test switch)' }); }
      const fullName = `${owner}/${body.name}`;
      if (repos.has(fullName)) return send(409, { message: 'repository already exists' });
      addRepo(fullName, { private: body.visibility !== 'public' });
      // Swagger declares POST /{slug}/-/repos as 201 with no response schema.
      if (flags.emptyCreateBody) { res.writeHead(201); return res.end(); }
      return send(201, repoJson(repos.get(fullName)));
    }

    const r = repos.get(`${segs[0]}/${segs[1]}`);
    if (!r) return send(404, { message: 'repo not found' });
    if (req.method === 'GET' && segs.length === 2) return send(200, repoJson(r));
    if (segs[2] === '-' && segs[3] === 'git' && segs[4] === 'head' && req.method === 'GET') {
      return send(200, { name: 'main', protected: false });
    }
    if (segs[2] === '-' && segs[3] === 'git' && segs[4] === 'branches' && req.method === 'GET') {
      return send(200, paginate(branches(r).map((name) => ({ name }))));
    }
    if (segs[2] === '-' && segs[3] === 'pulls' && req.method === 'GET') {
      const open = pulls.filter((p) => p.repo === r.fullName).map((p) => ({
        number: String(p.number), state: 'open', title: p.title,
        head: { ref: `refs/heads/${p.head}` }, base: { ref: `refs/heads/${p.base}` },
      }));
      return send(200, paginate(open));
    }
    if (segs[2] === '-' && segs[3] === 'pulls' && req.method === 'POST') {
      if (flags.failNextPull) { flags.failNextPull = false; return send(500, { message: 'pull failed (test switch)' }); }
      const dup = pulls.find((p) => p.repo === r.fullName && p.head === body.head && p.base === body.base);
      if (dup) return send(409, { message: `pull request already exists for ${dup.number}` });
      const number = pulls.length + 1;
      pulls.push({ repo: r.fullName, number, ...body });
      return send(201, { number: String(number), title: body.title, head: { ref: `refs/heads/${body.head}` }, base: { ref: `refs/heads/${body.base}` } });
    }
    send(404, { message: `404 Not Found: ${req.method} ${u.pathname}` });
  }
});
await new Promise((resolve) => server.listen(0, resolve));
const mockUrl = `http://localhost:${server.address().port}`;
process.env.CNB_API_BASE = mockUrl;

const { cnb, apiBase, mapRepo, repoPath } = await import('../src/cnb.ts');
const { checkCloneUrl, RemoteApiError } = await import('../src/remote-types.ts');
const conn = { token: 'good', login: LOGIN };

// ---------- descriptor and registration ----------
eq(apiBase(), mockUrl, 'CNB_API_BASE replaces the whole API prefix');
eq(cnb.id, 'cnb', 'provider id');
eq(cnb.label, 'CNB', 'label');
eq(cnb.changeRequestLabel, 'pull request', 'CNB calls them pull requests');
check(cnb.selfHosted === false && cnb.baseUrlRequired === false, 'single instance, no base URL field');
check(cnb.oauthEnabled() === false && cnb.apiOverridden() === true, 'PAT only, mock override on');
eq(cnb.instanceOrigin(conn), 'https://cnb.cool', 'git may only be pointed at the canonical host');
eq(cnb.defaultInstanceUrl(), 'https://cnb.cool', 'canonical instance for the connect form');
// The `*_API_BASE` override must not be honoured in a production build: it would
// redirect the Bearer token and turn off the clone-URL origin check.
{
  const savedBase = process.env.CNB_API_BASE;
  const savedEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  eq(apiBase(), 'https://api.cnb.cool', 'CNB_API_BASE is ignored in production');
  check(cnb.apiOverridden() === false, 'the clone-URL origin check stays on in production');
  if (savedEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = savedEnv;
  process.env.CNB_API_BASE = savedBase;
}
{
  const savedBase = process.env.CNB_API_BASE;
  process.env.CNB_API_BASE = 'https://api.example.test';
  eq(apiBase(), 'https://api.cnb.cool', 'a non-loopback CNB_API_BASE is ignored');
  check(cnb.apiOverridden() === false, 'a non-loopback override does not disable the origin check');
  await throws(() => checkCloneUrl(cnb, conn, 'file:///tmp/paper.git'), 'not https', 'file:// stays refused with a non-loopback override');
  process.env.CNB_API_BASE = savedBase;
}
throws(() => cnb.connectUrl('s', 'r'), 'personal access token only', 'no OAuth start');
await throws(() => cnb.exchangeCode('c', 'r'), 'personal access token only', 'no OAuth callback');
eq(repoPath(`${LOGIN}/paper`), `/${LOGIN}/paper`, 'repo path is an API segment');
throws(() => repoPath('paper'), 'Expected "org/repo"', 'a path without an owner is refused');
throws(() => repoPath('../x'), 'Expected "org/repo"', 'traversal is refused');

// ---------- token injection and origin checks ----------
eq(cnb.tokenUrl('https://cnb.cool/e2e-user/paper', 'tok', LOGIN), 'https://cnb:tok@cnb.cool/e2e-user/paper', 'git user is the fixed cnb, not the login');
eq(cnb.tokenUrl('file:///tmp/paper.git', 'tok'), 'file:///tmp/paper.git', 'file URLs pass through for tests');
{
  const saved = process.env.CNB_API_BASE;
  delete process.env.CNB_API_BASE;
  check(cnb.apiOverridden() === false, 'origin check is on without the test override');
  eq(checkCloneUrl(cnb, conn, 'https://cnb.cool/e2e-user/paper'), 'https://cnb.cool/e2e-user/paper', 'a canonical clone URL is accepted');
  await throws(() => checkCloneUrl(cnb, conn, 'file:///tmp/paper.git'), 'not https', 'a file:// clone URL is refused');
  await throws(() => checkCloneUrl(cnb, conn, 'https://evil.example/e2e-user/paper'), 'not on https://cnb.cool', 'a foreign host is refused');
  process.env.CNB_API_BASE = saved;
  eq(checkCloneUrl(cnb, conn, 'file:///tmp/paper.git'), 'file:///tmp/paper.git', 'the mock override relaxes the origin check');
}

// ---------- mapping ----------
const mapped = mapRepo({ path: 'e2e-org/shared', name: 'shared', visibility_level: 'Public', web_url: 'https://cnb.cool/e2e-org/shared', updated_at: '2026-03-03T00:00:00Z' });
eq(mapped, { fullName: 'e2e-org/shared', name: 'shared', owner: 'e2e-org', private: false, defaultBranch: 'main', cloneUrl: 'https://cnb.cool/e2e-org/shared', updatedAt: '2026-03-03T00:00:00Z' }, 'swagger Repos4User → RemoteRepo');
check(mapRepo({ path: 'o/r', visibility_level: 'Secret' }).private === true, 'a secret repository is private');
check(mapRepo({ path: 'o/r' }).private === true, 'an unclassified repository is private');
eq(mapRepo({ path: 'o/r' }).name, 'r', 'name falls back to the last path part');
eq(mapRepo({ path: 'o/r', created_at: '2026-01-01' }).updatedAt, '2026-01-01', 'created_at is the updatedAt fallback');

// ---------- whoami, list, pagination ----------
const me = await cnb.whoami(conn);
eq(me, { login: LOGIN, name: 'E2E User' }, 'whoami maps username and nickname');
flags.maxItems = 2;
recorded.length = 0;
let list = await cnb.listRepos(conn);
eq(list.map((r) => r.fullName), ['e2e-org/shared', `${LOGIN}/paper`, `${LOGIN}/older`], 'all repos across pages, newest first');
const pages = recorded.filter((x) => x.startsWith('GET /user/repos'));
check(pages.length === 3, `a short page does not end the walk (${pages.join(' | ')})`);
list = await cnb.searchRepos(conn, 'paper');
eq(list.map((r) => r.fullName), [`${LOGIN}/paper`], 'host-side name search');
flags.maxItems = 100;
eq((await cnb.listBranches(conn, `${LOGIN}/paper`)).includes('main'), true, 'branches come from the swagger Branch[] shape');
const info = await cnb.getRepo(conn, `${LOGIN}/paper`);
eq(info.defaultBranch, 'main', 'getRepo reads the default branch from /-/git/head');
eq(info.cloneUrl, `file://${bare}`, 'getRepo uses the repo page URL for git');

// ---------- owners ----------
eq(await cnb.listOwners(conn), [{ path: LOGIN, kind: 'user' }, { path: 'e2e-org', kind: 'org' }, { path: 'other-org', kind: 'org' }], 'account first, then groups');

// ---------- publish ----------
recorded.length = 0;
const created = await cnb.createRepo(conn, 'new-paper', { private: true });
eq(created.fullName, `${LOGIN}/new-paper`, 'a repository without a namespace is created under the account');
check(recorded.includes(`POST /${LOGIN}/-/repos`), `create posts to /{slug}/-/repos (${recorded.join(' | ')})`);
const orgRepo = await cnb.createRepo(conn, 'org-paper', { private: false, namespace: 'e2e-org' });
eq(orgRepo.fullName, 'e2e-org/org-paper', 'a namespaced repository is created under that group');
check(orgRepo.private === false, 'public visibility maps back to private: false');
flags.failNextCreate = true;
await throws(() => cnb.createRepo(conn, 'failed', { private: true }), 'CNB API 500', 'a create failure maps to RemoteApiError with the upstream status');
// Swagger's 201 has no body: the repo is created, so report success from slug/name.
flags.emptyCreateBody = true;
const emptyBody = await cnb.createRepo(conn, 'empty-body-paper', { private: true });
flags.emptyCreateBody = false;
eq(emptyBody.fullName, `${LOGIN}/empty-body-paper`, 'a 201 with no body still reports the created repository');
eq(emptyBody.cloneUrl, `https://cnb.cool/${LOGIN}/empty-body-paper`, 'the synthesised repo uses the canonical clone URL');
check(emptyBody.private === true, 'the synthesised repo keeps the requested visibility');

// ---------- pull requests ----------
const pr = await cnb.createChangeRequest(conn, `${LOGIN}/paper`, { title: 'E2E PR', head: 'feature', base: 'main', body: 'from test' });
eq(pr, { url: `https://cnb.cool/${LOGIN}/paper/-/pulls/1`, number: 1 }, 'the string number from swagger becomes a number, the URL is built from the repo path');
eq(await cnb.findChangeRequest(conn, `${LOGIN}/paper`, { head: 'feature', base: 'main' }), pr, 'open PRs are matched on refs/heads/<name>');
eq(await cnb.findChangeRequest(conn, `${LOGIN}/paper`, { head: 'other', base: 'main' }), null, 'a different head is a miss');
flags.failNextPull = true;
await throws(() => cnb.createChangeRequest(conn, `${LOGIN}/paper`, { title: 'x', head: 'h', base: 'main' }), 'CNB API 500', 'a create-PR failure maps to RemoteApiError');

// ---------- error mapping ----------
await throws(() => cnb.whoami({ token: 'bad', login: '' }), 'CNB API 401', 'a rejected token is a 401 RemoteApiError');
await throws(() => cnb.getRepo(conn, 'e2e-user/missing'), 'CNB API 404', 'a missing repo is a 404 RemoteApiError');
check(new RemoteApiError('x', 502).status === 502, 'RemoteApiError carries the status the routes use');

// ---------- registration over the routes ----------
const { initDb } = await import('../src/db/index.ts');
await initDb();
const Fastify = (await import('fastify')).default;
const { registerRoutes } = await import('../src/routes.ts');
const app = Fastify();
await registerRoutes(app);
const J = (r) => { try { return JSON.parse(r.body); } catch { return r.body; } };
let r = await app.inject({ url: '/api/remotes' });
check(r.statusCode === 200 && J(r).find((p) => p.id === 'cnb')?.label === 'CNB', 'CNB is offered by /api/remotes');
r = await app.inject({ url: '/api/remotes/cnb/status' });
check(r.statusCode === 200 && J(r).baseUrlRequired === false && J(r).oauth === false, 'status describes the PAT-only single instance');
r = await app.inject({ url: '/api/remotes/cnb/oauth' });
check(r.statusCode === 404, 'no OAuth start for CNB');
r = await app.inject({ method: 'POST', url: '/api/remotes/cnb/connect', payload: { token: 'good' } });
check(r.statusCode === 200 && J(r).login === LOGIN, `PAT connect stores the account: ${r.body}`);
r = await app.inject({ url: '/api/remotes/cnb/repos' });
check(r.statusCode === 200 && J(r).some((x) => x.fullName === `${LOGIN}/paper`), 'the connected account can list CNB repos');
r = await app.inject({ url: '/api/remotes/cnb/owners' });
check(r.statusCode === 200 && J(r).owners?.some((o) => o.path === 'e2e-org'), 'publish owners include the CNB group');
r = await app.inject({ method: 'POST', url: '/api/remotes/cnb/import', payload: { fullName: `${LOGIN}/paper` } });
check(r.statusCode === 200 && J(r).remote?.provider === 'cnb', `import creates a project linked to CNB: ${r.body}`);

await app.close();
await new Promise((resolve) => server.close(resolve));
console.log('cnb.test: all checks passed');
