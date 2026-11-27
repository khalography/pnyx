// web/api/telegram.js - Vercel serverless handler for Telegram webhooks.
//
// Telegram POSTs each update here; the handler verifies the secret
// token, runs the update through the shared commands (web/api/commands.js)
// and answers 200. The reply itself goes out as a separate sendMessage
// call, so the webhook stays stateless: no getUpdates offset, no local
// files. Subscriber state lives in the shared store (web/api/store.js).
//
// Env vars:
//   TELEGRAM_BOT_TOKEN        required, the token BotFather gave.
//   TELEGRAM_WEBHOOK_SECRET   secret set on the webhook (see README).
//                             When set, the X-Telegram-Bot-Api-Secret-Token
//                             header must match it exactly, else 401.
//                             When unset, updates are accepted with a
//                             warning logged; set it before going live.
//   REALM_PATH                optional, only used to link the digest realm.
//   UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN
//                             the subscriber store. On Vercel (VERCEL=1)
//                             without them, /subscribe and /unsubscribe
//                             answer that subscriptions are not set up
//                             yet instead of writing to an ephemeral
//                             filesystem that would silently lose them.
//                             Locally the file fallback still applies.
//
// Set the webhook once the site is deployed and the bot exists:
//   curl "https://api.telegram.org/bot<token>/setWebhook?url=<site>/api/telegram&secret_token=<secret>"
// Delete the webhook (back to long-polling) with:
//   curl "https://api.telegram.org/bot<token>/deleteWebhook"

const store = require("./store");
const { createHandler } = require("./commands");

// Vercel parses JSON bodies into req.body for serverless functions, but
// be liberal: accept an already-parsed object, a JSON string, or a raw
// stream, so the handler also works under `vercel dev` and in tests.
async function readBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === "object") return req.body;
    if (typeof req.body === "string") return JSON.parse(req.body);
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  return JSON.parse(text);
}

function secretMatches(req) {
  const expected = process.env.TELEGRAM_WEBHOOK_SECRET || "";
  if (!expected) {
    console.warn("TELEGRAM_WEBHOOK_SECRET is not set; accepting updates without verification. Set it before going live.");
    return true;
  }
  const got = req.headers["x-telegram-bot-api-secret-token"] || "";
  if (got.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= got.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

async function telegramSend(chatId, text) {
  const token = process.env.TELEGRAM_BOT_TOKEN || "";
  // Plain text, no parse mode: proposal titles and descriptions can hold
  // any characters, and escaping them for Markdown or HTML is not worth
  // the breakage risk in a digest bot.
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Telegram sendMessage HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
}

// On Vercel without the Upstash store, refuse to record subscriptions:
// the file fallback would write to an ephemeral filesystem and the
// subscription would vanish with the invocation. Locally (VERCEL unset)
// the file fallback still applies.
function guardedStore() {
  if (process.env.VERCEL !== "1" || store.isPersistent()) return store;
  const refuse = async () => {
    const err = new Error("Subscriber store is not configured on this host.");
    err.code = "STORE_NOT_PERSISTENT";
    throw err;
  };
  return { ...store, addSubscriber: refuse, removeSubscriber: refuse };
}

module.exports = async (req, res) => {
  if (req.method !== "POST") {
    res.status(405).json({ error: "method not allowed, POST a Telegram update" });
    return;
  }
  if (!secretMatches(req)) {
    res.status(401).json({ error: "bad webhook secret" });
    return;
  }
  if (!process.env.TELEGRAM_BOT_TOKEN) {
    res.status(500).json({ error: "TELEGRAM_BOT_TOKEN is not set" });
    return;
  }
  let update;
  try {
    update = await readBody(req);
  } catch (err) {
    res.status(400).json({ error: `bad update body: ${err.message}` });
    return;
  }
  const handler = createHandler({
    send: telegramSend,
    store: guardedStore(),
    realmPath: (process.env.REALM_PATH || "").trim(),
  });
  try {
    if (update && update.message) await handler.handleMessage(update.message);
  } catch (err) {
    // The reply already went out (or failed) inside the handler; answer
    // 200 so Telegram does not retry and double-send the update.
    console.error(new Date().toISOString(), "webhook handling failed:", err.message);
  }
  res.status(200).json({ ok: true });
};
