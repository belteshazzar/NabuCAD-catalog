/**
 * NabuCAD publish service: a package submitted by the app's Share dialog becomes a pull request on the
 * catalogue repository. See README.md. Runs on lamassu-web as the service `publish`; it is written in the
 * subset of JavaScript that engine runs (no classes, no typed arrays, no instanceof). Bytes are base64 there.
 *
 * POST { manifest, files: { "<path>": "<base64>" }, turnstile? }  ->  { pullRequest: "<url>" }
 */
import { fetch, kv, secrets, env, now, log, crypto, base64 } from 'lamassu:platform';

const CATALOG_REPO = 'belteshazzar/NabuCAD-catalog'; // where pull requests are opened
const FORK_REPO = 'nabu-bot/NabuCAD-catalog'; // the bot's fork that branches are pushed to
const ALLOWED_ORIGIN = 'https://belteshazzar.github.io';
const MAX_BYTES = 3 * 1024 * 1024; // of files, before base64
const MAX_FILES = 64;
const PER_HOUR = 5; // submissions per address
const AT_ONCE = 4; // uploads to GitHub in flight; it asks clients not to send many changes at the same time

// Only a test sets these: a tenant's service on lamassu-web has no env, so production gets the real hosts.
const GITHUB_API = env.get('GITHUB_API') || 'https://api.github.com';
const TURNSTILE_VERIFY = env.get('TURNSTILE_VERIFY') || 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

const LICENSES = ['CC0-1.0', 'MIT', 'CC-BY-4.0'];
const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;
const SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9 ._()+-]*$/;
const BASE64_RE = /^[A-Za-z0-9+\/]*={0,2}$/;
const MANIFEST = 'manifest.json';
const THUMB = 'thumb.png';
const PREVIEW = 'preview.png';

const CORS = {
  'access-control-allow-origin': ALLOWED_ORIGIN,
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age': '7200',
  vary: 'origin',
};
const json = (status, body) => ({ status, headers: { ...CORS, 'content-type': 'application/json', 'cache-control': 'no-store' }, body: JSON.stringify(body) });

/** An error whose message is for the person submitting. */
function refuse(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

export default async function publish(req) {
  if (req.method === 'OPTIONS') return { status: 204, headers: CORS };
  if (req.method !== 'POST') return json(405, { error: 'POST a package' });
  try {
    const ip = clientAddress(req);
    if (!(await allow(ip))) return json(429, { error: 'Too many submissions from this address; try again in an hour.' });

    let body;
    try { body = JSON.parse(req.body); } catch (e) { throw refuse(400, 'the submission could not be read'); }
    if (!body || typeof body !== 'object') throw refuse(400, 'the submission could not be read');
    const manifest = cleanManifest(body.manifest);
    const files = cleanFiles(body.files, manifest);

    const turnstileSecret = await secrets.get('TURNSTILE_SECRET');
    if (turnstileSecret && !(await verifyTurnstile(turnstileSecret, body.turnstile, ip))) throw refuse(400, 'Captcha check failed; please try again.');

    const token = await secrets.get('GITHUB_TOKEN');
    if (!token) throw refuse(503, 'sharing is not set up on this server');
    const url = await openPullRequest(token, manifest, files);
    log('opened', url, 'for', manifest.name + '@' + manifest.version, 'files', files.length);
    return json(200, { pullRequest: url });
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) log('failed', status, err.message);
    return json(status, { error: status === 400 || status === 429 ? err.message : `Publishing failed: ${err.message}` });
  }
}

/**
 * The address that connected to the platform's front door: the last one in x-forwarded-for, which the
 * front door adds itself. The ones before it are whatever the sender wrote.
 */
function clientAddress(req) {
  const list = String(req.headers['x-forwarded-for'] || '').split(',');
  return list[list.length - 1].trim().slice(0, 64) || 'unknown';
}

/** PER_HOUR submissions per address, counted from the first of them. */
async function allow(ip) {
  const key = `rate:${ip}`;
  const at = now();
  let seen = null;
  try { seen = JSON.parse(await kv.get(key)); } catch (e) { seen = null; }
  if (!seen || !(seen.until > at)) seen = { count: 0, until: at + 3600000 };
  if (seen.count >= PER_HOUR) return false;
  seen.count += 1;
  await kv.put(key, seen, { ttlMs: seen.until - at });
  return true;
}

