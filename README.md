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
        +-- archives text + SHA-256 hash in the realm (ArchiveDigest)
        +-- commits web/public/digests.json (past digests for the site)
        |
        v
bot/    -- Telegram bot, webhook on Vercel (web/api/telegram.js):
           Commands: /subscribe, /unsubscribe, /proposals,
           /proposal <id> with a vote link to the gnoweb page,
           /discuss <id>
        |
        v
web/    -- static explainer (Vercel): live proposals via
           the /api/proposals proxy, past digests from digests.json
        |
        v
realm/  -- Gno realm: subscription registry + verifiable digest
           archive
        |
        v
store   -- Upstash Redis via web/api/store.js: the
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
- `bot/` - Telegram bot (Node, no dependencies), served by the Vercel
  webhook (`web/api/telegram.js`); the commands live in
  `web/api/commands.js`.
- `web/` - static web explainer. `index.html` + `public/app.js` +
  `public/proposal.html` + `api/` (`proposals.js` proxy,
  `telegram.js` webhook, `store.js` Upstash store, `commands.js`
  shared bot commands, `govdao.js` GovDAO parser).
  `public/digests.json` is written by the worker (committed back by
  the Actions run).
- `.github/workflows/worker.yml` - the scheduled worker: every 10
  minutes, one poll, then commits new digests.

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
0.25 GNOT, which stays locked in the realm forever and is tracked as
burned; there is no withdraw function. Anyone can tip a comment's
author in full, with no cut taken; tips must be at least 0.1 GNOT,
there is no maximum tip, and you cannot tip your own comment. A thread
only opens on a proposal that exists in the DAO. The post fee is an
exact amount, so underpaying and overpaying it both fail.

The site shows each proposal's thread under its votes, the worker
sends a short Telegram digest for each new comment, and the bot
answers `/discuss <id>`.

## Worker

The worker polls the GovDAO pages, diffs them against the last-seen
state, and on a new proposal, a status change, or vote movement that
matters, it summarises the change, sends the digest, archives it on
chain, and commits it to `web/public/digests.json`.

Groq is called only when a proposal is new or changed, never on every
poll. The prompt asks what changes if the proposal passes: who gains or
loses voting power, what the executor runs, what happens next. It does
not ask for a rewording, because the proposals are already plain
English. Only changes produce digests, and a votes digest only when the
move matters (see above).

## Telegram bot

The live bot is `@GovDAO_bot` (display name Pnyx). Telegram POSTs
updates to the webhook at `https://pnyx.adekunle.space/api/telegram`
(Vercel serverless, `web/api/telegram.js`).

Commands: `/start`, `/subscribe`, `/unsubscribe`, `/proposals`,
`/proposal <id>`, `/discuss <id>`. Subscribers live in the shared store
(`web/api/store.js`), in Upstash Redis. The bot keeps its own subscriber
list on purpose: subscribing on chain means calling the realm's
`Subscribe` as the subscriber's own wallet, which the bot cannot do for
someone else (caller auth binds to the signing key). Anyone who also
wants to be on the realm's registry can call `Subscribe` on the realm
page with their own Adena wallet.

## Where it runs

The site and the webhook run on Vercel; the worker runs on GitHub
Actions every 10 minutes; subscribers and worker state live in Upstash
Redis.

The workflow (`.github/workflows/worker.yml`) runs one poll, then
commits any new digests back to `web/public/digests.json`, which
triggers the next Vercel deploy. No Vercel cron is used: it only runs
once a day, which is too slow for a digest that follows live proposals.

It needs a Telegram bot token, a Groq key (optional; without it the
extractive fallback runs), Upstash credentials, the realm path, and a
signing key for archiving — set as GitHub Actions secrets and Vercel env
vars, never written to any file.

## Web explainer

Static site on Vercel. Deploy the `web/` directory:
`public/` is served at the root (`/logo.png`, `/app.js`,
`/proposal.html`, `/digests.json`) and `api/proposals.js` runs as a
serverless function.

- `GET /api/proposals` - live proposals, page 1 (5 newest).
- `GET /api/proposals?page=2` - live proposals, page N.
- `GET /api/proposals?id=43` - one proposal: detail + votes, the
  worker's latest what-changes summary, and the vote snapshot
  (leader, margin, close, per-tier counts).
- `POST /api/telegram` - the Telegram webhook (see the bot section).
- `GET /digests.json` - past digests, written by the worker.

The proxy exists because the browser cannot fetch gno.land directly
(CORS).

## Tested live since 2026-11-28

- The worker's on-chain archive against the real testnet: live, 47
  digests archived (DigestCount 47 as of 2026-12-03).
- Groq summaries: live. 40 of the 47 digests use Groq summaries; 7
  fell back to the extractive summary after Groq rate limits.
- The bot against a real Telegram token, the real webhook against
  Telegram, and the Vercel deployment of `web/`: all live
  (@GovDAO_bot, webhook at `https://pnyx.adekunle.space/api/telegram`,
  site at `https://pnyx.adekunle.space`).
- The GitHub Actions run and the Upstash store live: the worker runs
  every 10 minutes, state in Upstash.

Check it out here: pick any digest on the realm's
[`:digests` page](https://latest.testnets.gno.land/r/g1ymjfurwadae8aa50gewt3330d3gdert5c4up38/pnyx:digests),
recompute its SHA-256 hash from the stored text, and compare it with
the hash stored beside it.
