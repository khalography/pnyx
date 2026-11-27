// web/api/store.js - shared persistent store for GovDAO Digest.
//
// Upstash Redis over its REST API when UPSTASH_REDIS_REST_URL and
// UPSTASH_REDIS_REST_TOKEN are set, otherwise local JSON files. The
// Upstash free tier (pricing page: 500K commands/month, 250 MB, 1
// database; FAQ: 10,000 requests/day) is far above this project's use:
// 144 worker polls a day at a few commands each, plus a handful of bot
// commands. Vercel KV is the same Upstash service under a Vercel
// integration; a direct Upstash account is used instead so the GitHub
// Actions worker can reach the same store with the same two env vars.
//
// Keys:
//   govdao-digest:subscribers   Redis SET of Telegram chat ids
//   govdao-digest:worker-state  Redis STRING, JSON of the worker state
//
// The file fallback is for local runs only. It does NOT persist on
// Vercel serverless (ephemeral filesystem) or between GitHub Actions
// runs (fresh runner each time), so the webhook refuses /subscribe while
// unconfigured instead of silently losing the subscription, and the
// Actions workflow fails fast without the Upstash secrets.
//
// No dependencies, plain Node. Used by the webhook (web/api/telegram.js),
// the long-poll bot (bot/index.js) and the worker (worker/index.js).
// The webhook runs from web/ alone, so this file lives under web/api/;
// bot/ and worker/ require it by relative path.

const fs = require("fs");
const path = require("path");

const KEYS = {
  subscribers: "govdao-digest:subscribers",
  workerState: "govdao-digest:worker-state",
};

function config() {
  return {
    url: (process.env.UPSTASH_REDIS_REST_URL || "").replace(/\/+$/, ""),
    token: process.env.UPSTASH_REDIS_REST_TOKEN || "",
    subscribersFile:
      process.env.SUBSCRIBERS_FILE ||
      path.join(__dirname, "..", "..", "bot", "subscribers.json"),
    stateFile:
      process.env.STATE_FILE ||
      path.join(__dirname, "..", "..", "worker", "state.json"),
  };
}

function isPersistent() {
  const c = config();
  return Boolean(c.url && c.token);
}

// One Upstash REST call. The command goes as a JSON array in the POST
// body, e.g. ["SADD", "key", "member"]; the reply is { result, error }.
async function upstash(command) {
  const c = config();
  const res = await fetch(c.url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${c.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Upstash HTTP ${res.status}`);
  const data = await res.json();
  if (data.error) throw new Error(`Upstash: ${data.error}`);
  return data.result;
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

function normalizeChatId(entry) {
  const id = typeof entry === "number" ? entry : entry && entry.chat_id;
  const n = Number(id);
  return Number.isFinite(n) ? n : null;
}

async function getSubscribers() {
  if (isPersistent()) {
    const members = await upstash(["SMEMBERS", KEYS.subscribers]);
    return (Array.isArray(members) ? members : [])
      .map((m) => Number(m))
      .filter((n) => Number.isFinite(n));
  }
  const list = loadJson(config().subscribersFile, []);
  return (Array.isArray(list) ? list : [])
    .map(normalizeChatId)
    .filter((n) => n !== null);
}

async function addSubscriber(chatId) {
  const id = Number(chatId);
  if (!Number.isFinite(id)) return false;
  if (isPersistent()) {
    const added = await upstash(["SADD", KEYS.subscribers, String(id)]);
    return added === 1;
  }
  const file = config().subscribersFile;
  const list = loadJson(file, []);
  const arr = Array.isArray(list) ? list : [];
  if (arr.some((e) => normalizeChatId(e) === id)) return false;
  arr.push({ chat_id: id, subscribedAt: new Date().toISOString() });
  saveJson(file, arr);
  return true;
}

async function removeSubscriber(chatId) {
  const id = Number(chatId);
  if (!Number.isFinite(id)) return false;
  if (isPersistent()) {
    const removed = await upstash(["SREM", KEYS.subscribers, String(id)]);
    return removed === 1;
  }
  const file = config().subscribersFile;
  const list = loadJson(file, []);
  const arr = Array.isArray(list) ? list : [];
  const kept = arr.filter((e) => normalizeChatId(e) !== id);
  const removed = kept.length !== arr.length;
  saveJson(file, kept);
  return removed;
}

async function getWorkerState(fallback) {
  if (isPersistent()) {
    const raw = await upstash(["GET", KEYS.workerState]);
    if (!raw) return fallback;
    try {
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  }
  return loadJson(config().stateFile, fallback);
}

async function setWorkerState(state) {
  if (isPersistent()) {
    await upstash(["SET", KEYS.workerState, JSON.stringify(state)]);
    return;
  }
  saveJson(config().stateFile, state);
}

module.exports = {
  KEYS,
  isPersistent,
  getSubscribers,
  addSubscriber,
  removeSubscriber,
  getWorkerState,
  setWorkerState,
};
