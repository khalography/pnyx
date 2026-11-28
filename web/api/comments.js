// web/api/comments.js - Vercel serverless function.
//
//   GET /api/comments?id=43    the GovDAO Forum thread for one proposal.
//
// Response is JSON: { proposalId, available, comments, count,
// forumUrl }. available is false while the forum realm is not deployed
// on Onyx: the fetch 404s, and the page shows a "discussion opens once
// the forum is live" note instead of an error. Other fetch failures
// come back as { error } with a 502.

const forum = require("./forum");

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "s-maxage=60, stale-while-revalidate=120");
  res.setHeader("Content-Type", "application/json");
  try {
    const url = new URL(req.url, "http://localhost");
    const id = url.searchParams.get("id");
    const pid = Number(id);
    if (!id || !Number.isInteger(pid) || pid < 0) {
      res.status(400).json({ error: "id must be a proposal number" });
      return;
    }
    try {
      const thread = await forum.fetchThread(pid);
      res.status(200).json({
        proposalId: pid,
        available: true,
        comments: thread.comments,
        count: thread.comments.length,
        forumUrl: forum.threadUrl(pid),
      });
    } catch (err) {
      if (err && err.status === 404) {
        res.status(200).json({
          proposalId: pid,
          available: false,
          comments: [],
          count: 0,
          forumUrl: forum.threadUrl(pid),
        });
        return;
      }
      throw err;
    }
  } catch (err) {
    res.status(502).json({ error: `Forum pages unreachable: ${err.message}` });
  }
};
