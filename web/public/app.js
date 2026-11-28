// web/public/app.js - Pnyx explainer frontend.
//
// Renders live proposals from /api/proposals (the serverless proxy) and
// past digests from /digests.json (the file the worker updates). No
// framework, no build step. All text from the chain is escaped before it
// reaches the page: proposal titles and descriptions are untrusted input.

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function proposalCard(p) {
  return (
    '<div class="card">' +
    "<h3>Prop #" + p.id + " - " + escapeHtml(p.title) + "</h3>" +
    "<p>" + escapeHtml(p.author) + " &middot; " + escapeHtml(p.status) +
    " &middot; Tiers: " + escapeHtml(p.tiers) + "</p>" +
    '<p><a href="/proposal.html?id=' + p.id + '">What changes if it passes</a>' +
    " &middot; " +
    '<a href="https://latest.testnets.gno.land/r/gov/dao:' + p.id + '">Read and vote on gno.land</a></p>' +
    "</div>"
  );
}

function voteBar(yes, no, abstain) {
  if (typeof yes !== "number" || typeof no !== "number" || typeof abstain !== "number") return "";
  const clamp = (n) => Math.max(0, Math.min(100, n));
  return '<div class="votebar"><span class="vb-yes" style="width:' + clamp(yes) + '%"></span>' +
    '<span class="vb-no" style="width:' + clamp(no) + '%"></span>' +
    '<span class="vb-abstain" style="width:' + clamp(abstain) + '%"></span></div>';
}

function digestCard(d) {
  return (
    '<div class="card">' +
    "<h3>Prop #" + d.proposalId + " - " + escapeHtml(d.title) + "</h3>" +
    "<p>" + escapeHtml(d.summary) + "</p>" +
    (d.yesPct !== null && d.yesPct !== undefined
      ? "<p>Votes: YES " + d.yesPct + "%, NO " + d.noPct + "%, ABSTAIN " + d.abstainPct +
        "% (" + (d.voteTotal ?? "?") + " voter" + (d.voteTotal === 1 ? "" : "s") + ")" +
        (d.leader ? " - " + escapeHtml(d.leader) + " leads" : "") +
        (d.close ? ", close." : ".") + "</p>" +
        voteBar(d.yesPct, d.noPct, d.abstainPct)
      : "") +
    '<p class="muted">Digest kind: ' + escapeHtml(d.kind) +
    " &middot; Status: " + escapeHtml(d.status) +
    " &middot; " + escapeHtml(d.createdAt) +
    " &middot; Archived on chain: " + (d.archived ? "yes" : "not yet") + "</p>" +
    "<p>SHA-256: <code>" + escapeHtml(d.hash) + "</code></p>" +
    "</div>"
  );
}

async function loadLive() {
  const box = document.getElementById("live-proposals");
  try {
    const res = await fetch("/api/proposals");
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
    if (!data.proposals || data.proposals.length === 0) {
      box.innerHTML = '<div class="card muted">No proposals right now.</div>';
      return;
    }
    box.innerHTML = data.proposals.map(proposalCard).join("");
  } catch (err) {
    box.innerHTML =
      '<div class="card muted">Live proposals are unreachable right now (' +
      escapeHtml(err.message) +
      "). Try again in a bit.</div>";
  }
}

async function loadDigests() {
  const box = document.getElementById("past-digests");
  try {
    const res = await fetch("/digests.json");
    if (res.status === 404) {
      box.innerHTML = '<div class="card muted">No digests archived yet.</div>';
      return;
    }
    const data = await res.json();
    if (!Array.isArray(data) || data.length === 0) {
      box.innerHTML = '<div class="card muted">No digests archived yet.</div>';
      return;
    }
    box.innerHTML = data.slice(0, 10).map(digestCard).join("");
  } catch (err) {
    box.innerHTML =
      '<div class="card muted">Past digests are unreachable right now (' +
      escapeHtml(err.message) +
      "). Try again in a bit.</div>";
  }
}

loadLive();
loadDigests();
