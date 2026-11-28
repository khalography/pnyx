// forum.js - reading the GovDAO Forum realm (the discussion layer)
// off the live gnoweb Render pages. No dependencies, plain Node.
// Mirrors web/api/forum.js (same parsing, same page shapes). It is a
// copy, not a require, because Vercel deploys web/ on its own: api/
// functions cannot require files from worker/. If the forum page shape
// changes, update both files.
//
// Page shapes (verified live on a local gnodev chain 2026-11-28,
// same Render code as the Onyx deploy):
// - Home:  GET <base>. "Comments: N", "Burned: X.XXXXXX GNOT",
//   "Tips paid: X.XXXXXX GNOT", then a "Latest comments" list with
//   "Comment #<id> - Prop #<pid> - <text>" items.
// - Thread: GET <base>:proposal/<id> (colon, not a slash). One <h2>
//   "Comment #<id>" per comment, then the comment text paragraphs,
//   then a "By <code>author</code> - Tips: X.XXXXXX GNOT" line.
//
// The realm is live on Onyx under the dev address (deployed 2026-11-28;
// the Playground cannot target Onyx, so it went out through gnokey).
// If it ever 404s, callers must treat that as "forum not live yet",
// not as an error.

const DEFAULT_BASE =
  "https://latest.testnets.gno.land/r/g1ymjfurwadae8aa50gewt3330d3gdert5c4up38/pnyxforum";

function baseUrl() {
  return (process.env.FORUM_URL || DEFAULT_BASE).replace(/\/$/, "");
}

function threadUrl(id) {
  return `${baseUrl()}:proposal/${id}`;
}

function homeUrl() {
  return baseUrl();
}

async function fetchText(url, timeoutMs = 30000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { "user-agent": "pnyx-worker/1.0", accept: "text/html" },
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

// Keep only the realm's own rendered markdown. The <main> wrapper
// also holds a "Contents" sidebar that repeats the comment headings,
// so it must not be parsed.
function realmHtml(html) {
  const m = html.match(/<md-renderer[^>]*>([\s\S]*?)<\/md-renderer>/i);
  if (m) return m[1];
  const main = html.match(/<main[^>]*>([\s\S]*?)<\/main>/i);
  return main ? main[1] : html;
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

// The home list renders comment text through the realm's InlineText
// sanitizer, which backslash-escapes markdown punctuation ("." becomes
// "\."). Undo that for display; the thread page's Block output does
// not need it, but applying it there is harmless.
function unescapeMd(s) {
  return s.replace(/\\([\\`*_{}[\]()#+\-.!|])/g, "$1");
}

// Parse one thread page into { id, comments: [{ id, author, text,
// tipsGnot }] }, newest first. An empty thread parses to no comments.
function parseThreadPage(html, id) {
  const content = realmHtml(html);
  const chunks = content.split(/<h2[^>]*>/i);
  const comments = [];
  for (const chunk of chunks.slice(1)) {
    const head = chunk.match(/Comment #(\d+)<\/h2>/i);
    if (!head) continue;
    const body = chunk.slice(chunk.indexOf("</h2>") + 5);
    const paras = [...body.matchAll(/<p>([\s\S]*?)<\/p>/gi)]
      .map((m) => stripTags(m[1]))
      .filter(Boolean);
    if (paras.length === 0) continue;
    const byline = paras[paras.length - 1];
    const by = byline.match(/^By (g1[0-9a-z]+)\s*-\s*Tips: ([\d.]+) GNOT$/);
    if (!by) continue;
    const text = paras
      .slice(0, -1)
      .map(unescapeMd)
      .join("\n\n");
    comments.push({
      id: Number(head[1]),
      author: by[1],
      text,
      tipsGnot: Number(by[2]),
    });
  }
  return { id: Number(id), comments };
}

// Parse the home page into { count, burnedGnot, tipsGnot, latest: [{
// id, proposalId, text }] }, latest newest first.
function parseHomePage(html) {
  const content = realmHtml(html);
  const text = stripTags(content);
  const count = Number((text.match(/Comments:\s*(\d+)/) || [])[1] || 0);
  const burnedGnot = Number((text.match(/Burned:\s*([\d.]+) GNOT/) || [])[1] || 0);
  const tipsGnot = Number((text.match(/Tips paid:\s*([\d.]+) GNOT/) || [])[1] || 0);
  const latest = [...content.matchAll(/<li>Comment #(\d+) - Prop #(\d+) - ([\s\S]*?)<\/li>/gi)]
    .map((m) => ({
      id: Number(m[1]),
      proposalId: Number(m[2]),
      text: unescapeMd(stripTags(m[3])),
    }));
  return { count, burnedGnot, tipsGnot, latest };
}

async function fetchThread(id) {
  return parseThreadPage(await fetchText(threadUrl(id)), id);
}

async function fetchHome() {
  return parseHomePage(await fetchText(homeUrl()));
}

module.exports = {
  DEFAULT_BASE,
  baseUrl,
  threadUrl,
  homeUrl,
  fetchText,
  parseThreadPage,
  parseHomePage,
  fetchThread,
  fetchHome,
};
