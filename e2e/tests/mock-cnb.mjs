/**
 * Mock CNB REST API for e2e. Repositories are real bare git repos under
 * .data-e2e-cnb, so clone/push/fetch run against actual git; the HTTP side
 * answers exactly the calls apps/server/src/cnb.ts makes, in the swagger
 * shapes of https://api.cnb.cool/swagger.json. Seeded with e2e-user/paper.
 * Any `Authorization: Bearer …` works except `bad` (401) — that is how a spec
 * provokes the token-invalid path. `web_url` points at the bare repo because
 * CNB's repo page URL is also its git URL; CNB_API_BASE relaxes the origin
 * check so the file:// URL is accepted.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const port = Number(process.env.E2E_CNB_PORT || 4925);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.data-e2e-cnb');
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(root, { recursive: true });

const git = (args, cwd = root) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();

const LOGIN = 'e2e-user';
const groups = [{ path: 'e2e-org', name: 'E2E Org' }];
/** @type {Map<string, { id: number; fullName: string; owner: string; name: string; bare: string; private: boolean; createdAt: string }>} */
const repos = new Map();
const pulls = [];
let nextId = 100;
/** One-shot test switch: make the next create answer 201 with no body, as swagger declares. */
let emptyCreate = false;

/** `listed: false` is a repository the token can open but /user/repos does not return (another team's). */
function createRepo(fullName, priv = true, seed = null, listed = true) {
  const [owner, name] = fullName.split('/');
  const bare = path.join(root, `${fullName}.git`);
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  git(['init', '-q', '--bare', '-b', 'main', bare]);
  if (seed) {
    const work = path.join(root, `_seed-${nextId}`);
    git(['clone', '-q', bare, work]);
    for (const [rel, content] of Object.entries(seed)) {
      fs.mkdirSync(path.dirname(path.join(work, rel)), { recursive: true });
      fs.writeFileSync(path.join(work, rel), content);
    }
    git(['add', '-A'], work);
    git(['-c', 'commit.gpgsign=false', '-c', 'user.email=e2e@aldine.dev', '-c', 'user.name=e2e', 'commit', '-q', '--no-gpg-sign', '-m', 'seed'], work);
    git(['push', '-q', 'origin', 'main'], work);
    fs.rmSync(work, { recursive: true, force: true });
  }
  const r = { id: nextId++, fullName, owner, name, bare, private: priv, listed, createdAt: new Date().toISOString() };
  repos.set(fullName, r);
  return r;
}

const repoJson = (r) => ({
  id: String(r.id), name: r.name, path: r.fullName,
  visibility_level: r.private ? 'Private' : 'Public',
  web_url: `file://${r.bare}`,
  created_at: r.createdAt, updated_at: r.createdAt,
});
const branches = (r) => git(['--git-dir', r.bare, 'for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n').filter(Boolean);

createRepo('e2e-user/paper', true, {
  'main.tex': '\\documentclass{article}\n\\begin{document}\nHello from CNB\n\\end{document}\n',
  'README.md': '# paper\n',
});
createRepo('other-team/shared-paper', true, { 'main.tex': '\\documentclass{article}\n\\begin{document}\nShared CNB\n\\end{document}\n' }, false);

const paginate = (list, url) => {
  const size = Math.min(Number(url.searchParams.get('page_size')) || 10, 100);
  const page = Math.max(Number(url.searchParams.get('page')) || 1, 1);
  return list.slice((page - 1) * size, page * size);
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  // test-only inspection, no auth
  if (url.pathname === '/__pulls') return send(200, pulls);
  if (url.pathname === '/__repos') return send(200, [...repos.values()].map(repoJson));
  if (url.pathname === '/__empty-create') { emptyCreate = true; return send(200, { ok: true }); }
  if (url.pathname.startsWith('/__delete/')) {
    const key = decodeURIComponent(url.pathname.slice('/__delete/'.length));
    const r = repos.get(key);
    if (r) { fs.rmSync(r.bare, { recursive: true, force: true }); repos.delete(key); }
    return send(200, { deleted: !!r });
  }
  const m = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
  if (!m || m[1] === 'bad') return send(401, { message: 'token is required' });

  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    try { handle(); } catch (err) { send(500, { message: String(err?.message || err) }); }
  });
  function handle() {
    const body = raw ? JSON.parse(raw) : {};
    const segs = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);

    if (req.method === 'GET' && url.pathname === '/user') return send(200, { id: '7', username: LOGIN, nickname: 'E2E User' });
    if (req.method === 'GET' && url.pathname === '/user/groups') return send(200, paginate(groups, url));
    if (segs[0] === 'user' && segs[1] === 'repos' && req.method === 'GET') {
      const q = (url.searchParams.get('search') || '').toLowerCase();
      const list = [...repos.values()].filter((r) => r.listed && (!q || r.name.toLowerCase().includes(q) || r.fullName.toLowerCase().includes(q)));
      return send(200, paginate(list.map(repoJson), url));
    }
    if (req.method === 'POST' && segs[1] === '-' && segs[2] === 'repos') return create(segs[0], body);

    const r = repos.get(`${segs[0]}/${segs[1]}`);
    if (!r) return send(404, { message: 'repo not found' });
    if (req.method === 'GET' && segs.length === 2) return send(200, repoJson(r));
    if (segs[2] === '-' && segs[3] === 'git' && segs[4] === 'head' && req.method === 'GET') return send(200, { name: 'main', protected: false });
    if (segs[2] === '-' && segs[3] === 'git' && segs[4] === 'branches' && req.method === 'GET') return send(200, paginate(branches(r).map((name) => ({ name })), url));
    if (segs[2] === '-' && segs[3] === 'pulls' && req.method === 'GET') {
      const open = pulls.filter((p) => p.repo === r.fullName).map((p) => ({
        number: String(p.number), state: 'open', title: p.title,
        head: { ref: `refs/heads/${p.head}` }, base: { ref: `refs/heads/${p.base}` },
      }));
      return send(200, paginate(open, url));
    }
    if (segs[2] === '-' && segs[3] === 'pulls' && req.method === 'POST') {
      const dup = pulls.find((p) => p.repo === r.fullName && p.head === body.head && p.base === body.base);
      if (dup) return send(409, { message: `pull request already exists for ${dup.number}` });
      const number = pulls.length + 1;
      pulls.push({ repo: r.fullName, number, ...body });
      return send(201, { number: String(number), title: body.title, head: { ref: `refs/heads/${body.head}` }, base: { ref: `refs/heads/${body.base}` } });
    }
    send(404, { message: `404 Not Found: ${req.method} ${url.pathname}` });

    function create(owner, opts) {
      const fullName = `${owner}/${opts.name}`;
      if (repos.has(fullName)) return send(409, { message: 'repository already exists' });
      const r = createRepo(fullName, opts.visibility !== 'public');
      if (emptyCreate) { emptyCreate = false; res.writeHead(201); return res.end(); }
      return send(201, repoJson(r));
    }
  }
});

server.listen(port, () => console.log(`[mock-cnb] on :${port}, repos under ${root}`));