/** The manifest rebuilt from the fields the catalogue knows, or a 400 saying what is wrong with it. */
function cleanManifest(m) {
  if (!m || typeof m !== 'object' || Array.isArray(m)) throw refuse(400, 'manifest missing');
  const text = (v) => (typeof v === 'string' ? v.trim() : '');
  const e = [];
  const out = {
    name: text(m.name), version: text(m.version), title: text(m.title), description: text(m.description), author: text(m.author),
    license: m.license, tags: m.tags, module: text(m.module), exports: m.exports, apiVersion: m.apiVersion,
  };
  if (!NAME_RE.test(out.name) || out.name.length < 2) e.push('name must be 2–48 lowercase letters, digits and hyphens');
  if (!/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(out.version)) e.push('version must be semver like 1.0.0');
  if (out.title.length < 3 || out.title.length > 80) e.push('title must be 3–80 characters');
  if (out.description.length < 10 || out.description.length > 500) e.push('description must be 10–500 characters');
  if (out.author.length < 1 || out.author.length > 80) e.push('author is required');
  if (!LICENSES.includes(out.license)) e.push('license not allowed');
  if (!Array.isArray(out.tags) || out.tags.length > 10 || out.tags.some((t) => typeof t !== 'string' || !/^[a-z0-9-]{1,24}$/.test(t))) e.push('bad tags');
  if (!/\.(js|mjs)$/.test(out.module) || out.module === 'main.js' || !safePath(out.module)) e.push('module must be a .js file other than main.js');
  if (!Array.isArray(out.exports) || !out.exports.length || out.exports.length > 50 || out.exports.some((x) => typeof x !== 'string' || !/^[A-Za-z_$][\w$]{0,63}$/.test(x))) e.push('exports missing');
  if (out.apiVersion !== 1) e.push('apiVersion must be 1');
  if (e.length) throw refuse(400, e.join('; '));
  return out;
}

/** A relative path of plain names: nothing hidden, nothing that climbs out of the package's folder. */
function safePath(path) {
  if (typeof path !== 'string' || !path || path.length > 120) return false;
  const parts = path.split('/');
  return parts.length <= 4 && parts.every((p) => SEGMENT_RE.test(p) && !p.endsWith('.') && !p.endsWith(' '));
}

/**
 * The files to commit, as [{ path, content (base64) }] in path order: every file of the package, the
 * manifest as this service wrote it, and the app's render as preview.png so the pull request can show it
 * (CI renders the catalogue thumbnail itself).
 */
function cleanFiles(given, manifest) {
  if (!given || typeof given !== 'object' || Array.isArray(given)) throw refuse(400, 'package files missing');
  const names = Object.keys(given);
  if (names.length > MAX_FILES) throw refuse(400, `a package has at most ${MAX_FILES} files`);
  const out = {};
  let bytes = 0;
  for (const name of names) {
    const content = given[name];
    if (!safePath(name)) throw refuse(400, `"${name.slice(0, 60)}" is not a file name a package can have`);
    if (typeof content !== 'string' || content.length % 4 !== 0 || !BASE64_RE.test(content)) throw refuse(400, `${name} could not be read`);
    bytes += content.length / 4 * 3;
    if (bytes > MAX_BYTES) throw refuse(400, `package is larger than ${Math.round(MAX_BYTES / 1048576)} MB`);
    if (name !== MANIFEST) out[name] = content;
  }
  if (!Object.hasOwn(out, 'main.js')) throw refuse(400, 'package has no main.js');
  if (!Object.hasOwn(out, manifest.module)) throw refuse(400, `module "${manifest.module}" is not in the package`);
  if (Object.hasOwn(out, THUMB)) { out[PREVIEW] = out[THUMB]; delete out[THUMB]; }
  out[MANIFEST] = base64.encode(JSON.stringify(manifest, null, 2) + '\n');
  return Object.keys(out).sort().map((path) => ({ path, content: out[path] }));
}

