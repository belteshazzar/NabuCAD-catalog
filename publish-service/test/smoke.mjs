// Runs the publish service on the real lamassu engine (`lamassu-web-ctl dev`) against a stand-in for
// GitHub and Turnstile. Needs no account and no network. Usage: node publish-service/test/smoke.mjs
// The engine's CLI is found at $LAMASSU_CTL, or in a lamassu-web checkout beside this repository.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const script = resolve(here, '../publish.js');
const CTL = process.env.LAMASSU_CTL || resolve(here, '../../../lamassu-web/target/debug/lamassu-web-ctl');
if (!existsSync(CTL)) {
  console.error(`lamassu-web-ctl not found at ${CTL}. Build it (cargo build -p lamassu-web-ctl in lamassu-web) or set LAMASSU_CTL.`);
  process.exit(2);
}
/** What the service is granted in production (README.md), so the test runs under the same limits. */
const GRANT = JSON.parse(readFileSync(resolve(here, '../grant.json'), 'utf8'));
const TOKEN = 'ghp_stand_in_token';
const ORIGIN = 'https://belteshazzar.github.io';
const HEAD = 'a'.repeat(40), BASE_TREE = 'b'.repeat(40);

// ---- a stand-in for api.github.com and Turnstile's siteverify ----
const gh = { blobs: new Map(), trees: new Map(), commits: new Map(), refs: new Map(), pulls: [], calls: [], refusePulls: false, atOnce: 0, mostAtOnce: 0 };
let shas = 0;
const sha = () => (++shas).toString(16).padStart(40, '0');
const upstream = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString('utf8');
  const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(body === undefined ? '' : JSON.stringify(body)); };
  if (req.url === '/siteverify') {
    const form = new URLSearchParams(text);
    return send(200, { success: form.get('secret') === 'turnstile-secret' && form.get('response') === 'good-token' && form.get('remoteip') === '7.7.7.7' });
  }
  gh.calls.push(`${req.method} ${req.url}`);
  if (req.headers.authorization !== `Bearer ${TOKEN}` || req.headers['user-agent'] !== 'nabucad-publish') return send(401, { message: 'Bad credentials' });
  const body = text ? JSON.parse(text) : null;
  const route = `${req.method} ${req.url}`;
  const fork = '/repos/nabu-bot/NabuCAD-catalog', main = '/repos/belteshazzar/NabuCAD-catalog';
  if (route === `GET ${main}/git/ref/heads/main`) return send(200, { ref: 'refs/heads/main', object: { type: 'commit', sha: HEAD } });
  if (route === `GET ${main}/git/commits/${HEAD}`) return send(200, { sha: HEAD, tree: { sha: BASE_TREE } });
  if (route === `POST ${fork}/git/blobs`) {
    gh.mostAtOnce = Math.max(gh.mostAtOnce, ++gh.atOnce);
    await new Promise((r) => setTimeout(r, 15));
    gh.atOnce--;
    if (body.encoding !== 'base64') return send(422, { message: 'encoding' });
    const id = sha(); gh.blobs.set(id, Buffer.from(body.content, 'base64'));
    return send(201, { sha: id });
  }
  if (route === `POST ${fork}/git/trees`) {
    if (body.base_tree !== BASE_TREE || body.tree.some((e) => e.mode !== '100644' || e.type !== 'blob' || !gh.blobs.has(e.sha))) return send(422, { message: 'bad tree' });
    const id = sha(); gh.trees.set(id, body.tree);
    return send(201, { sha: id });
  }
  if (route === `POST ${fork}/git/commits`) {
    if (!gh.trees.has(body.tree) || body.parents.length !== 1 || body.parents[0] !== HEAD) return send(422, { message: 'bad commit' });
    const id = sha(); gh.commits.set(id, body);
    return send(201, { sha: id });
  }
  if (route === `POST ${fork}/git/refs`) {
    if (!gh.commits.has(body.sha) || !body.ref.startsWith('refs/heads/share/')) return send(422, { message: 'bad ref' });
    gh.refs.set(body.ref, body.sha);
    return send(201, { ref: body.ref });
  }
  if (req.method === 'DELETE' && req.url.startsWith(`${fork}/git/refs/heads/`)) {
    return gh.refs.delete(`refs/${req.url.slice(`${fork}/git/refs/`.length)}`) ? send(204) : send(422, { message: 'Reference does not exist' });
  }
  if (route === `POST ${main}/pulls`) {
    if (gh.refusePulls) return send(403, { message: 'Resource not accessible by personal access token' });
    const [owner, branch] = body.head.split(':');
    if (owner !== 'nabu-bot' || !gh.refs.has(`refs/heads/${branch}`) || body.base !== 'main') return send(422, { message: 'bad head' });
    gh.pulls.push({ ...body, branch });
    return send(201, { html_url: `https://github.com/belteshazzar/NabuCAD-catalog/pull/${gh.pulls.length}` });
  }
  return send(404, { message: `Not Found: ${route}` });
});
await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;

