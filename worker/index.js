// worker/index.js - Pnyx worker.
//
// Polls the GovDAO Render pages, spots new proposals, status changes and
// vote movement that matters, writes a what-changes summary for each
// event, sends the digest on Telegram, and archives it on chain in the
// Pnyx realm.
//
// A votes digest goes out only when the move matters: the leader flipped,
// the margin moved by 10 points or more, the first votes landed, or the
// proposal became close (top two within 10 points). Smaller moves are
// recorded silently, so one new vote on a 100-0 proposal does not ping
// everyone. See govdao.voteEvent.
//
// Plain Node, no dependencies, no build step.
//
//   node worker/index.js          run the poll loop forever
//   node worker/index.js --once   run one poll and exit (cron / testing)
//   node worker/index.js --backfill
//                                 archive past-tense digests for every
//                                 accepted proposal not yet in digests.json
//                                 (one manual run; NO Telegram sends)
//
// Env vars (all optional except where noted):
//   REALM_PATH          gno.land/r/<address>/pnyx. Empty means
//                       the realm is not deployed yet: digests are still
//                       sent, archiving is skipped with a warning.
//   GOVDAO_URL          GovDAO base URL (default the Onyx gnoweb URL).
//   POLL_MINUTES        minutes between polls (default 5).
//   GROQ_API_KEY        Groq key for summaries. Unset means the extractive
//                       fallback is used (no LLM call at all).
//   GROQ_MODEL          Groq model (default openai/gpt-oss-120b).
//   TELEGRAM_BOT_TOKEN  Bot token. Unset means digests are logged only.
//   TELEGRAM_CHAT_ID    Extra chat to send digests to (a channel or group).
//   SUBSCRIBERS_FILE    JSON list of Telegram chat ids the bot collected
//                       (default ../bot/subscribers.json). Used only when
//                       the Upstash store is not configured.
//   STATE_FILE          last-seen state file (default ./state.json).
//                       Used only when the Upstash store is not configured.
//   UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN
//                       the shared store (web/api/store.js): subscriber
//                       list and last-seen state. Without them the worker
//                       falls back to the local files, which do NOT
//                       persist between GitHub Actions runs, so the
//                       Actions workflow requires them (see
//                       .github/workflows/worker.yml).
//   DIGESTS_JSON        past-digests file the web explainer reads
//                       (default ../web/public/digests.json).
//   GNOKEY_KEY          gnokey key name that signs archive calls
//                       (default dev).
//   GNOKEY_PASSWORD     password for that key, piped to gnokey stdin.
//                       Unset means archiving is skipped.
//   RPC_URL             Gno RPC endpoint. Local default is the relay
//                       (http://127.0.0.1:26657); the GitHub Actions
//                       workflow sets the public testnet RPC directly
//                       (https://rpc.latest.testnets.gno.land:443). The
//                       local relay is a workaround for THIS machine's
//                       egress proxy only.
//   RELAY_CMD           command to restart the local relay if it is down
//                       (default: python3 ~/workspace/gnome-tavern/rpc-relay.py).
//                       Only used when RPC_URL points at the local relay.
//
// Groq is called only when a proposal is new or changed, never on every
// poll, so usage stays tiny. The prompt asks what changes if the
// proposal passes, not for a rewording: the proposals are already plain
// English, so the summary earns its place by naming the concrete effect.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile, spawn } = require("child_process");
const govdao = require("./govdao");
const forum = require("./forum");
const store = require("../web/api/store");

const ONCE = process.argv.includes("--once");
const BACKFILL = process.argv.includes("--backfill");

