// worker/index.js - GovDAO Digest worker.
//
// Polls the GovDAO Render pages, spots new proposals, status changes and
// new votes, summarises each event, sends the digest on Telegram, and
// archives it on chain in the GovDAO Digest realm.
//
// Plain Node, no dependencies, no build step.
//
//   node worker/index.js          run the poll loop forever
//   node worker/index.js --once   run one poll and exit (cron / testing)
//
// Env vars (all optional except where noted):
//   REALM_PATH          gno.land/r/<address>/govdaodigest. Empty means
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
// poll, so usage stays tiny.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile, spawn } = require("child_process");
const govdao = require("./govdao");
const store = require("../web/api/store");

const ONCE = process.argv.includes("--once");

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

function firstSentences(text, n = 2) {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  if (!flat) return "";
  const parts = flat.match(/[^.!?]+[.!?]+["')]?/g) || [flat];
  return parts.slice(0, n).join(" ").trim();
}

// Extractive fallback: no LLM call, just the proposal's own words.
function extractiveSummary(p) {
  const lead = firstSentences(p.description, 2);
  const bits = [`Prop #${p.id} - ${p.title}.`, `By ${p.author || "unknown author"}.`];
  if (lead) bits.push(lead);
  bits.push(`Status: ${p.status}. YES ${p.yesPct ?? "?"}%, NO ${p.noPct ?? "?"}%, ABSTAIN ${p.abstainPct ?? "?"}%.`);
  return bits.join(" ");
}

async function groqSummary(p) {
  const prompt = [
    `Summarize this GovDAO proposal in plain English in 2-3 short sentences.`,
    `Say what it does, who it affects, and what a voter should know. No hype, no advice on how to vote.`,
    ``,
    `Title: ${p.title}`,
    `Author: ${p.author}`,
    `Description: ${p.description}`,
    `Status: ${p.status}. Votes: YES ${p.yesPct}%, NO ${p.noPct}%, ABSTAIN ${p.abstainPct}%.`,
  ].join("\n");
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
    if (!res.ok) throw new Error(`Groq HTTP ${res.status}`);
    const data = await res.json();
    const text = (data.choices && data.choices[0] && data.choices[0].message.content || "").trim();
    if (!text) throw new Error("Groq returned an empty summary");
    return text;
  } finally {
    clearTimeout(timer);
  }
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
        "-gas-fee", "5000ugnot",
        "-gas-wanted", "5000000",
        "-chainid", "onyx-1",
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

function buildDigestText(p, summary, kind) {
  const lines = [
    `GovDAO Digest - Prop #${p.id} ${kind === "new" ? "(new proposal)" : kind === "status" ? "(status change)" : "(new votes)"}`,
    ``,
    p.title,
    ``,
    summary,
    ``,
    `Author: ${p.author}`,
    `Status: ${p.status}`,
    `Votes: YES ${p.yesPct ?? "?"}%, NO ${p.noPct ?? "?"}%, ABSTAIN ${p.abstainPct ?? "?"}%`,
    `Read and vote: ${govdao.detailUrl(p.id)}`,
  ];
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
    // we have not looked in the last hour (that is how new votes show up).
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
    const full = { ...item, ...(detail || {}) };
    const votesSig = detail
      ? `${detail.yesPct}/${detail.noPct}/${detail.abstainPct}`
      : prev && prev.votesSig;
    const votesChanged = prev && prev.votesSig && votesSig !== prev.votesSig;

    state.proposals[item.id] = {
      ...full,
      votesSig,
      lastDetailFetch: (detail && detail.lastDetailFetch) || (prev && prev.lastDetailFetch) || 0,
      detail: detail || (prev && prev.detail) || null,
    };

    if (isNew) events.push({ kind: "new", proposal: state.proposals[item.id] });
    else if (statusChanged) events.push({ kind: "status", proposal: state.proposals[item.id] });
    else if (votesChanged) events.push({ kind: "votes", proposal: state.proposals[item.id] });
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
    const text = buildDigestText(p, summary, ev.kind);
    const digest = {
      proposalId: p.id,
      title: p.title,
      summary,
      text,
      hash: crypto.createHash("sha256").update(text).digest("hex"),
      kind: ev.kind,
      status: p.status,
      createdAt: new Date().toISOString(),
      archived: false,
    };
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
    saveJson(cfg.digestsFile, digests.slice(0, 50));
    log(`digest for prop #${p.id} (${ev.kind}) sent to ${targets.length} chat(s), archived=${digest.archived}`);
  }

  state.lastPoll = new Date().toISOString();
  await store.setWorkerState(state);
  return events.length;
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
    `GovDAO Digest worker starting (realm: ${cfg.realmPath || "not deployed yet"}, ` +
    `poll every ${cfg.pollMinutes}m, groq: ${cfg.groqKey ? "on" : "extractive fallback"}, ` +
    `telegram: ${cfg.botToken ? "on" : "off"}, ` +
    `store: ${store.isPersistent() ? "Upstash Redis" : "local files"})`
  );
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

module.exports = { pollOnce, buildDigestText, extractiveSummary, summarize, cfg };
