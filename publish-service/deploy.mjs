// Deploys the publish service to lamassu-web, or sets one of its secrets. See README.md.
//
//   LAMASSU_API_KEY=lam_… node publish-service/deploy.mjs                    deploy publish.js as a new version
//   LAMASSU_API_KEY=lam_… node publish-service/deploy.mjs secret GITHUB_TOKEN   set a secret, its value read from stdin
//
// LAMASSU_API is the platform's API if it is not https://api.lamassu-js.com.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVICE = 'publish';
const API = (process.env.LAMASSU_API || 'https://api.lamassu-js.com').replace(/\/+$/, '');
const key = process.env.LAMASSU_API_KEY;
if (!key) { console.error('Set LAMASSU_API_KEY to an API key of the account the service belongs to.'); process.exit(2); }

async function call(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method, headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
  });
  const out = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, out };
}
const must = (r, what) => { if (!r.ok) { console.error(`${what} failed: ${r.status} ${r.out.error ?? ''}${r.out.detail ? `\n${r.out.detail}` : ''}`); process.exit(1); } return r.out; };

const [command, name] = process.argv.slice(2);
if (command === 'secret') {
  if (!name) { console.error('Which secret? GITHUB_TOKEN, or TURNSTILE_SECRET.'); process.exit(2); }
  if (process.stdin.isTTY) console.error(`Paste the value of ${name}, then Enter and Ctrl-D:`);
  let value = '';
  for await (const chunk of process.stdin) value += chunk;
  value = value.trim();
  if (!value) { console.error('No value given.'); process.exit(2); }
  const { service } = must(await call('PUT', `/v1/services/${SERVICE}/secrets/${encodeURIComponent(name)}`, { value }), `Setting ${name}`);
  console.log(`Set. ${SERVICE} has: ${service.secrets.map((s) => s.name).join(', ')}`);
} else if (command === undefined) {
  const existing = await call('GET', `/v1/services/${SERVICE}`);
  if (existing.status === 404) must(await call('POST', '/v1/services', { name: SERVICE }), 'Creating the service');
  else must(existing, 'Reading the service');
  const source = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), 'publish.js'), 'utf8');
  const deployed = must(await call('POST', `/v1/services/${SERVICE}/versions`, { files: { [`${SERVICE}.js`]: source } }), 'Deploying');
  // The app calls it from a browser with no token, so it has to be public.
  const { service } = must(await call('PATCH', `/v1/services/${SERVICE}`, { visibility: 'public' }), 'Making it public');
  console.log(`Deployed version ${deployed.version}: ${service.url}`);
  const wanted = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), 'grant.json'), 'utf8'));
  if (JSON.stringify(service.grant) !== JSON.stringify(wanted)) console.log('Its grant is not the one in grant.json: until the platform\'s operator sets that, it cannot reach GitHub. See README.md.');
  if (!service.secrets.some((s) => s.name === 'GITHUB_TOKEN')) console.log('It has no GITHUB_TOKEN: set it with `node publish-service/deploy.mjs secret GITHUB_TOKEN`.');
} else {
  console.error('Usage: deploy.mjs [secret <NAME>]');
  process.exit(2);
}