const cfg = {
  realmPath: (process.env.REALM_PATH || "").trim(),
  pollMinutes: Number(process.env.POLL_MINUTES || 5) || 5,
  groqKey: process.env.GROQ_API_KEY || "",
  groqModel: process.env.GROQ_MODEL || "openai/gpt-oss-120b",
  botToken: process.env.TELEGRAM_BOT_TOKEN || "",
  chatId: process.env.TELEGRAM_CHAT_ID || "",
  digestsFile: process.env.DIGESTS_JSON ||
    path.join(__dirname, "..", "web", "public", "digests.json"),
  gnokeyKey: process.env.GNOKEY_KEY || "dev",
  gnokeyPassword: process.env.GNOKEY_PASSWORD || "",
  rpcUrl: process.env.RPC_URL || "http://127.0.0.1:26657",
  relayCmd: process.env.RELAY_CMD ||
    `python3 ${path.join(process.env.HOME || "~", "workspace", "gnome-tavern", "rpc-relay.py")}`,
};

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function saveJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + "\n");
}

// --- summaries ----------------------------------------------------------

// Extractive fallback: no LLM call, just the proposal's own words
// (see govdao.extractiveWhatChanges).
function extractiveSummary(p) {
  return govdao.extractiveWhatChanges(p);
}

