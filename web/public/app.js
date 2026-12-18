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

// Speech bubble icon (Feather message-circle), inline SVG so it
// needs no font or image. The count next to it is filled in by
// fillCommentCounts after the cards render.
var COMMENT_ICON =
  '<svg class="comment-icon" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>';

function commentLink(id) {
  return (
    '<p class="comment-link"><a href="/proposal.html?id=' + id + '#discussion">' +
    COMMENT_ICON +
    ' <span class="comment-count" data-proposal-id="' + id + '">Discuss</span></a></p>'
  );
}

// Fill every comment count on the page from /api/comments. Each
// fetch runs in parallel after the cards render, and a failed one
// just leaves the link reading "Discuss", so a slow forum never
// blocks the proposal list.
async function fillCommentCounts() {
  var spans = Array.prototype.slice.call(document.querySelectorAll(".comment-count[data-proposal-id]"));
  await Promise.all(
    spans.map(async function (span) {
      var id = span.getAttribute("data-proposal-id");
      try {
        var res = await fetch("/api/comments?id=" + id);
        var data = await res.json();
        if (!res.ok || !data.available) return;
        var n = data.count || 0;
        span.textContent = n === 1 ? "1 comment" : n + " comments";
      } catch (err) {
        // Leave "Discuss" in place.
      }
    })
  );
}

function proposalCard(p) {
  return (
    '<div class="card">' +
    '<h3><a class="card-title-link" href="/proposal.html?id=' + p.id + '">Prop #' + p.id + " - " + escapeHtml(p.title) + "</a></h3>" +
    "<p>" + escapeHtml(p.author) + " &middot; " + escapeHtml(p.status) +
    " &middot; Tiers: " + escapeHtml(p.tiers) + "</p>" +
    '<p><a href="/proposal.html?id=' + p.id + '">What changes if it passes</a>' +
    " &middot; " +
    '<a href="https://gno.land/r/gov/dao:' + p.id + '" target="_blank" rel="noopener">Read and vote on gno.land</a></p>' +
    commentLink(p.id) +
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
    '<h3><a class="card-title-link" href="/proposal.html?id=' + d.proposalId + '">Prop #' + d.proposalId + " - " + escapeHtml(d.title) + "</a></h3>" +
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
    commentLink(d.proposalId) +
    "</div>"
  );
}

// How many live proposals the homepage shows before the rest go
// behind the "View all" button, mirroring the past digests list.
// GovDAO's list is paginated at 5 per page, so page 1 alone only
// ever shows the newest 5.
var LIVE_INITIAL = 6;

async function loadLive() {
  const box = document.getElementById("live-proposals");
  try {
    // Walk every list page until one comes back short or empty.
    // A short page is the last one; the 20-page cap is a safety
    // net so a broken pager can never loop forever. Duplicates
    // are dropped by id in case a page repeats an item.
    const all = [];
    const seen = new Set();
    for (let page = 1; page <= 20; page++) {
      const res = await fetch("/api/proposals?page=" + page);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
      const proposals = data.proposals || [];
      if (proposals.length === 0) break;
      for (const p of proposals) {
        if (!seen.has(p.id)) {
          seen.add(p.id);
          all.push(p);
        }
      }
      if (proposals.length < 5) break;
    }
    if (all.length === 0) {
      box.innerHTML = '<div class="card muted">No proposals right now.</div>';
      return;
    }
    const sorted = all.sort((a, b) => b.id - a.id);
    const total = sorted.length;
    const shown = sorted.slice(0, LIVE_INITIAL);
    const rest = sorted.slice(LIVE_INITIAL);
    var html = shown.map(proposalCard).join("");
    if (rest.length > 0) {
      html += '<div id="more-live-proposals" hidden>' + rest.map(proposalCard).join("") + "</div>";
      html += '<p class="muted live-count">Showing ' + shown.length + " of " + total + " proposals.</p>";
      html += '<button type="button" class="more-btn" id="live-more-btn" aria-expanded="false">View all ' + total + " proposals</button>";
    }
    box.innerHTML = html;
    var btn = document.getElementById("live-more-btn");
    if (btn) {
      btn.addEventListener("click", function () {
        var more = document.getElementById("more-live-proposals");
        var count = box.querySelector(".live-count");
        var expanded = more.hidden === false;
        more.hidden = expanded;
        btn.setAttribute("aria-expanded", String(!expanded));
        btn.textContent = expanded ? "View all " + total + " proposals" : "Show fewer proposals";
        if (count) {
          count.textContent = expanded
            ? "Showing " + shown.length + " of " + total + " proposals."
            : "Showing all " + total + " proposals.";
        }
      });
    }
    fillCommentCounts();
  } catch (err) {
    box.innerHTML =
      '<div class="card muted">Live proposals are unreachable right now (' +
      escapeHtml(err.message) +
      "). Try again in a bit.</div>";
  }
}

// How many past digests the homepage shows before the rest go
// behind the "View all" button. The full list keeps growing,
// so showing them all makes the page very long.
var DIGESTS_INITIAL = 6;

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
    const sorted = [...data].sort((a, b) => b.proposalId - a.proposalId);
    const total = sorted.length;
    const shown = sorted.slice(0, DIGESTS_INITIAL);
    const rest = sorted.slice(DIGESTS_INITIAL);
    var html = shown.map(digestCard).join("");
    if (rest.length > 0) {
      html += '<div id="more-digests" hidden>' + rest.map(digestCard).join("") + "</div>";
      html += '<p class="muted digest-count">Showing ' + shown.length + " of " + total + " digests.</p>";
      html += '<button type="button" class="more-btn" id="digests-more-btn" aria-expanded="false">View all ' + total + " digests</button>";
    }
    box.innerHTML = html;
    var btn = document.getElementById("digests-more-btn");
    if (btn) {
      btn.addEventListener("click", function () {
        var more = document.getElementById("more-digests");
        var count = box.querySelector(".digest-count");
        var expanded = more.hidden === false;
        more.hidden = expanded;
        btn.setAttribute("aria-expanded", String(!expanded));
        btn.textContent = expanded ? "View all " + total + " digests" : "Show fewer digests";
        if (count) {
          count.textContent = expanded
            ? "Showing " + shown.length + " of " + total + " digests."
            : "Showing all " + total + " digests.";
        }
      });
    }
    fillCommentCounts();
  } catch (err) {
    box.innerHTML =
      '<div class="card muted">Past digests are unreachable right now (' +
      escapeHtml(err.message) +
      "). Try again in a bit.</div>";
  }
}

loadLive();
loadDigests();