// ---- the service, on the engine ----
const tmp = mkdtempSync(join(tmpdir(), 'nabucad-publish-'));
const running = [];
async function start(secrets) {
  const policy = join(tmp, `policy-${running.length}.json`), secretsFile = join(tmp, `secrets-${running.length}.json`);
  writeFileSync(policy, JSON.stringify({
    // The grant, plus what only a test needs: the stand-in is on loopback, and is where the "APIs" are.
    egress: { allow: ['127.0.0.1'], allow_private: true },
    limits: GRANT.limits,
    env: { GITHUB_API: upstreamUrl, TURNSTILE_VERIFY: `${upstreamUrl}/siteverify` },
  }));
  writeFileSync(secretsFile, JSON.stringify({ publish: secrets }));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(CTL, ['dev', script, '--port', String(port), '--workers', '2', '--policy', policy, '--secrets', secretsFile], { stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  running.push(child);
  const url = `http://127.0.0.1:${port}/publish`;
  for (let i = 0; ; i++) {
    if (child.exitCode !== null || i > 100) throw new Error(`the service did not start:\n${logs}`);
    try { if ((await fetch(`http://127.0.0.1:${port}/_lamassu/healthz`)).ok) break; } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  let address = 0;
  /** A submission from a fresh address each time, unless one is given. */
  const submit = async (body, { ip = `10.1.${Math.floor(address / 250)}.${address++ % 250 + 1}`, raw = null } = {}) => {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forwarded-for': ip }, body: raw ?? JSON.stringify(body) });
    return { status: res.status, headers: res.headers, body: await res.json().catch(() => ({})) };
  };
  return { url, submit, logs: () => logs };
}

const b64 = (v) => Buffer.from(v).toString('base64');
const MANIFEST = {
  name: 'wall-hook', version: '1.2.0', title: 'Wall hook — crochet à vis 🪝', description: 'A hook for a wall, with two screw holes.', author: 'Dana Ünal',
  license: 'CC0-1.0', tags: ['hook', 'wall'], module: 'hook.js', exports: ['hook', 'plate'], apiVersion: 1,
};
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 255, 128, 7]);
const FILES = {
  'main.js': b64("import { hook } from './hook.js';\nreturn hook();\n"),
  'hook.js': b64('export function hook() { return box(10, 10, 10); } // größe\n'),
  'parts/plate.js': b64('export const plate = 1;\n'),
  'thumb.png': b64(PNG),
  'manifest.json': b64('{"name":"something-else"}'),
};
const submission = (over = {}, files = FILES) => ({ manifest: { ...MANIFEST, ...over }, files });

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`ok    ${name}`); } catch (err) { failed++; console.log(`FAIL  ${name}\n      ${String(err.stack ?? err).split('\n').join('\n      ')}`); }
}

