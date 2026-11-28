// web/api/commands.js - the Telegram bot's commands, shared by the
// long-poll bot (bot/index.js) and the Vercel webhook (web/api/telegram.js).
//
// Create a handler with the pieces that differ between the two:
//
//   createHandler({ send, store, realmPath })
//     send(chatId, text)  - delivers one message (Telegram sendMessage)
//     store               - the subscriber store (web/api/store.js)
//     realmPath           - optional, only used to link the digest realm
//
// handleMessage(msg) then runs one incoming Telegram message through
// the commands. All subscriber state goes through the store, so the
// webhook stays stateless. A store that throws with code
// STORE_NOT_PERSISTENT (the webhook's guard when Upstash is not
// configured on Vercel) gets a plain-English reply instead of the
// generic failure message.
//
// Why the bot keeps its own subscriber list: subscribing on chain means
// calling the realm's Subscribe as the subscriber's own wallet, which the
// bot cannot do for someone else (caller auth binds to the signing key).
// Anyone who also wants to be on the realm's registry can call Subscribe
// on the realm page with their own Adena wallet; the web explainer links
// to it.

const govdao = require("./govdao");
const forum = require("./forum");

function helpText() {
  return [
    "Pnyx - what changes if a GovDAO proposal passes, on Gno.land.",
    "",
    "/subscribe - get each new digest in this chat",
    "/unsubscribe - stop the digests",
    "/proposals - live GovDAO proposals with their status",
    "/proposal <id> - what changes if it passes, plus live votes by tier, with a vote link",
    "/discuss <id> - the on-chain discussion for one proposal, with a link to post",
    "",
    "GovDAO proposals have no deadline: they stay open until accepted or denied.",
    "The digest covers new proposals, status changes, and vote movement that matters: a leader flip, a margin move of 10 points or more, first votes, or a proposal becoming close.",
  ].join("\n");
}

function formatProposalsList(items) {
  const lines = ["Live GovDAO proposals (newest first):", ""];
  for (const p of items) {
    lines.push(`Prop #${p.id} - ${p.title}`);
    lines.push(`  ${p.author} - ${p.status} - YES/NO/ABSTAIN votes on the detail page`);
    lines.push(`  ${govdao.detailUrl(p.id)}`);
    lines.push("");
  }
  lines.push("Use /proposal <id> for one proposal in plain English.");
  return lines.join("\n");
}

function formatProposalDetail(p, votes, realmPath, whatChanges) {
  const lines = [
    `Prop #${p.id} - ${p.title}`,
    ``,
  ];
  if (whatChanges) lines.push(`What changes if this passes:`, whatChanges, ``);
  lines.push(
    `Author: ${p.author}`,
    `Status: ${p.status}`,
  );
  if (p.deniedReason) lines.push(`Denial reason: ${p.deniedReason}`);
  lines.push(`Tiers able to vote: ${p.tiers}`);
  lines.push(
    `Votes: YES ${p.yesPct ?? "?"}%, NO ${p.noPct ?? "?"}%, ABSTAIN ${p.abstainPct ?? "?"}%`
  );
  if (p.executorRealm) lines.push(`Executor: ${p.executorRealm}`);
  lines.push(``);
  if (p.description) lines.push(p.description, ``);
  if (votes) {
    const snap = govdao.voteSnapshot(p, votes);
    lines.push(`Voters so far: ${snap.total} (YES ${snap.totals.YES}, NO ${snap.totals.NO}, ABSTAIN ${snap.totals.ABSTAIN})`);
    for (const tier of ["T1", "T2", "T3"]) {
      const y = snap.counts.YES[tier] || 0;
      const n = snap.counts.NO[tier] || 0;
      const a = snap.counts.ABSTAIN[tier] || 0;
      lines.push(`${tier}: YES ${y}, NO ${n}, ABSTAIN ${a}`);
    }
    if (snap.leader && snap.margin !== null) {
      lines.push(
        snap.close
          ? `${snap.leader} leads by ${snap.margin} points - this one is close.`
          : `${snap.leader} leads by ${snap.margin} points.`
      );
    }
    for (const opt of ["YES", "NO", "ABSTAIN"]) {
      for (const g of votes.votes[opt]) {
        if (g.voters.length) lines.push(`${opt} ${g.tier}: ${g.voters.join(", ")}`);
      }
    }
    lines.push(``);
  }
  lines.push(`Read and vote: ${govdao.detailUrl(p.id)}`);
  lines.push(`(The vote buttons live on that page. Connect Adena to sign your vote.)`);
  if (realmPath) {
    lines.push(`Digest realm: https://latest.testnets.gno.land/r/${realmPath.replace(/^gno\.land\/r\//, "")}`);
  }
  return lines.join("\n");
}

