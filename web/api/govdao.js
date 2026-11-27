// NOTE: this file mirrors worker/govdao.js (same parsing, same page
// shapes). It is a copy, not a require, because Vercel deploys web/
// on its own: api/ functions cannot require files from worker/.
// If the GovDAO page shape changes, update both files.

// govdao.js - reading GovDAO (gno.land/r/gov/dao) off the live gnoweb
// Render pages. No dependencies, plain Node. Used by the worker and the
// Telegram bot.
//
// Page shapes (verified live 2026-11-27 on Onyx, chain-id onyx-1):
// - List:  GET <base> and <base>?page=N, 5 proposals per page, newest first.
//   Each item renders as a heading "Prop #<id> - <title>" with an Author,
//   a Status (ACCEPTED / REJECTED / ACTIVE) and "Tiers eligible to vote".
// - Detail: GET <base>:<id> (colon, not a slash). Title, author, the
//   proposal description, executor info, then a Stats block with
//   "PROPOSAL HAS BEEN ACCEPTED" / "PROPOSAL HAS BEEN DENIED" /
//   "Proposal is open for votes" and YES/NO/ABSTAIN PERCENT lines.
// - Votes: GET <base>:<id>/votes. "Proposal #<id> - Vote List" then
//   "YES from T1 (VPPM 3):" style headers with voter names under each.
//
// GovDAO proposals have NO deadline field, so nothing here parses one.

const DEFAULT_BASE = "https://latest.testnets.gno.land/r/gov/dao";

function baseUrl() {
  return (process.env.GOVDAO_URL || DEFAULT_BASE).replace(/\/$/, "");
}

function listUrl(page) {
  const base = baseUrl();
  return page && page > 1 ? `${base}?page=${page}` : base;
}

function detailUrl(id) {
  return `${baseUrl()}:${id}`;
}

function votesUrl(id) {
  return `${baseUrl()}:${id}/votes`;
}