// What changes if this proposal passes, not a rewording of it. The
// GovDAO proposals are already plain English, so the summary earns its
// place by naming the concrete effect: who gains or loses voting power,
// what the executor runs, and what happens next.
// Shared Groq chat call. `prompt` is the full user message.
async function groqChat(prompt) {
  // One retry on a 429 (rate limit): the backfill fires 44 calls in a row
  // and Groq's free tier throttles it. Any other failure throws at once.
  for (let attempt = 0; attempt < 2; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    try {
      const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        signal: ctrl.signal,
        headers: {
          authorization: `Bearer ${cfg.groqKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: cfg.groqModel,
          messages: [
            { role: "system", content: "You write short plain-English summaries of blockchain governance proposals." },
            { role: "user", content: prompt },
          ],
          temperature: 0.3,
          max_tokens: 300,
        }),
      });
      if (res.status === 429 && attempt === 0) {
        log("Groq rate limited (429), retrying once after 5s");
        await new Promise((r) => setTimeout(r, 5000));
        continue;
      }
      if (!res.ok) throw new Error(`Groq HTTP ${res.status}`);
      const data = await res.json();
      const text = (data.choices && data.choices[0] && data.choices[0].message.content || "").trim();
      if (!text) throw new Error("Groq returned an empty summary");
      return text;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error("Groq HTTP 429");
}

async function groqSummary(p) {
  const prompt = [
    `Explain what changes if this GovDAO proposal passes. Write 2-3 short sentences in plain English.`,
    `Be concrete: name the people or validators affected and the voting-power numbers from the title and description, say what the executor will do, and what happens next.`,
    `Do not reword the description. Do not advise how to vote. No hype.`,
    ``,
    `Title: ${p.title}`,
    `Author: ${p.author}`,
    `Description: ${p.description}`,
    `Executor: ${p.executorRealm || "not stated"}`,
    `Status: ${p.status}. Votes: YES ${p.yesPct ?? "?"}%, NO ${p.noPct ?? "?"}%, ABSTAIN ${p.abstainPct ?? "?"}%.`,
  ].join("\n");
  return groqChat(prompt);
}

// Past-tense version for the backfill: the proposal has already
// passed, so the summary says what changed, not what would change.
async function groqBackfillSummary(p) {
  const prompt = [
    `Explain what changed now that this GovDAO proposal has passed. Write 2-3 short sentences in plain English.`,
    `Be concrete: name the people or validators affected and the voting-power numbers from the title and description, say what the executor did, and what happens next.`,
    `Do not reword the description. Do not advise how to vote. No hype. No em dashes.`,
    ``,
    `Title: ${p.title}`,
    `Author: ${p.author}`,
    `Description: ${p.description}`,
    `Executor: ${p.executorRealm || "not stated"}`,
    `Status: ${p.status}. Votes: YES ${p.yesPct ?? "?"}%, NO ${p.noPct ?? "?"}%, ABSTAIN ${p.abstainPct ?? "?"}%.`,
  ].join("\n");
  return groqChat(prompt);
}

async function summarize(p) {
  if (!cfg.groqKey) return extractiveSummary(p);
  try {
    return await groqSummary(p);
  } catch (err) {
    log(`Groq failed for prop #${p.id} (${err.message}), using extractive fallback`);
    return extractiveSummary(p);
  }
}

// Past-tense extractive fallback for the backfill: the proposal's own
// words, plus what the executor did once it passed.
function extractiveBackfillSummary(p) {
  const flat = String((p && p.description) || "").replace(/\s+/g, " ").trim();
  const parts = flat.match(/[^.!?]+[.!?]+["')]?/g) || (flat ? [flat] : []);
  const bits = parts.slice(0, 2).join(" ").trim();
  const out = [];
  if (bits) out.push(bits);
  if (p && p.executorRealm) out.push(`It passed, so the executor ${p.executorRealm} ran it.`);
  return out.join(" ") || "The proposal text does not say what changed.";
}

// Backfill summary: past-tense Groq call when a key is set, extractive
// fallback otherwise. Either way the result is normalised so it never
// contains an em dash (Groq sometimes emits one despite the prompt).
async function summarizeBackfill(p) {
  let text;
  if (!cfg.groqKey) {
    text = extractiveBackfillSummary(p);
  } else {
    try {
      text = await groqBackfillSummary(p);
    } catch (err) {
      log(`Groq backfill failed for prop #${p.id} (${err.message}), using extractive fallback`);
      text = extractiveBackfillSummary(p);
    }
  }
  return text.replace(/\u2014/g, " - ");
}

// --- Telegram -----------------------------------------------------------

async function telegramSend(chatId, text) {
  if (!cfg.botToken) {
    log(`[telegram disabled] would send to ${chatId}:\n${text}`);
    return false;
  }
  const res = await fetch(`https://api.telegram.org/bot${cfg.botToken}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Telegram HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  return true;
}

async function subscriberChatIds() {
  const ids = new Set();
  if (cfg.chatId) ids.add(cfg.chatId);
  for (const id of await store.getSubscribers()) ids.add(id);
  return [...ids];
}

// --- on-chain archive ---------------------------------------------------

function rpcUp() {
  return new Promise((resolve) => {
    // http for the local relay, https for the public testnet RPC.
    const lib = cfg.rpcUrl.startsWith("https:") ? require("https") : require("http");
    const req = lib.get(`${cfg.rpcUrl}/status`, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.setTimeout(5000, () => {
      req.destroy();
      resolve(false);
    });
  });
}

function isLocalRelay() {
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(cfg.rpcUrl);
}

function restartRelay() {
  return new Promise((resolve) => {
    execFile("bash", ["-c", cfg.relayCmd], { timeout: 15000 }, (err) => {
      if (err) log("relay restart failed:", err.message);
      else log("relay restart attempted");
      resolve();
    });
  });
}

// gnokey is only present where the toolchain is installed. On a host
// without it (e.g. a GitHub Actions run where the install step was
// skipped because the realm is not deployed yet) archiving is skipped
// with a clear log line instead of failing the poll.
let gnokeyChecked = null;
function gnokeyAvailable() {
  if (gnokeyChecked !== null) return Promise.resolve(gnokeyChecked);
  return new Promise((resolve) => {
    execFile("gnokey", ["version"], { timeout: 10000 }, (err, stdout) => {
      gnokeyChecked = !err;
      if (!err) log(`gnokey found: ${String(stdout).trim().split("\n")[0]}`);
      resolve(gnokeyChecked);
    });
  });
}

function gnokeyCall(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "gnokey",
      [
        "maketx", "call",
        "-pkgpath", cfg.realmPath,
        "-func", "ArchiveDigest",
        ...args.flatMap((a) => ["-args", a]),
        "-gas-fee", "10000ugnot",
        "-gas-wanted", "10000000",
        "-chainid", "gnoland-1",
        "-remote", cfg.rpcUrl,
        "--insecure-password-stdin",
        cfg.gnokeyKey,
      ],
      { stdio: ["pipe", "pipe", "pipe"] }
    );
    let out = "";
    let errOut = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (errOut += d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`gnokey exit ${code}: ${(errOut || out).slice(0, 500)}`));
    });
    child.stdin.end(cfg.gnokeyPassword + "\n");
  });
}

async function archiveDigest(digest) {
  if (!cfg.realmPath) {
    log("REALM_PATH not set, skipping on-chain archive");
    return false;
  }
  if (!cfg.gnokeyPassword) {
    log("GNOKEY_PASSWORD not set, skipping on-chain archive");
    return false;
  }
  if (!(await gnokeyAvailable())) {
    log("gnokey is not installed, skipping on-chain archive");
    return false;
  }
  if (!(await rpcUp())) {
    if (isLocalRelay()) {
      log("RPC relay down, restarting it once");
      await restartRelay();
      await new Promise((r) => setTimeout(r, 2000));
    }
    if (!(await rpcUp())) {
      log("RPC unreachable, archive deferred to next poll");
      return false;
    }
  }
  const out = await gnokeyCall([
    String(digest.proposalId),
    digest.title.slice(0, 200),
    digest.summary.slice(0, 2000),
    digest.text.slice(0, 8000),
    digest.hash,
  ]);
  log(`archived digest for prop #${digest.proposalId}: ${out.trim().split("\n").slice(0, 3).join(" ")}`);
  return true;
}

// --- digest building ----------------------------------------------------

function tierLine(snap) {
  if (!snap) return "";
  const parts = [];
  for (const tier of ["T1", "T2", "T3"]) {
    const y = snap.counts.YES[tier] || 0;
    const n = snap.counts.NO[tier] || 0;
    const a = snap.counts.ABSTAIN[tier] || 0;
    parts.push(`${tier}: YES ${y}, NO ${n}, ABSTAIN ${a}`);
  }
  return parts.join(". ") + ".";
}

// One digest message. `ev` is { kind, reasons, prevStatus, prevSnap,
// snap }. The summary is the what-changes text, not a rewording; the
// vote block names the movement that triggered the digest.
function buildDigestText(p, summary, ev) {
  const kind = ev.kind;
  const label =
    kind === "new" ? "new proposal"
    : kind === "status" ? "status change"
    : kind === "backfill" ? "passed"
    : "new votes";
  const header = `Pnyx - Prop #${p.id} (${label}${ev.reasons ? `: ${ev.reasons.join("; ")}` : ""})`;
  const changesLine =
    kind === "backfill" ? "What changed when this passed:" : "What changes if this passes:";
  const lines = [header, ``, p.title, ``, changesLine, summary, ``];
  const snap = ev.snap;
  if (snap) {
    lines.push(
      `Votes: YES ${snap.yesPct ?? "?"}%, NO ${snap.noPct ?? "?"}%, ABSTAIN ${snap.abstainPct ?? "?"}% (${snap.total} voter${snap.total === 1 ? "" : "s"})`,
      tierLine(snap)
    );
    if (kind === "votes" && ev.prevSnap) {
      const moves = [];
      if (snap.leader && ev.prevSnap.leader !== snap.leader) {
        moves.push(`${snap.leader} took the lead`);
      }
      if (snap.close) moves.push("this one is close");
      else if (snap.leader && snap.margin !== null) moves.push(`${snap.leader} leads by ${snap.margin} points`);
      if (moves.length) lines.push(`Vote movement: ${moves.join("; ")}.`);
    }
    if (kind === "status" && ev.prevStatus) {
      lines.push(`Status changed: ${ev.prevStatus} -> ${p.status}.`);
    }
    lines.push(``);
  }
  const readLine =
    kind === "backfill"
      ? `Read the proposal: ${govdao.detailUrl(p.id)}`
      : `Read and vote: ${govdao.detailUrl(p.id)}`;
  lines.push(
    `Author: ${p.author}`,
    `Status: ${p.status}`,
    readLine
  );
  return lines.join("\n");
}

// --- one poll -----------------------------------------------------------

async function pollOnce(state) {
  const now = Date.now();
  const list = await govdao.fetchAllProposals(10);
  const events = [];

  for (const item of list) {
    const prev = state.proposals[item.id];
    const isNew = !prev;
    const statusChanged = prev && prev.status !== item.status;
    // Detail pages carry the vote percentages, so fetch one when the
    // proposal is new, its list status changed, or it is still open and
    // we have not looked in the last hour.
    const needsDetail =
      isNew ||
      statusChanged ||
      (item.status === "ACTIVE" &&
        (!prev.lastDetailFetch || now - prev.lastDetailFetch > 3600_000));
    let detail = prev && prev.detail;
    if (needsDetail) {
      try {
        detail = await govdao.fetchProposalDetail(item.id);
        detail.lastDetailFetch = now;
      } catch (err) {
        log(`detail fetch failed for prop #${item.id}: ${err.message}`);
        detail = prev && prev.detail;
      }
    }
    // Votes pages are cheap and carry the per-tier counts, so fetch one
    // for every open proposal on every poll: that is how vote movement
    // is tracked. Closed proposals keep their last votes; a proposal
    // with no stored votes yet gets one fetch to backfill it (the
    // first run of this code has no votes stored for any proposal).
    let votes = prev && prev.votes;
    if (isNew || statusChanged || item.status === "ACTIVE" || !votes) {
      try {
        votes = await govdao.fetchProposalVotes(item.id);
      } catch (err) {
        log(`votes fetch failed for prop #${item.id}: ${err.message}`);
        votes = prev && prev.votes;
      }
    }
    const full = { ...item, ...(detail || {}) };
    const snap = govdao.voteSnapshot(detail || null, votes || null);
    const voteEv =
      !isNew && !statusChanged
        ? govdao.voteEvent(prev && prev.voteSnap, snap)
        : null;

    state.proposals[item.id] = {
      ...full,
      lastDetailFetch: (detail && detail.lastDetailFetch) || (prev && prev.lastDetailFetch) || 0,
      detail: detail || (prev && prev.detail) || null,
      votes: votes || (prev && prev.votes) || null,
      voteSnap: snap,
      whatChanges: (prev && prev.whatChanges) || null,
    };

    if (isNew) {
      events.push({ kind: "new", proposal: state.proposals[item.id], snap, prevStatus: null, prevSnap: null, reasons: null });
    } else if (statusChanged) {
      events.push({ kind: "status", proposal: state.proposals[item.id], snap, prevStatus: prev.status, prevSnap: prev.voteSnap || null, reasons: null });
    } else if (voteEv) {
      events.push({ kind: "votes", proposal: state.proposals[item.id], snap, prevStatus: null, prevSnap: prev.voteSnap || null, reasons: voteEv.reasons });
    }
  }

  // --- forum comments -------------------------------------------------
  // New comments get a short Telegram digest. The forum realm is not
  // deployed yet, so a 404 here just means it is not live: skip
  // quietly instead of failing the poll. At most 3 comment digests per
  // poll, so a spam burst does not ping every subscriber. state
  // .lastCommentId starts at -1, so the first poll after deploy digests
  // only the comments it has not seen (the latest 5 the home page
  // lists); a burst of more than 5 between polls can leave the oldest
  // one undigested, which is acceptable for a discussion feed.
  try {
    const home = await forum.fetchHome();
    const lastSeen =
      typeof state.lastCommentId === "number" ? state.lastCommentId : -1;
    const fresh = home.latest
      .filter((c) => c.id > lastSeen)
      .sort((a, b) => a.id - b.id);
    for (const c of fresh.slice(0, 3)) {
      const text = [
        `GovDAO Forum - new comment on Prop #${c.proposalId}`,
        ``,
        c.text,
        ``,
        `Discuss: ${forum.threadUrl(c.proposalId)}`,
        `Posting costs 0.25 GNOT, which is burned. Tips go to the author.`,
      ].join("\n");
      const targets = await subscriberChatIds();
      for (const chatId of targets) {
        try {
          await telegramSend(chatId, text);
        } catch (err) {
          log(`comment send to ${chatId} failed: ${err.message}`);
        }
      }
      if (targets.length === 0) {
        log(`no Telegram targets configured, comment digest logged only:\n${text}`);
      }
      log(`comment digest for prop #${c.proposalId} (comment #${c.id}) sent to ${targets.length} chat(s)`);
    }
    if (home.latest.length) {
      state.lastCommentId = Math.max(
        lastSeen,
        ...home.latest.map((c) => c.id)
      );
    }
  } catch (err) {
    log(`forum poll skipped: ${err.message}`);
  }

  // Archive anything that was sent but not archived (e.g. the realm was
  // deployed after the digest went out, or the relay was down).
  const digests = loadJson(cfg.digestsFile, []);
  for (const d of digests.filter((x) => !x.archived)) {
    try {
      d.archived = await archiveDigest(d);
      if (d.archived) saveJson(cfg.digestsFile, digests);
    } catch (err) {
      log(`retry archive failed for prop #${d.proposalId}: ${err.message}`);
    }
  }

  for (const ev of events) {
    const p = ev.proposal;
    const summary = await summarize(p);
    const text = buildDigestText(p, summary, ev);
    const digest = {
      proposalId: p.id,
      title: p.title,
      summary,
      text,
      hash: crypto.createHash("sha256").update(text).digest("hex"),
      kind: ev.kind,
      status: p.status,
      yesPct: ev.snap ? ev.snap.yesPct : null,
      noPct: ev.snap ? ev.snap.noPct : null,
      abstainPct: ev.snap ? ev.snap.abstainPct : null,
      voteTotal: ev.snap ? ev.snap.total : null,
      leader: ev.snap ? ev.snap.leader : null,
      close: ev.snap ? ev.snap.close : false,
      reasons: ev.reasons || null,
      createdAt: new Date().toISOString(),
      archived: false,
    };
    // Remember the latest what-changes text per proposal, so the bot
    // and the web page can show it without another Groq call.
    state.proposals[p.id].whatChanges = summary;
    const targets = await subscriberChatIds();
    for (const chatId of targets) {
      try {
        await telegramSend(chatId, text);
      } catch (err) {
        log(`send to ${chatId} failed: ${err.message}`);
      }
    }
    if (targets.length === 0) log(`no Telegram targets configured, digest logged only:\n${text}`);
    try {
      digest.archived = await archiveDigest(digest);
    } catch (err) {
      log(`archive failed for prop #${p.id}: ${err.message}`);
    }
    digests.unshift(digest);
    saveJson(cfg.digestsFile, digests.slice(0, 500));
    log(`digest for prop #${p.id} (${ev.kind}) sent to ${targets.length} chat(s), archived=${digest.archived}`);
  }

  state.lastPoll = new Date().toISOString();
  await store.setWorkerState(state);
  return events.length;
}

// --- backfill -----------------------------------------------------------
//
// One manual run: archive a past-tense digest for every ACCEPTED
// proposal that is not already in digests.json, oldest first, so the
// file reads chronologically. Each digest is archived on chain FIRST
// and only then appended to digests.json and saved, so an interrupted
// run keeps its progress and a re-run picks up only the missing ones.
// A digest whose on-chain archive fails (or is unavailable) is never
// written to digests.json. No Telegram sends happen anywhere in this
// path: blasting 44 messages at subscribers is not a digest.
//
// Returns the number of proposals that failed (0 means everything is
// archived or was already done).
async function runBackfill() {
  const list = await govdao.fetchAllProposals(10);
  const accepted = list
    .filter((p) => p.status === "ACCEPTED")
    .sort((a, b) => a.id - b.id);
  const digests = loadJson(cfg.digestsFile, []);
  const done = new Set(digests.map((d) => d.proposalId));
  let archived = 0;
  let skipped = 0;
  let failed = 0;
  const failedIds = [];
  log(`backfill starting: ${accepted.length} accepted proposals, ${done.size} already in digests.json`);
  for (const item of accepted) {
    if (done.has(item.id)) {
      skipped++;
      log(`backfill: prop #${item.id} already in digests.json, skipping`);
      continue;
    }
    try {
      const detail = await govdao.fetchProposalDetail(item.id);
      const votes = await govdao.fetchProposalVotes(item.id);
      const full = { ...item, ...detail };
      const snap = govdao.voteSnapshot(detail, votes);
      const summary = await summarizeBackfill(full);
      const ev = { kind: "backfill", snap, prevStatus: null, prevSnap: null, reasons: null };
      const text = buildDigestText(full, summary, ev);
      const digest = {
        proposalId: full.id,
        title: full.title,
        summary,
        text,
        hash: crypto.createHash("sha256").update(text).digest("hex"),
        kind: "backfill",
        status: full.status,
        yesPct: snap ? snap.yesPct : null,
        noPct: snap ? snap.noPct : null,
        abstainPct: snap ? snap.abstainPct : null,
        voteTotal: snap ? snap.total : null,
        leader: snap ? snap.leader : null,
        close: snap ? snap.close : false,
        reasons: null,
        createdAt: new Date().toISOString(),
        archived: false,
      };
      let ok = false;
      try {
        ok = await archiveDigest(digest);
      } catch (err) {
        log(`backfill: archive failed for prop #${full.id}: ${err.message}`);
      }
      if (!ok) {
        failed++;
        failedIds.push(full.id);
        log(`backfill: prop #${full.id} not archived, not written to digests.json`);
        continue;
      }
      digest.archived = true;
      digests.push(digest);
      saveJson(cfg.digestsFile, digests);
      archived++;
      log(`backfill: prop #${full.id} archived on chain and saved`);
    } catch (err) {
      failed++;
      failedIds.push(item.id);
      log(`backfill: prop #${item.id} failed: ${err.message}`);
    }
  }
  log(`backfill done: archived ${archived}, skipped ${skipped} already done, failed ${failed}${failedIds.length ? ` (props ${failedIds.join(", ")})` : ""}`);
  return failed;
}

async function main() {
  const state = await store.getWorkerState({ proposals: {}, lastPoll: null });
  if (!store.isPersistent()) {
    log(
      "WARNING: no Upstash store configured, state lives in local files only. " +
      "On a fresh host (e.g. GitHub Actions) every run treats all proposals as new."
    );
  }
  log(
    `Pnyx worker starting (realm: ${cfg.realmPath || "not deployed yet"}, ` +
    `poll every ${cfg.pollMinutes}m, groq: ${cfg.groqKey ? "on" : "extractive fallback"}, ` +
    `telegram: ${cfg.botToken ? "on" : "off"}, ` +
    `store: ${store.isPersistent() ? "Upstash Redis" : "local files"})`
  );
  if (BACKFILL) {
    const failed = await runBackfill();
    if (failed > 0) {
      log(`backfill finished with ${failed} failure(s); re-run to pick up the remainder`);
      process.exitCode = 1;
    }
    return;
  }
  if (ONCE) {
    const n = await pollOnce(state);
    log(`one poll done, ${n} event(s)`);
    return;
  }
  for (;;) {
    try {
      const n = await pollOnce(state);
      log(`poll done, ${n} event(s)`);
    } catch (err) {
      log("poll failed:", err.message);
    }
    await new Promise((r) => setTimeout(r, cfg.pollMinutes * 60_000));
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { pollOnce, runBackfill, buildDigestText, extractiveSummary, summarize, summarizeBackfill, cfg };
