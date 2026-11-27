// web/api/proposals.js - Vercel serverless function.
//
// Proxies the GovDAO gnoweb pages server-side so the browser never has
// to fetch gno.land directly (which would hit CORS). Two shapes:
//
//   GET /api/proposals          live proposals, page 1 (5 newest)
//   GET /api/proposals?page=2   live proposals, page N
//   GET /api/proposals?id=43    one proposal: detail + votes
//
// Response is JSON. Errors come back as { error: "..." } with a 502,
// so the page can say so instead of failing silently.

const govdao = require("./govdao");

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
      res.status(200).json({ proposal: detail, votes });
      return;
    }
    const page = Number(url.searchParams.get("page") || 1) || 1;
    const proposals = await govdao.fetchListPage(page);
    res.status(200).json({ page, proposals });
  } catch (err) {
    res.status(502).json({ error: `GovDAO pages unreachable: ${err.message}` });
  }
};