async function fetchText(url, timeoutMs = 30000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { "user-agent": "govdao-digest-worker/1.0", accept: "text/html" },
    });
    if (!res.ok) {
      const err = new Error(`GET ${url} -> HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

// Keep only the <main> content so the "Contents" nav (which repeats the
// proposal titles) does not create duplicate entries.
function mainHtml(html) {
  const m = html.match(/<main[^>]*>([\s\S]*?)<\/main>/i);
  return m ? m[1] : html;
}

function stripTags(s) {
  return s
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/[ \t]+/g, " ")
    .trim();
}

// Parse one list page into [{ id, title, author, status, tiers }].
function parseListPage(html) {
  const main = mainHtml(html);
  // Each item is an <h3> holding a link to /r/gov/dao:<id>, followed by
  // paragraphs with Author, Status and Tiers. Split on the headings.
  const chunks = main.split(/<h3[^>]*>/i);
  const out = [];
  for (const chunk of chunks.slice(1)) {
    const head = chunk.match(
      /<a href="\/r\/gov\/dao:(\d+)">Prop #\d+ - (.*?)<\/a>\s*<\/h3>/i
    );
    if (!head) continue;
    const id = Number(head[1]);
    const title = stripTags(head[2]);
    const body = chunk.slice(chunk.indexOf("</h3>") + 5);
    const author = (body.match(/Author:\s*<a[^>]*>(@[A-Za-z0-9_-]+)/i) || [])[1] || "";
    const status = (body.match(/Status:\s*([A-Z]+)/) || [])[1] || "UNKNOWN";
    const tiers = (body.match(/Tiers eligible to vote:\s*([^<]+)/) || [])[1] || "";
    out.push({
      id,
      title,
      author,
      status,
      tiers: tiers.trim(),
    });
  }
  return out;
}

// Parse one detail page into { id, title, author, description,
// executorRealm, status, tiers, yesPct, noPct, abstainPct, deniedReason }.
function parseDetailPage(html, id) {
  const main = mainHtml(html);
  const titleMatch = main.match(
    /<h2[^>]*>Prop #\d+ - (.*?)<\/h2>/i
  );
  const title = titleMatch ? stripTags(titleMatch[1]) : "";
  const authorMatch = main.match(/Author:\s*<a[^>]*>(@[^<]+)</i);
  const author = authorMatch ? authorMatch[1] : "";

  // Description: the <p> blocks after the Author paragraph, up to the
  // executor heading (<h2>), the "Executor created in:" line, the <hr>
  // before Stats, or the Stats heading. The executor block is not part
  // of the description.
  let description = "";
  const authorEnd = main.search(/<\/p>/i);
  if (authorEnd !== -1) {
    const rest = main.slice(authorEnd + 4);
    const stopAt = rest.search(/<h2|<hr|<h3[^>]*id="stats"|Executor created in:/i);
    const descHtml = stopAt === -1 ? rest : rest.slice(0, stopAt);
    const paras = [...descHtml.matchAll(/<p>([\s\S]*?)<\/p>/gi)]
      .map((m) => stripTags(m[1]))
      .filter(Boolean);
    description = paras.join("\n\n");
  }

  const executorRealm =
    (main.match(/Executor created in:\s*<code>([^<]+)<\/code>/i) || [])[1] || "";

  const statsMatch = main.match(/<h3[^>]*id="stats"[^>]*>([\s\S]*?)<\/ul>/i);
  const statsText = statsMatch ? stripTags(statsMatch[1]) : "";
  let status = "ACTIVE";
  if (/PROPOSAL HAS BEEN ACCEPTED/.test(statsText)) status = "ACCEPTED";
  else if (/PROPOSAL HAS BEEN DENIED/.test(statsText)) status = "REJECTED";
  const tiers = (statsText.match(/Tiers eligible to vote:\s*([^\n]+)/) || [])[1] || "";
  const pct = (label) => {
    const m = statsText.match(new RegExp(label + " PERCENT:\\s*(\\d+)%"));
    return m ? Number(m[1]) : null;
  };
  const deniedReason =
    (statsText.match(/REASON:\s*(.+)$/m) || [])[1] || "";

  return {
    id: Number(id),
    title,
    author,
    description,
    executorRealm,
    status,
    tiers: tiers.trim(),
    yesPct: pct("YES"),
    noPct: pct("NO"),
    abstainPct: pct("ABSTAIN"),
    deniedReason,
  };
}

// Parse one votes page into { id, votes: { YES: [{tier, voters}],
// NO: [...], ABSTAIN: [...] }, total }.
function parseVotesPage(html, id) {
  const main = mainHtml(html);
  const text = stripTags(main);
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const votes = { YES: [], NO: [], ABSTAIN: [] };
  let current = null;
  for (const line of lines) {
    const head = line.match(/^(YES|NO|ABSTAIN) from (T\d) \(VPPM (\d+)\):$/);
    if (head) {
      current = { option: head[1], tier: head[2], vppm: Number(head[3]), voters: [] };
      votes[head[1]].push(current);
      continue;
    }
    if (/^Proposal #\d+ - Vote List$/.test(line)) continue;
    if (current && /^(@[A-Za-z0-9_-]+|g1[0-9a-z]+)$/.test(line)) {
      current.voters.push(line);
    }
  }
  const total = Object.values(votes)
    .flat()
    .reduce((n, g) => n + g.voters.length, 0);
  return { id: Number(id), votes, total };
}

async function fetchListPage(page) {
  return parseListPage(await fetchText(listUrl(page)));
}

// Fetch list pages 1..maxPages until a page comes back short (fewer
// than 5 items) or empty. Returns proposals newest first.
async function fetchAllProposals(maxPages = 10) {
  const all = [];
  for (let page = 1; page <= maxPages; page++) {
    const items = await fetchListPage(page);
    all.push(...items);
    if (items.length < 5) break;
  }
  const seen = new Set();
  return all.filter((p) => {
    if (seen.has(p.id)) return false;
    seen.add(p.id);
    return true;
  });
}

async function fetchProposalDetail(id) {
  return parseDetailPage(await fetchText(detailUrl(id)), id);
}

async function fetchProposalVotes(id) {
  return parseVotesPage(await fetchText(votesUrl(id)), id);
}

// Summarise one proposal's vote position from its detail page and its
// votes page. Leader and margin come from the detail page's overall
// percentages (the authoritative outcome, computed from the current
// member set); per-tier counts come from the votes page. "Close" means
// the top two options are within 10 points. Fields are null when the
// numbers are not available (e.g. the detail fetch failed).
function voteSnapshot(detail, votes) {
  const yes = detail ? detail.yesPct : null;
  const no = detail ? detail.noPct : null;
  const ab = detail ? detail.abstainPct : null;
  const counts = { YES: {}, NO: {}, ABSTAIN: {} };
  let total = 0;
  if (votes && votes.votes) {
    for (const opt of ["YES", "NO", "ABSTAIN"]) {
      for (const g of votes.votes[opt] || []) {
        counts[opt][g.tier] = (counts[opt][g.tier] || 0) + g.voters.length;
        total += g.voters.length;
      }
    }
  }
  const totals = {};
  for (const opt of ["YES", "NO", "ABSTAIN"]) {
    totals[opt] = Object.values(counts[opt]).reduce((a, b) => a + b, 0);
  }
  let leader = null;
  let margin = null;
  if (typeof yes === "number" && typeof no === "number" && typeof ab === "number") {
    const ranked = [["YES", yes], ["NO", no], ["ABSTAIN", ab]].sort((a, b) => b[1] - a[1]);
    if (ranked[0][1] > 0) {
      leader = ranked[0][0];
      margin = ranked[0][1] - ranked[1][1];
    }
  }
  return {
    yesPct: yes,
    noPct: no,
    abstainPct: ab,
    total,
    counts,
    totals,
    leader,
    margin,
    close: leader !== null && margin !== null && margin <= 10,
  };
}

// Compare two snapshots and say whether the change is worth a digest.
// A votes digest goes out only when the move matters: the leader
// flipped, the margin moved by 10 points or more, the first votes
// landed, or the proposal became close. Anything smaller is recorded
// silently, so one new vote on a 100-0 proposal does not ping everyone.
// Returns { reasons } or null.
function voteEvent(prev, next) {
  if (!prev || !next) return null;
  const same =
    next.total === prev.total &&
    next.yesPct === prev.yesPct &&
    next.noPct === prev.noPct &&
    next.abstainPct === prev.abstainPct;
  if (same) return null;
  const reasons = [];
  if (prev.total === 0 && next.total > 0) reasons.push("first votes");
  if (prev.leader && next.leader && prev.leader !== next.leader) {
    reasons.push(`leader flipped to ${next.leader}`);
  }
  if (
    prev.margin !== null && prev.margin !== undefined &&
    next.margin !== null && next.margin !== undefined &&
    Math.abs(next.margin - prev.margin) >= 10
  ) {
    reasons.push("margin moved 10+ points");
  }
  if (!prev.close && next.close) reasons.push("now close");
  if (reasons.length === 0) return null;
  return { reasons };
}

// What changes if this proposal passes, from the proposal's own words
// only (no LLM). Used when no Groq key is set, and as the live fallback
// in the bot and the web page for a proposal the worker has not digested
// yet. It states the description's own first sentences and what the
// executor will run; it never invents an implication.
function extractiveWhatChanges(p) {
  const flat = String((p && p.description) || "").replace(/\s+/g, " ").trim();
  const parts = flat.match(/[^.!?]+[.!?]+["')]?/g) || (flat ? [flat] : []);
  const bits = parts.slice(0, 2).join(" ").trim();
  const out = [];
  if (bits) out.push(bits);
  if (p && p.executorRealm) out.push(`If it passes, the executor ${p.executorRealm} runs it.`);
  return out.join(" ") || "The proposal text does not say what changes.";
}

module.exports = {
  DEFAULT_BASE,
  baseUrl,
  listUrl,
  detailUrl,
  votesUrl,
  fetchText,
  parseListPage,
  parseDetailPage,
  parseVotesPage,
  fetchListPage,
  fetchAllProposals,
  fetchProposalDetail,
  fetchProposalVotes,
  voteSnapshot,
  voteEvent,
  extractiveWhatChanges,
};
