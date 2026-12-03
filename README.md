# Pnyx

Live: https://pnyx.adekunle.space

What changes if a GovDAO proposal passes (`gno.land/r/gov/dao` on the
Onyx testnet), delivered on Telegram and archived on chain so anyone can
check it. Built for the Gnome Tavern hackathon. The proposals are already
written in simple English, so the digest does not reword them: it says
what the proposal would change, and it follows the votes. The aim is to
increase participation in GovDAO: plain-English digests lower
the barrier to following proposals, and the on-chain forum makes
discussion itself worth doing, with tips rewarding good analysis.

GovDAO proposals have no deadline field: they stay open until accepted or
denied. So the digest triggers on new proposals, status changes
(accepted/denied), and vote movement that matters, not on deadlines.

## How it works

```
GovDAO pages (gnoweb Render HTML)
        |
        v
worker/ -- GitHub Actions, every 10 minutes, one poll (--once)
        |   - new proposal / status change / vote movement that
        |     matters (leader flip, margin move of 10+ points,
        |     first votes, proposal became close) -> digest.
        |     Smaller moves are recorded silently, so one new vote
        |     on a 100-0 proposal does not ping everyone.
        |   - what-changes summary via Groq, or extractive fallback
        |     with no key (the proposal's own words + executor)
        |   - state (last-seen proposals) in Upstash Redis, so the
        |     fresh runner each time still knows what it has seen
        +-- sends the digest on Telegram (bot + subscribers)
        +-- archives text + SHA-256 hash in the realm (ArchiveDigest),
        |   skipped with a clear log line until the realm is deployed
        +-- commits web/public/digests.json (past digests for the site)
        |
        v
bot/    -- Telegram bot, two ways to run:
           webhook on Vercel (web/api/telegram.js, the hosted path)
           or long-polling locally (bot/index.js)
           Commands: /subscribe, /unsubscribe, /proposals,
           /proposal <id> with a vote link to the gnoweb page
        |
        v
web/    -- static explainer (Vercel free tier): live proposals via
           the /api/proposals proxy, past digests from digests.json
        |
        v
realm/  -- Gno realm: subscription registry + verifiable digest
           archive. Deployed from the Gno Playground with Adena.
        |
        v
store   -- Upstash Redis (free tier) via web/api/store.js: the
           subscriber list and the worker state, shared by the
           webhook, the bot and the worker.
```

## Layout

- `realm/` - the Gno realm: subscription registry plus a verifiable
  digest archive. Each digest stores its text and its SHA-256 hex hash,
  so anyone can recompute the hash off chain and check the stored text.
- `worker/` - Node worker (no dependencies, no build step). Polls the
  GovDAO pages, diffs, summarises, sends, archives. Runs on GitHub
  Actions every 10 minutes (`.github/workflows/worker.yml`).
- `bot/` - Telegram bot (Node, no dependencies). Long-polls getUpdates
  for local runs; the hosted path is the Vercel webhook
  (`web/api/telegram.js`). The commands live in `web/api/commands.js`
  and are shared by both.
- `web/` - static web explainer. `index.html` + `public/app.js` +
  `public/proposal.html` + `api/proposals.js` (Vercel serverless
  proxy) + `api/telegram.js` (Telegram webhook) + `api/store.js`
  (Upstash subscriber + state store) + `api/commands.js` (shared bot
  commands) + `api/govdao.js` (a parser copy, mirroring
  `worker/govdao.js`, since Vercel deploys `web/` alone).
  `public/digests.json` is written by the worker (committed back by
  the Actions run).
- `.github/workflows/worker.yml` - the scheduled worker: every 10
  minutes, one poll, then commits new digests. No Vercel cron is used:
  the free Hobby plan only allows cron once per day, which is too
  slow for a digest that follows live proposals.
- `logo/` - the project logo source file (1600x1600 PNG), copied to
  `web/public/logo.png` and used as the site logo and favicon.
- `docs/` - Gno reference docs fetched from the gnolang repo.

## Realm paths