try {
  const svc = await start({ GITHUB_TOKEN: TOKEN });

  await check('answers a preflight and refuses what is not a POST', async () => {
    const pre = await fetch(svc.url, { method: 'OPTIONS', headers: { origin: ORIGIN, 'access-control-request-method': 'POST' } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), ORIGIN);
    assert.match(pre.headers.get('access-control-allow-headers'), /content-type/);
    const get = await fetch(svc.url);
    assert.equal(get.status, 405);
    assert.equal(get.headers.get('access-control-allow-origin'), ORIGIN);
  });

  await check('a package becomes one commit on a branch of the fork and a pull request', async () => {
    const out = await svc.submit(submission());
    assert.deepEqual([out.status, out.body], [200, { pullRequest: 'https://github.com/belteshazzar/NabuCAD-catalog/pull/1' }]);
    assert.equal(out.headers.get('access-control-allow-origin'), ORIGIN);
    const pr = gh.pulls[0];
    assert.match(pr.branch, /^share\/wall-hook-[0-9a-f]{8}$/);
    assert.equal(pr.title, `Share: ${MANIFEST.title} (wall-hook@1.2.0)`);
    assert.ok(pr.body.startsWith(`![${MANIFEST.title}](https://raw.githubusercontent.com/nabu-bot/NabuCAD-catalog/${pr.branch}/shapes/wall-hook/preview.png)`));
    assert.match(pr.body, /\| Author \| Dana Ünal \|/);
    assert.match(pr.body, /`hook\.js` exporting `hook`, `plate`/);
    assert.equal(pr.maintainer_can_modify, true);

    const commit = gh.commits.get(gh.refs.get(`refs/heads/${pr.branch}`));
    assert.equal(commit.message, `Add wall-hook@1.2.0: ${MANIFEST.title}`);
    const tree = Object.fromEntries(gh.trees.get(commit.tree).map((e) => [e.path, gh.blobs.get(e.sha)]));
    assert.deepEqual(Object.keys(tree).sort(), ['hook.js', 'main.js', 'manifest.json', 'parts/plate.js', 'preview.png'].map((f) => `shapes/wall-hook/${f}`));
    assert.equal(tree['shapes/wall-hook/hook.js'].toString(), 'export function hook() { return box(10, 10, 10); } // größe\n');
    assert.ok(tree['shapes/wall-hook/preview.png'].equals(PNG), 'the render arrives byte for byte');
    // The manifest is the one this service wrote from the fields it checked, not the file that was sent.
    assert.equal(tree['shapes/wall-hook/manifest.json'].toString(), JSON.stringify(MANIFEST, null, 2) + '\n');
  });

  await check('the manifest keeps only the fields the catalogue knows', async () => {
    const out = await svc.submit(submission({ name: 'extra-fields', homepage: 'https://example.com', title: '  Padded title  ' }));
    assert.equal(out.status, 200);
    const pr = gh.pulls.at(-1);
    const tree = gh.trees.get(gh.commits.get(gh.refs.get(`refs/heads/${pr.branch}`)).tree);
    const manifest = JSON.parse(gh.blobs.get(tree.find((e) => e.path.endsWith('/manifest.json')).sha).toString());
    assert.deepEqual(manifest, { ...MANIFEST, name: 'extra-fields', title: 'Padded title' });
  });

  await check('refuses a submission that is not a package, and says why', async () => {
    const before = gh.calls.length;
    const cases = [
      [submission({ name: 'Bad Name' }), /name must be/],
      [submission({ version: '1.0' }), /version must be semver/],
      [submission({ license: 'GPL-3.0' }), /license not allowed/],
      [submission({ module: 'main.js' }), /module must be/],
      [submission({ module: 'missing.js' }), /module "missing\.js" is not in the package/],
      [submission({ tags: ['Nope!'] }), /bad tags/],
      [submission({ exports: [] }), /exports missing/],
      [submission({ apiVersion: 2 }), /apiVersion must be 1/],
      [{ files: FILES }, /manifest missing/],
      [{ manifest: MANIFEST }, /package files missing/],
      [submission({}, { 'hook.js': FILES['hook.js'] }), /package has no main\.js/],
      [submission({}, { ...FILES, '../../.github/workflows/x.yml': b64('x') }), /is not a file name a package can have/],
      [submission({}, { ...FILES, '.hidden': b64('x') }), /is not a file name/],
      [submission({}, { ...FILES, '/etc/passwd': b64('x') }), /is not a file name/],
      [submission({}, { ...FILES, 'a/b/c/d/e.js': b64('x') }), /is not a file name/],
      [submission({}, { ...FILES, 'notes.txt': 'not base64!' }), /notes\.txt could not be read/],
      [submission({}, { ...FILES, 'notes.txt': 'abc' }), /notes\.txt could not be read/],
      [submission({}, { ...FILES, 'big.stl': b64(Buffer.alloc(3 * 1024 * 1024 + 1)) }), /package is larger than 3 MB/],
      [submission({}, Object.fromEntries([...Object.entries(FILES), ...Array.from({ length: 64 }, (_, i) => [`f${i}.js`, b64('x')])])), /at most 64 files/],
    ];
    for (const [body, why] of cases) {
      const out = await svc.submit(body);
      assert.equal(out.status, 400, JSON.stringify(out.body));
      assert.match(out.body.error, why);
    }
    const junk = await svc.submit(null, { raw: '{"manifest":' });
    assert.deepEqual([junk.status, junk.body.error], [400, 'the submission could not be read']);
    assert.equal(gh.calls.length, before, 'nothing refused reached GitHub');
  });

  await check('takes a package of the largest size, uploading a few files at a time', async () => {
    gh.mostAtOnce = 0;
    const files = { ...FILES };
    for (let i = 0; i < 12; i++) files[`meshes/part-${i}.stl`] = b64(Buffer.alloc(Math.floor((3 * 1024 * 1024 - 4096) / 12), i + 1));
    const started = Date.now();
    const out = await svc.submit(submission({ name: 'big-one' }, files));
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.ok(gh.mostAtOnce > 1 && gh.mostAtOnce <= 4, `uploads at once: ${gh.mostAtOnce}`);
    console.log(`      (${Math.round(JSON.stringify(submission({}, files)).length / 1024)} KiB body, ${Date.now() - started} ms)`);
  });

  await check('removes the branch when the pull request is refused, and explains a 403', async () => {
    gh.refusePulls = true;
    const pulls = gh.pulls.length, refs = gh.refs.size;
    const out = await svc.submit(submission({ name: 'refused' }));
    gh.refusePulls = false;
    assert.equal(out.status, 502);
    assert.match(out.body.error, /^Publishing failed: GitHub .*403.*classic token with the public_repo scope/);
    assert.equal(gh.pulls.length, pulls);
    assert.equal(gh.refs.size, refs, 'no branch is left on the fork');
    assert.ok(!out.body.error.includes(TOKEN));
  });

  await check('allows five submissions an hour from one address, whatever the sender claims', async () => {
    const from = (claimed) => ({ ip: `${claimed}, 203.0.113.9` });
    for (let i = 0; i < 5; i++) assert.equal((await svc.submit(submission({ name: 'Bad Name' }), from(`1.1.1.${i}`))).status, 400);
    const sixth = await svc.submit(submission(), from('8.8.8.8'));
    assert.equal(sixth.status, 429);
    assert.match(sixth.body.error, /Too many submissions/);
    // Another address is not held to it.
    assert.equal((await svc.submit(submission({ name: 'Bad Name' }), { ip: '203.0.113.10' })).status, 400);
  });

  await check('says nothing of the token or the conversation with GitHub in its log', async () => {
    assert.ok(!svc.logs().includes(TOKEN));
    assert.match(svc.logs(), /opened https:\/\/github\.com\/belteshazzar\/NabuCAD-catalog\/pull\/1 for wall-hook@1\.2\.0/);
  });

  const guarded = await start({ GITHUB_TOKEN: TOKEN, TURNSTILE_SECRET: 'turnstile-secret' });
  await check('with a Turnstile secret, wants a token that checks out', async () => {
    const pulls = gh.pulls.length;
    const none = await guarded.submit(submission(), { ip: '7.7.7.7' });
    assert.deepEqual([none.status, none.body.error], [400, 'Captcha check failed; please try again.']);
    assert.equal((await guarded.submit({ ...submission(), turnstile: 'bad-token' }, { ip: '7.7.7.7' })).status, 400);
    assert.equal(gh.pulls.length, pulls);
    const good = await guarded.submit({ ...submission({ name: 'checked' }), turnstile: 'good-token' }, { ip: '7.7.7.7' });
    assert.equal(good.status, 200, JSON.stringify(good.body));
  });

  const unset = await start({});
  await check('without the bot token, says sharing is not set up', async () => {
    const out = await unset.submit(submission());
    assert.deepEqual([out.status, out.body.error], [503, 'Publishing failed: sharing is not set up on this server']);
  });
} finally {
  for (const child of running) child.kill();
  upstream.close();
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
