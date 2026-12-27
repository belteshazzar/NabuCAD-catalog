# Publish service

Turns a package submitted by the app's **Share…** dialog into a pull request on the catalogue repository. It runs on [lamassu-web](https://github.com/belteshazzar/lamassu-web) as the service `publish`, and replaces the Cloudflare Worker in `publish-worker/`, which stays deployed until the app has moved over. No user accounts: every submission is a pull request that a maintainer reviews, and CI validates it like any other.

## Flow

1. The app POSTs JSON: `{ "manifest": {…}, "files": { "<path>": "<base64>" }, "turnstile": "<token, optional>" }`. `files` is every file of the project plus the app's render as `thumb.png`. It is not a zip: the engine the service runs on has no way to open one, and GitHub takes file contents as base64 anyway.
2. The service counts the submission against its sender's address (5 an hour), checks the manifest, the file names and sizes (3 MB of files at most) and the Turnstile token if a secret is set. Then, with the bot's token:
   - uploads the files to the bot's fork and makes one commit of `shapes/<name>/…` on top of the catalogue's `main`: every file of the package, `manifest.json` written by the service from the fields it checked, and the render as `preview.png`,
   - creates the branch `share/<name>-<short id>` on the fork at that commit,
   - opens a pull request against the catalogue with the description from the manifest. If that fails, the branch is removed.
3. It answers `{ "pullRequest": "https://github.com/.../pull/123" }`, which the app shows. Errors are `{ "error": "…" }`.

The repositories, the allowed origin and the limits are constants at the top of `publish.js`.

## What it needs from the platform

A script on lamassu-web starts with no outbound HTTP and one second per request. This one needs more, which the platform's operator grants by name. The grant is `grant.json`:

| | | Why |
|---|---|---|
| `egress.allow` | `api.github.com`, `challenges.cloudflare.com` | the pull request; the captcha check |
| `limits.deadline_ms` | 30 s | several calls to GitHub, one after another |
| `limits.max_request_body` | 6 MiB | a 3 MB package is about 4 MB as base64 |
| `limits.fuel` | 100 million | checking and re-encoding a package that size (it fails at the default 5 million and passes at 50) |

And two secrets, set by the service's owner and never readable again:

- `GITHUB_TOKEN`: a **classic** personal access token of the bot account with only the `public_repo` scope. Fine-grained tokens can be scoped only to repositories the bot owns, so they can push to the fork but GitHub refuses the final "create pull request" call on the catalogue with a 403.
- `TURNSTILE_SECRET` (optional): a Cloudflare Turnstile secret, pairing with `TURNSTILE_SITE_KEY` in the app. Unset, there is no captcha.

The bot account needs a fork of the catalogue (`FORK_REPO`). Pull requests from the fork keep the bot token away from the main repository: it can only ever push to its own fork.

## Deploy

With an API key of the lamassu-web account that owns the service:

```sh
export LAMASSU_API_KEY=lam_…
node publish-service/deploy.mjs                        # creates `publish` if needed, deploys publish.js, makes it public
node publish-service/deploy.mjs secret GITHUB_TOKEN    # the value is read from stdin, not from the command line
```

The grant is the operator's to give, on the control plane's ops console (`<tenant>` is the account's id, the first label of the service's address):

```sh
curl -X PUT http://127.0.0.1:9803/api/tenants/<tenant>/services/publish/grant \
  -H "authorization: Bearer $LAMASSU_INTERNAL_TOKEN" -H 'content-type: application/json' \
  -d "{\"grant\": $(cat publish-service/grant.json)}"
```

Neither the grant nor a secret needs a redeploy: the running service has them within about ten seconds. `deploy.mjs` says so if either is still missing.

Then, in the app's `src/config.js`, set `PUBLISH_URL` to the service's address (`https://<tenant>.lamassu-js.com/publish`) and `PUBLISH_FORMAT` to `'json'`, and deploy the app. Keep the old worker until copies of the app from before that have gone.

To change the service, edit `publish.js` and run `deploy.mjs` again: each deploy is a new version, and the platform's console can make an older one current.

## Test

```sh
npm run publish:test
```

runs `publish.js` on the real engine (`lamassu-web-ctl dev`) under the limits in `grant.json`, against a stand-in for GitHub and Turnstile. It needs a built `lamassu-web-ctl`: in a lamassu-web checkout beside this repository (`cargo build -p lamassu-web-ctl`), or at `$LAMASSU_CTL`. It needs no account and no network. It does not prove GitHub accepts the calls: watch the first real share.

The service is written in the subset of JavaScript the engine runs: no classes, no `instanceof`, no typed arrays. Bytes are base64 there (`base64` from `lamassu:platform`).