The digest realm lives at
[gno.land/r/g1ymjfurwadae8aa50gewt3330d3gdert5c4up38/pnyx](https://latest.testnets.gno.land/r/g1ymjfurwadae8aa50gewt3330d3gdert5c4up38/pnyx) and the
forum realm at
[gno.land/r/g1ymjfurwadae8aa50gewt3330d3gdert5c4up38/pnyxforum](https://latest.testnets.gno.land/r/g1ymjfurwadae8aa50gewt3330d3gdert5c4up38/pnyxforum). Gno
requires the package name to match the last path element exactly, so
the paths carry the package names as-is. Realm sub-pages use the colon
form, e.g.
`https://latest.testnets.gno.land/r/g1ymjfurwadae8aa50gewt3330d3gdert5c4up38/pnyx:digests/0`
(a slash form 404s because gnoweb reads it as a longer package path).

## Forum: on-chain discussion (Pnyx Forum)

One comment thread per GovDAO proposal, in `realm/forum/` at
[gno.land/r/g1ymjfurwadae8aa50gewt3330d3gdert5c4up38/pnyxforum](https://latest.testnets.gno.land/r/g1ymjfurwadae8aa50gewt3330d3gdert5c4up38/pnyxforum). Posting costs exactly
0.25 GNOT (about 1 cent at the late-November 2026 GNOT price), which
stays locked in the realm forever and is tracked as burned; there is
no withdraw function. Anyone can tip a comment's author in full, with
no cut taken; tips must be at least 0.1 GNOT (about half a cent at the
late-November 2026 GNOT price), there is no maximum tip, and you cannot tip your own comment. A thread only opens
on a proposal that exists in the DAO. The post fee is an exact amount, so
underpaying and overpaying it both fail.

The site shows each proposal's thread under its votes, the worker
sends a short Telegram digest for each new comment, and the bot
answers `/discuss <id>`. All three read the forum realm's Render
pages and show a "not live yet" note until the realm is deployed.

## Realm: deploy from the Playground with Adena

The live realms were deployed with the dev key from the command line,
so they live under the dev address
`g1ymjfurwadae8aa50gewt3330d3gdert5c4up38` (see Realm paths above).
The steps below deploy your own copy from the Gno Playground with the
deployer's Adena wallet signing, so the deployer address (and the
realm path) is the Adena address for that copy.

1. Install Adena from https://www.adena.app/ and create a wallet.
   Write the seed phrase down somewhere safe and never share it.
2. Switch Adena to the Onyx testnet.
3. Fund the Adena address from the faucet: https://faucet.gno.land,
   paste the `g1...` address, pick Onyx, request 100 GNOT (free, one
   hCaptcha to solve). A deploy costs well under 1 GNOT.
4. Open https://play.gno.land, paste the files from `realm/`:
   `pnyx.gno` and `gnomod.toml`. Before deploying, edit
   `gnomod.toml` and replace the address in the `module` line with your
   deployer address (the file currently names the live deployment's
   dev address, because `gno test` needs a valid bech32 address there).
   The package name inside the `.gno` files stays `pnyx`. Deploy the
   forum realm the same way from `realm/forum/` (`pnyxforum.gno` and
   its `gnomod.toml`).
5. Deploy with Adena signing. The realm lands at
   `gno.land/r/<your deployer address>/pnyx`. The live deployment is
   at [gno.land/r/g1ymjfurwadae8aa50gewt3330d3gdert5c4up38/pnyx](https://latest.testnets.gno.land/r/g1ymjfurwadae8aa50gewt3330d3gdert5c4up38/pnyx).
6. Set `REALM_PATH` to that path in the worker's environment (below).
   The realm's archiver defaults to the worker key address
   `g1ymjfurwadae8aa50gewt3330d3gdert5c4up38`, so the worker can archive
   digests. The archiver role can move later with `SetArchiver`, called
   by the current archiver; it can be handed to another address
   without redeploying. On the live deployment it has been handed to
   the Adena address `g1xtwrgm3tf2kersc4dyfg79qdnma9h2j6gqmx9c`.

## Worker

```sh
cd worker
REALM_PATH=gno.land/r/g1ymjfurwadae8aa50gewt3330d3gdert5c4up38/pnyx \
GROQ_API_KEY=<key> \
TELEGRAM_BOT_TOKEN=<token> \
TELEGRAM_CHAT_ID=<chat id, optional> \
GNOKEY_PASSWORD=<dev key password> \
node index.js
```

One poll and exit (cron / testing):

```sh
node index.js --once
```

Env vars (all optional except where noted):

| Var | Default | Notes |
| --- | --- | --- |
| `REALM_PATH` | empty | Empty means the realm is not deployed yet: digests are still sent, archiving is skipped with a warning. |
| `GOVDAO_URL` | `https://latest.testnets.gno.land/r/gov/dao` | GovDAO base URL. |
| `POLL_MINUTES` | `5` | Minutes between polls. |
| `GROQ_API_KEY` | empty | Unset means the extractive fallback is used and no LLM call is made at all. |
| `GROQ_MODEL` | `openai/gpt-oss-120b` | Free-tier Groq model. |
| `TELEGRAM_BOT_TOKEN` | empty | Unset means digests are logged only, nothing is sent. |
| `TELEGRAM_CHAT_ID` | empty | Extra chat (a channel or group) that gets every digest. |
| `SUBSCRIBERS_FILE` | `../bot/subscribers.json` | Chat ids the bot collected. Only used when the Upstash store is not configured (local runs). |
| `STATE_FILE` | `./state.json` | Last-seen proposals and vote state. Only used when the Upstash store is not configured (local runs). |
| `UPSTASH_REDIS_REST_URL` | empty | Upstash Redis REST URL. When set with the token below, subscribers and worker state live in Upstash and are shared with the webhook and the bot. Without them the worker falls back to local files, which do NOT persist between GitHub Actions runs, so the Actions workflow requires them. |
| `UPSTASH_REDIS_REST_TOKEN` | empty | Upstash Redis REST token (same account as above). |
| `DIGESTS_JSON` | `../web/public/digests.json` | Past digests for the web explainer. |
| `GNOKEY_KEY` | `dev` | gnokey key that signs archive calls. |
| `GNOKEY_PASSWORD` | empty | Piped to gnokey stdin. Unset means archiving is skipped. |
| `RPC_URL` | `http://127.0.0.1:26657` | Local relay to `rpc.latest.testnets.gno.land`. The GitHub Actions workflow sets the public testnet RPC directly (`https://rpc.latest.testnets.gno.land:443`); the local relay is a workaround for the dev machine's egress proxy only. |
| `RELAY_CMD` | `python3 ~/workspace/gnome-tavern/rpc-relay.py` | Relay restart command. Only used when `RPC_URL` points at the local relay. |

Groq is called only when a proposal is new or changed, never on every
poll. The prompt asks what changes if the proposal passes: who gains or
loses voting power, what the executor runs, what happens next. It does
not ask for a rewording, because the proposals are already plain
English. The first run treats every existing proposal as new and writes
one digest per proposal; afterwards only changes produce digests, and a
votes digest only when the move matters (see above).

## Telegram bot

1. Open Telegram, talk to `@BotFather`, send `/newbot`, pick a name
   (suggested: `Pnyx`) and a username (suggested:
   `pnyx_bot`). BotFather returns a token. This must be a NEW
   bot: the existing `@ping_g2_bot` belongs to another hackathon.
   The live bot is `@GovDAO_bot` (display name Pnyx).
2. Pick a webhook secret (a random string, e.g. `openssl rand -hex 16`)
   and keep it with the token. It is the `TELEGRAM_WEBHOOK_SECRET`
   below; Telegram sends it back in the
   `X-Telegram-Bot-Api-Secret-Token` header so the webhook can tell a
   real Telegram update from a forged one.

The hosted path is the webhook: Telegram POSTs updates to
`https://pnyx.adekunle.space/api/telegram` (Vercel serverless, `web/api/telegram.js`),
which runs the same commands as the long-poll bot. Set it once the site
is deployed:

```sh
curl "https://api.telegram.org/bot<token>/setWebhook?url=https://pnyx.adekunle.space/api/telegram&secret_token=<secret>"
```

Check it took with `getWebhookInfo`, and go back to long-polling any
time with `deleteWebhook`. The webhook answers 200 after handling each
update; a failed update is logged, not retried, so nothing double-sends.

For local runs, the long-poll bot still works:

```sh
cd bot
TELEGRAM_BOT_TOKEN=<token> node index.js
```

Commands: `/start`, `/subscribe`, `/unsubscribe`, `/proposals`,
`/proposal <id>`. Subscribers live in the shared store
(`web/api/store.js`): Upstash Redis when `UPSTASH_REDIS_REST_URL` and
`UPSTASH_REDIS_REST_TOKEN` are set, otherwise the local
`bot/subscribers.json` file. On Vercel without Upstash, `/subscribe`
answers that subscriptions are not set up yet instead of writing to an
ephemeral filesystem that would silently lose the subscription. The bot
keeps its own subscriber list on purpose: subscribing on chain means
calling the realm's `Subscribe` as the subscriber's own wallet, which
the bot cannot do for someone else (caller auth binds to the signing
key). Anyone who also wants to be on the realm's registry can call
`Subscribe` on the realm page with their own Adena wallet.

## Free hosting (Vercel + GitHub Actions)

Nothing here costs money. The pieces:

**1. Public repo.** Push this directory to a new public repo on GitHub
(the Actions minutes are free on public repos; a private repo would
spend the 2,000 free minutes a month, and the worker runs 144 times a
day). The repo root is this directory: `realm/`, `worker/`, `bot/`,
`web/`, `.github/`.

**2. Upstash Redis (the shared store).** Create a free account at
https://upstash.com, create one Redis database (free tier: 500K
commands/month per the pricing page, 10,000 requests/day per the FAQ,
250 MB, 1 database; this project uses a few hundred commands a day),
and copy its REST URL and REST token. Set them as GitHub Actions
secrets AND as Vercel env vars (below). Without them the Actions run
fails fast on purpose: a worker with no persistent state would
re-send every proposal every 10 minutes.

**3. GitHub Actions secrets** (repo Settings > Secrets and variables >
Actions; values are never written to any file):

| Secret | Notes |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | The new bot's token from BotFather. |
| `TELEGRAM_CHAT_ID` | Optional extra chat that gets every digest. |
| `GROQ_API_KEY` | Optional; without it the extractive fallback runs. |
| `UPSTASH_REDIS_REST_URL` | Required, see above. |
| `UPSTASH_REDIS_REST_TOKEN` | Required, see above. |
| `REALM_PATH` | `gno.land/r/g1ymjfurwadae8aa50gewt3330d3gdert5c4up38/pnyx`. The realm is live; until it is set, archiving is skipped. |
| `GNO_MNEMONIC` | Dev key mnemonic, archiving only. |
| `GNO_PASSWORD` | Dev key password, archiving only. |

The workflow (`.github/workflows/worker.yml`) runs every 10 minutes:
checkout, Node 22, check the Upstash secrets, then only when
`REALM_PATH`, `GNO_MNEMONIC` and `GNO_PASSWORD` are all set, install
gnokey v1.8.0 from the official installer and import the dev key (the
import is verified against the expected dev address; if it fails, the
worker is not handed the password and archiving is skipped with a clear
log line). Then `node worker/index.js --once` with `RPC_URL` set to the
public testnet RPC directly, and finally any new digests are committed
back to `web/public/digests.json`, which triggers the next Vercel
deploy of the site. The run is serialised (`concurrency` group) so two
polls never overlap.

**4. Vercel.** Import the same repo, set the Root Directory to `web/`,
deploy. Env vars (Project Settings > Environment Variables):

| Var | Notes |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | Same token as the Actions secret. |
| `TELEGRAM_WEBHOOK_SECRET` | The secret from the bot section above. |
| `UPSTASH_REDIS_REST_URL` | Same as the Actions secret. |
| `UPSTASH_REDIS_REST_TOKEN` | Same as the Actions secret. |
| `REALM_PATH` | Same as the Actions secret, after deploy. |

No `vercel.json` is needed: Vercel serves the static files and the
`api/` functions with no config. No Vercel cron is used either: the
free Hobby plan only allows cron once per day, which is too slow for a
digest that follows live proposals, so the schedule lives in GitHub
Actions instead.

**5. Webhook.** Once the site is deployed and the bot exists, set the
webhook with the `setWebhook` call in the bot section above.

What runs where, once live: the site and the webhook on Vercel; the
worker on GitHub Actions every 10 minutes; subscribers and worker state
in Upstash; digests archived on chain once the realm is deployed.

## Web explainer

Static site for the Vercel free tier. Deploy the `web/` directory:
`public/` is served at the root (`/logo.png`, `/app.js`,
`/proposal.html`, `/digests.json`) and `api/proposals.js` runs as a
serverless function.

- `GET /api/proposals` - live proposals, page 1 (5 newest).
- `GET /api/proposals?page=2` - live proposals, page N.
- `GET /api/proposals?id=43` - one proposal: detail + votes, the
  worker's latest what-changes summary, and the vote snapshot
  (leader, margin, close, per-tier counts).
- `POST /api/telegram` - the Telegram webhook (see the bot section).
- `GET /digests.json` - past digests, written by the worker. If the
  file is absent the page says no digests are archived yet.

The proxy exists because the browser cannot fetch gno.land directly
(CORS). Responses carry `Cache-Control: s-maxage=60`.

To run it locally for a check:

```sh
cd web
python3 -m http.server 8000
# open http://localhost:8000/ (live proposals need the /api proxy,
# so serve through Vercel or `vercel dev` for the full page)
```

## Groq key

Free, no card: https://console.groq.com. Create an account, make a
key, set it as `GROQ_API_KEY`. The same key already powers the
portfolio bot, so reusing that account's key is fine: the worker calls
Groq only on new or changed proposals, a handful of calls a day at
most, far inside the free tier (30 requests/minute, 1,000/day). A
fresh account is not needed unless the portfolio bot's usage ever
comes close to those limits. With no key set the worker still works:
it falls back to extractive summaries built from the proposal's own
description, with no LLM call at all.

## Verification done (2026-11-27)

- `gno fmt -diff` clean on `realm/`.
- Vote tracking + what-changes summaries (2026-11-27): `voteSnapshot`
  / `voteEvent` / `extractiveWhatChanges` simulated with live #43 data
  plus synthetic snapshots: first votes fires, leader flip + margin
  move + now-close fires, a small margin move stays silent, one more
  vote on 100-0 stays silent, no change stays silent. Sample votes
  digest names the flip, the per-tier counts and the close call.
  `proposal.html` and `index.html` + `app.js` rendered in jsdom with
  fixture API responses: what-changes section, per-tier counts, leader
  line and digest vote line all render. Worker `--once` against live
  GovDAO with the Upstash store: the store was empty, so the run
  treated all 44 as new (the documented first-run behaviour) and
  seeded the state with per-proposal vote snapshots (e.g. #43: total 1,
  YES leads by 100) and extractive what-changes text; no Telegram
  targets, no archive. `GET /api/proposals?id=43` handler tested live:
  200, stored what-changes + vote snapshot + votes.
- Workflow file fix (2026-11-27): the scheduled worker had never run.
  All 11 runs failed at parse time because `secrets` was used in two
  step `if:` conditions, which GitHub does not allow there
  ("Unrecognized named-value: 'secrets'", lines 69 and 77). Fixed by
  computing `ARCHIVE_SECRETS_SET` once in job-level `env:` and testing
  `env.ARCHIVE_SECRETS_SET == 'true'` in the steps. actionlint 1.7.7
  reproduces the 6 errors on the old file and passes clean on the
  fixed file. The next scheduled run is the live proof.
- Parser verified against live GovDAO pages: list (5 proposals),
  detail #43 (title, author, description, executor, status, 100/0/0
  percents), votes #43 (1 voter, @aeddi, YES T1). Detail pages live
  at `/r/gov/dao:<id>` (colon, not slash); list pagination is
  `?page=N`. Proposals are numbered from #0 and the list grows over time.
- Worker `--once` against live GovDAO: 44 events, 44 digests written
  with SHA-256 hashes, extractive summaries, no Telegram targets, no
  archive (no `REALM_PATH` set). `node --check` clean on every JS file.
- Bot formatting and the `/api/proposals` handler tested live
  (proposal #43 renders with votes; page 1 returns 5 proposals).
- Realm proven on a local gnodev chain: deployed, `Subscribe` landed
  (Subscribers: 1), `ArchiveDigest` landed (Digests archived: 1), and
  the Render home, `:digests`, `:subscribers` and `:digests/0` pages
  all render. Two real defects were found and fixed by this proof:
  the dashed realm path cannot deploy, and Gno only allows `cur` (or
  `cross(rlm)`) as the first argument to a crossing function, so the
  caller check is now done through a `callerIsUser(cur)` helper.
- `gno test` cannot run on this machine: the prebuilt tools ship
  without the `testing` package, and `gno test` tries to download the
  realm's `/p/nt/` dependencies from mainnet RPC, which the egress
  proxy blocks. The `_test.gno` file covers subscribe, archive,
  archiver handover, bad-input panics and Render escaping for when
  tests can run.

## Free-hosting adaptation (2026-11-27)

- `node --check` clean on every JS file added or changed
  (`web/api/store.js`, `web/api/commands.js`, `web/api/telegram.js`,
  `bot/index.js`, `worker/index.js`).
- Workflow YAML parses (checked with Python yaml). Note: YAML parsing
  does not catch GitHub expression errors. The `secrets`-in-`if:` bug
  below passed this check and failed all 11 runs; actionlint is the
  check that catches it (see the workflow fix in Verification done).
- Webhook simulated locally with fake Telegram updates: GET returns 405,
  a wrong secret returns 401, `/subscribe` returns 200 with the
  subscribed reply and records the chat id, a second `/subscribe`
  answers "already subscribed", `/proposals` returns 200 with the live
  proposal list, `/unsubscribe` returns 200. With `VERCEL=1` and no
  Upstash configured, `/subscribe` answers that subscriptions are not
  set up yet instead of writing to an ephemeral filesystem.
- Worker `--once` dry run against live GovDAO with a pre-seeded state
  (one proposal held back as new): 1 event, 1 digest, archive skipped
  with the "REALM_PATH not set" log line, state saved through the
  store. A second run with the same state produced 0 events, so the
  store-backed state round-trips. No Telegram token, so the digest was
  logged only.
- The `gnokey add --recover` stdin protocol was proven locally with a
  throwaway test mnemonic (mnemonic line, passphrase, repeat
  passphrase), and the test key was deleted afterwards; the keybase
  holds only the dev key again.
- No vercel.json is needed: Vercel serves the static files and the
  `api/` functions with no config.

## Tested live since 2026-11-28

- The Playground deploy with Adena was never used; the live realms
  were deployed with the dev key instead (see Realm deploy above).
- The worker's on-chain archive against the real testnet: live, 47
  digests archived (DigestCount 47 as of 2026-12-03).
- Groq summaries: live. 40 of the 47 digests use Groq summaries; 7
  fell back to the extractive summary after Groq rate limits
  (#24, #29, #30, #31, #33, #38, #42).
- The bot against a real Telegram token, the real webhook against
  Telegram, and the Vercel deployment of `web/`: all live
  (@GovDAO_bot, webhook at `https://pnyx.adekunle.space/api/telegram`,
  site at `https://pnyx.adekunle.space`).
- The GitHub Actions run and the Upstash store live: the worker runs
  every 10 minutes, state in Upstash (`govdaodigest`, eu-west-1).

## Setup, completed 2026-11-28

All five items below are done; kept as the setup record.

1. The Adena address: the realms live under the dev address
   `g1ymjfurwadae8aa50gewt3330d3gdert5c4up38` instead (deployed with
   the dev key), and the archiver role has been handed to the Adena
   address `g1xtwrgm3tf2kersc4dyfg79qdnma9h2j6gqmx9c`.
2. The new Telegram bot token (BotFather steps above) plus a webhook
   secret: done, bot `@GovDAO_bot` live, webhook set. Never put either
   in chat or a file; pass them as env vars / secrets.
3. A Groq key: done, `GROQ_API_KEY` set as a GitHub Actions secret.
4. An Upstash account (free tier) with one Redis database: done
   (`govdaodigest`, eu-west-1), REST URL + token set as GitHub
   Actions secrets and Vercel env vars.
5. The public repo: done (`khalography/pnyx`), Actions secrets and
   Vercel env vars set, webhook set once the site was deployed.
