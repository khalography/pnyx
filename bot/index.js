// bot/index.js - GovDAO Digest Telegram bot, long-polling version.
//
// The commands live in ../web/api/commands.js and are shared with the
// Vercel webhook (web/api/telegram.js); this file only does the
// getUpdates loop. The webhook is the hosted path; this file is for
// local runs and testing.
//
// Commands:
//   /start            what this bot does
//   /subscribe        get each new digest in this chat
//   /unsubscribe      stop the digests
//   /proposals        live GovDAO proposals with their status
//   /proposal <id>    what changes if it passes, plus live votes by tier,
//                       with a vote link
//
// Plain Node, no dependencies.
//
//   TELEGRAM_BOT_TOKEN=... node bot/index.js
//
// Env vars:
//   TELEGRAM_BOT_TOKEN  required, the token BotFather gave for the NEW bot.
//   SUBSCRIBERS_FILE    JSON list of chat ids (default ./subscribers.json).
//                        Used only when the Upstash store is not configured.
//   STATE_FILE          getUpdates offset (default ./state.json).
//   GOVDAO_URL          GovDAO base URL (default the Onyx gnoweb URL).
//   REALM_PATH          gno.land/r/<address>/govdaodigest, used only to
//                       link the on-chain subscribe page. Optional.
//   UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN
//                       the shared subscriber store (web/api/store.js).
//                       When set, subscribers live in Upstash and are
//                       shared with the webhook and the worker; without
//                       them the local subscribers.json file is used.

const fs = require("fs");
const path = require("path");
const store = require("../web/api/store");
const { createHandler } = require("../web/api/commands");

const cfg = {
  botToken: process.env.TELEGRAM_BOT_TOKEN || "",
  stateFile: process.env.STATE_FILE || path.join(__dirname, "state.json"),
  realmPath: (process.env.REALM_PATH || "").trim(),
};

const API = () => `https://api.telegram.org/bot${cfg.botToken}`;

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

async function telegram(method, body) {
  const res = await fetch(`${API()}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Telegram ${method} HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  return res.json();
}

async function send(chatId, text) {
  // Plain text, no parse mode: proposal titles and descriptions can hold
  // any characters, and escaping them for Markdown or HTML is not worth
  // the breakage risk in a digest bot.
  await telegram("sendMessage", { chat_id: chatId, text });
}

async function pollLoop() {
  if (!cfg.botToken) {
    console.error("TELEGRAM_BOT_TOKEN is not set. Create the bot with BotFather, then run with the token in the environment.");
    process.exit(1);
  }
  const me = await telegram("getMe", {});
  log(`bot running as @${me.result.username} (${me.result.id})`);
  log(`subscriber store: ${store.isPersistent() ? "Upstash Redis" : "local subscribers.json"}`);
  const handler = createHandler({ send, store, realmPath: cfg.realmPath });
  const state = loadJson(cfg.stateFile, { offset: 0 });
  for (;;) {
    try {
      const res = await fetch(
        `${API()}/getUpdates?timeout=30&offset=${state.offset || 0}`,
        { signal: AbortSignal.timeout(40000) }
      );
      if (!res.ok) throw new Error(`getUpdates HTTP ${res.status}`);
      const data = await res.json();
      for (const update of data.result || []) {
        state.offset = update.update_id + 1;
        if (update.message) await handler.handleMessage(update.message);
      }
      saveJson(cfg.stateFile, state);
    } catch (err) {
      log("getUpdates failed:", err.message);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

if (require.main === module) {
  pollLoop().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { pollLoop };
