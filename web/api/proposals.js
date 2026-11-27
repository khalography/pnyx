// web/api/proposals.js - Vercel serverless function.
//
// Proxies the GovDAO gnoweb pages server-side so the browser never has
// to fetch gno.land directly (which would hit CORS). Two shapes:
//
//   GET /api/proposals          live proposals, page 1 (5 newest)
//   GET /api/proposals?page=2   live proposals, page N
//   GET /api/proposals?id=43    one proposal: detail + votes, the
//                               worker's latest what-changes summary
//                               (extractive fallback when the worker
//                               has not digested it yet), and the vote
//                               snapshot (leader, margin, close,
//                               per-tier counts).
//
// Response is JSON. Errors come back as { error: "..." } with a 502,
// so the page can say so instead of failing silently.

const govdao = require("./govdao");
const store = require("./store");

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "s-maxage=60, stale-while-revalidate=120");
  res.setHeader("Content-Type", "application/json");
  try {
    const url = new URL(req.url, "http://localhost");
    const id = url.searchParams.get("id");
    if (id) {
      const pid = Number(id);
      if (!Number.isInteger(pid) || pid <= 0) {
        res.status(400).json({ error: "id must be a positive proposal number" });
        return;
      }
      const [detail, votes] = await Promise.all([
        govdao.fetchProposalDetail(pid),
        govdao.fetchProposalVotes(pid).catch(() => null),
      ]);
      // The worker's latest what-changes text, if it has digested this
      // proposal. A store failure must not break the response: fall
      // back to the extractive version built from the live detail.
      let whatChanges = null;
      try {
        const state = await store.getWorkerState(null);
        const entry = state && state.proposals && state.proposals[pid];
        whatChanges = (entry && entry.whatChanges) || null;
      } catch {
        whatChanges = null;
      }
      res.status(200).json({
        proposal: detail,
        votes,
        voteSnapshot: govdao.voteSnapshot(detail, votes),
        whatChanges: whatChanges || govdao.extractiveWhatChanges(detail),
      });
      return;
    }
    const page = Number(url.searchParams.get("page") || 1) || 1;
    const proposals = await govdao.fetchListPage(page);
    res.status(200).json({ page, proposals });
  } catch (err) {
    res.status(502).json({ error: `GovDAO pages unreachable: ${err.message}` });
  }
};