async function verifyTurnstile(secret, token, ip) {
  if (typeof token !== 'string' || !token || token.length > 4096) return false;
  const form = `secret=${encodeURIComponent(secret)}&response=${encodeURIComponent(token)}${ip === 'unknown' ? '' : `&remoteip=${encodeURIComponent(ip)}`}`;
  const res = await fetch(TURNSTILE_VERIFY, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form });
  try { return res.ok && res.json().success === true; } catch (e) { return false; }
}

/** One call to GitHub's REST API with the bot's token. */
async function github(token, method, path, body) {
  let res;
  try {
    res = await fetch(`${GITHUB_API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28',
        'user-agent': 'nabucad-publish', 'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    throw refuse(502, `GitHub did not answer (${e.message})`);
  }
  if (!res.ok) {
    const err = refuse(502, `GitHub ${path}: ${res.status} ${res.text().slice(0, 200)}`);
    err.github = res.status;
    throw err;
  }
  return res.status === 204 ? null : res.json();
}

/** Run `work` over `items`, AT_ONCE at a time, keeping their order. */
async function eachLimited(items, work) {
  const out = [];
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await work(items[i]);
    }
  };
  const lanes = [];
  for (let i = 0; i < AT_ONCE && i < items.length; i++) lanes.push(lane());
  await Promise.all(lanes);
  return out;
}

/**
 * One commit on a new branch of the bot's fork, then the pull request. The branch is made last, when the
 * commit exists, so a failure before that leaves nothing on the fork to clean up.
 */
async function openPullRequest(token, manifest, files) {
  const dir = `shapes/${manifest.name}`;
  const head = (await github(token, 'GET', `/repos/${CATALOG_REPO}/git/ref/heads/main`)).object.sha;
  const baseTree = (await github(token, 'GET', `/repos/${CATALOG_REPO}/git/commits/${head}`)).tree.sha;

  const blobs = await eachLimited(files, (f) => github(token, 'POST', `/repos/${FORK_REPO}/git/blobs`, { content: f.content, encoding: 'base64' }));
  const tree = await github(token, 'POST', `/repos/${FORK_REPO}/git/trees`, {
    base_tree: baseTree,
    tree: files.map((f, i) => ({ path: `${dir}/${f.path}`, mode: '100644', type: 'blob', sha: blobs[i].sha })),
  });
  const commit = await github(token, 'POST', `/repos/${FORK_REPO}/git/commits`, {
    message: `Add ${manifest.name}@${manifest.version}: ${manifest.title}`, tree: tree.sha, parents: [head],
  });
  const branch = `share/${manifest.name}-${crypto.randomUUID().slice(0, 8)}`;
  await github(token, 'POST', `/repos/${FORK_REPO}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.sha });

  const forkOwner = FORK_REPO.split('/')[0];
  const hasPreview = files.some((f) => f.path === PREVIEW);
  const preview = hasPreview ? `![${manifest.title}](https://raw.githubusercontent.com/${FORK_REPO}/${branch}/${dir}/${PREVIEW})\n\n` : '';
  try {
    const pr = await github(token, 'POST', `/repos/${CATALOG_REPO}/pulls`, {
      title: `Share: ${manifest.title} (${manifest.name}@${manifest.version})`,
      head: `${forkOwner}:${branch}`, base: 'main',
      body: `${preview}${manifest.description}\n\n| | |\n|---|---|\n| Author | ${manifest.author} |\n| License | ${manifest.license} |\n| Tags | ${manifest.tags.join(', ') || '—'} |\n| Module | \`${manifest.module}\` exporting \`${manifest.exports.join('`, `')}\` |\n\nSubmitted from the NabuCAD app. The preview is the author's render; the *Validate packages* check rebuilds the package and the catalogue renders its own thumbnail on merge.`,
      maintainer_can_modify: true,
    });
    return pr.html_url;
  } catch (err) {
    // Don't leave an orphan branch on the fork when the pull request could not be opened.
    try { await github(token, 'DELETE', `/repos/${FORK_REPO}/git/refs/heads/${branch}`); } catch (e) { log('branch left behind', branch, e.message); }
    if (err.github === 403) throw refuse(502, `${err.message}. The bot token must be a classic token with the public_repo scope: fine-grained tokens cannot open pull requests on repositories the bot does not own.`);
    throw err;
  }
}