function formatThread(thread, id) {
  const lines = [`Discussion - Prop #${id}`, ``];
  if (thread.comments.length === 0) {
    lines.push("No comments yet. Be the first to post.");
  } else {
    for (const c of thread.comments.slice(0, 5)) {
      lines.push(`#${c.id} by ${c.author}: ${c.text}`);
      lines.push(`Tips: ${c.tipsGnot.toFixed(6)} GNOT`);
      lines.push(``);
    }
    if (thread.comments.length > 5) {
      lines.push(`...and ${thread.comments.length - 5} more.`);
    }
  }
  lines.push(`Post a comment (0.25 GNOT, burned): ${forum.threadUrl(id)}`);
  return lines.join("\n");
}

function createHandler({ send, store, realmPath }) {
  const realm = (realmPath || "").trim();

  // The worker's latest what-changes text for one proposal, if it has
  // digested it. A store failure here must not break the command: the
  // caller falls back to the extractive version.
  async function storedWhatChanges(id) {
    try {
      const state = await store.getWorkerState(null);
      const entry = state && state.proposals && state.proposals[id];
      return (entry && entry.whatChanges) || null;
    } catch {
      return null;
    }
  }

  async function handleMessage(msg) {
    const chatId = msg.chat && msg.chat.id;
    const text = (msg.text || "").trim();
    if (!chatId || !text.startsWith("/")) return;
    const [cmd, ...rest] = text.split(/\s+/);
    const arg = rest.join(" ").trim();

    try {
      if (cmd === "/start") {
        await send(chatId, helpText());
      } else if (cmd === "/subscribe") {
        const added = await store.addSubscriber(chatId);
        await send(
          chatId,
          added
            ? "Subscribed. You will get each new Pnyx digest here as it is published."
            : "You are already subscribed."
        );
      } else if (cmd === "/unsubscribe") {
        const removed = await store.removeSubscriber(chatId);
        await send(
          chatId,
          removed ? "Unsubscribed. No more digests." : "You were not subscribed."
        );
      } else if (cmd === "/proposals") {
        const items = await govdao.fetchListPage(1);
        await send(chatId, formatProposalsList(items));
      } else if (cmd === "/proposal") {
        const id = Number(arg);
        if (!arg || !Number.isInteger(id) || id < 0) {
          await send(chatId, "Give a proposal number, like /proposal 43.");
          return;
        }
        const [detail, votes] = await Promise.all([
          govdao.fetchProposalDetail(id),
          govdao.fetchProposalVotes(id).catch(() => null),
        ]);
        const stored = await storedWhatChanges(id);
        const whatChanges = stored || govdao.extractiveWhatChanges(detail);
        await send(chatId, formatProposalDetail(detail, votes, realm, whatChanges));
      } else if (cmd === "/discuss") {
        const id = Number(arg);
        if (!arg || !Number.isInteger(id) || id < 0) {
          await send(chatId, "Give a proposal number, like /discuss 43.");
          return;
        }
        try {
          const thread = await forum.fetchThread(id);
          await send(chatId, formatThread(thread, id));
        } catch (err) {
          if (err && err.status === 404) {
            await send(
              chatId,
              "Discussion opens once the forum realm is live on Onyx. Posting will cost 0.25 GNOT, which is burned."
            );
            return;
          }
          throw err;
        }
      } else {
        await send(chatId, `Unknown command ${cmd}.\n\n${helpText()}`);
      }
    } catch (err) {
      if (err && err.code === "STORE_NOT_PERSISTENT") {
        try {
          await send(
            chatId,
            "Subscriptions are not set up yet. The bot owner still needs to connect the subscriber store."
          );
        } catch {
          // The send itself failed; nothing more to do.
        }
        return;
      }
      console.error(new Date().toISOString(), `handling ${cmd} failed:`, err.message);
      try {
        await send(chatId, "Sorry, that failed. The GovDAO pages may be unreachable right now. Try again in a bit.");
      } catch {
        // The send itself failed; nothing more to do.
      }
    }
  }

  return { handleMessage };
}

module.exports = { createHandler, helpText, formatProposalsList, formatProposalDetail };
