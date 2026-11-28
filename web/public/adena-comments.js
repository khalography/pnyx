// web/public/adena-comments.js - In-site forum commenting for Pnyx.
//
// Lets a visitor post a comment on a GovDAO proposal from the Pnyx
// website itself, signed in their own browser by their Adena wallet.
// Nothing here signs on the server: the visitor's wallet builds,
// signs and broadcasts the PostComment call, and the 0.25 GNOT fee
// comes from their own wallet.
//
// Adena API, verified against the official docs (docs.adena.app) and
// the @adena-wallet/sdk type definitions, 2026-11-28:
// - Detection: the Adena extension injects window.adena. If it is
//   missing, send the visitor to https://adena.app/ to install it.
// - Connect: adena.AddEstablish("Pnyx") (takes a plain site name
//   string), then adena.GetAccount() for the address. A connection
//   that already exists comes back as code 4001 ALREADY_CONNECTED,
//   which counts as success.
// - Network: adena.GetNetwork() returns { chainId, ... }. Pnyx
//   comments need chainId "onyx-1". adena.SwitchNetwork("onyx-1")
//   takes a plain chain id string. If the network is not added,
//   SwitchNetwork fails with code 4001 UNADDED_NETWORK; then call
//   adena.AddNetwork({ chainId, chainName, rpcUrl }) and switch again.
// - Post: adena.DoContract({ messages, gasFee, gasWanted }) with one
//   /vm.m_call message. The docs page shows a "tx" wrapper in its
//   top code block, but every concrete sample on the same page and
//   the SDK type TransactionParams use the flat form, so this file
//   uses the flat form: { messages, gasFee, gasWanted, memo? }.
//   The /vm.m_call value is { caller, send, pkg_path, func, args }.
//   The realm demands exactly 250000ugnot sent, so send is fixed.
// - Responses carry { code, status, type, message, data }. Code 0
//   with status "success" means the call worked. Code 4000 means
//   the user rejected it (TRANSACTION_REJECTED, CONNECTION_REJECTED
//   and friends). Code 4001 TRANSACTION_FAILED means Adena could
//   not run it. A DoContract success only means the transaction was
//   broadcast, so the form refreshes the comment list afterwards
//   and the new comment appearing is the real confirmation.
//
// The module attaches to window.PnyxComments in the browser and to
// module.exports under Node, so the same file can be driven by a
// jsdom simulation with a mocked window.adena. All wallet functions
// take the adena object as a parameter (defaulting to window.adena)
// for the same reason. No real wallet call is ever made by this
// file on its own: every call starts from a user click.

(function (root, factory) {
  if (typeof module !== "undefined" && module.exports) {
    module.exports = factory();
  } else {
    root.PnyxComments = factory();
  }
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  var FORUM_PKG_PATH =
    "gno.land/r/g1ymjfurwadae8aa50gewt3330d3gdert5c4up38/pnyxforum";
  var CHAIN_ID = "onyx-1";
  var CHAIN_NAME = "Onyx";
  var ONYX_RPC_URL = "https://rpc.onyx.testnets.gno.land:443";
  var POST_FEE_UGNOT = 250000;
  var POST_FEE_GNOT = "0.25";
  var MAX_COMMENT_LEN = 500; // characters, and also bytes (see validateComment)
  var GAS_FEE = 5000; // ugnot, matches the worker's proven ArchiveDigest call
  var GAS_WANTED = 5000000;
  var ADENA_INSTALL_URL = "https://adena.app/";
  var SITE_NAME = "Pnyx";

  // Byte length of a string, for the realm's 500 byte limit (Go
  // len(text) counts bytes, not characters).
  function byteLength(s) {
    if (typeof TextEncoder !== "undefined") {
      return new TextEncoder().encode(s).length;
    }
    var n = 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      n += c < 128 ? 1 : c < 2048 ? 2 : c < 65536 ? 3 : 4;
    }
    return n;
  }

  // Returns null when the text can be posted, else a plain message
  // explaining why not. No em dashes in user facing text.
  function validateComment(text) {
    if (!text || !text.trim()) return "Write something first.";
    if (text.length > MAX_COMMENT_LEN) {
      return "Comments are at most " + MAX_COMMENT_LEN + " characters.";
    }
    if (byteLength(text) > MAX_COMMENT_LEN) {
      return "That text is over " + MAX_COMMENT_LEN + " bytes once encoded. Shorten it a little.";
    }
    return null;
  }

  // The exact DoContract call for one comment. Kept pure so the
  // simulation can check every field without touching a wallet.
  function buildPostCommentTx(callerAddress, proposalId, text) {
    return {
      messages: [
        {
          type: "/vm.m_call",
          value: {
            caller: callerAddress,
            send: POST_FEE_UGNOT + "ugnot",
            pkg_path: FORUM_PKG_PATH,
            func: "PostComment",
            args: [String(proposalId), text],
          },
        },
      ],
      gasFee: GAS_FEE,
      gasWanted: GAS_WANTED,
    };
  }

  // Adena returns the transaction hash base64 encoded. Show it as
  // hex, the form explorers and the RPC take. Falls back to the raw
  // value when it is not valid base64.
  function txHashToHex(hash) {
    if (!hash) return "";
    try {
      var bin = atob(hash);
      var hex = "";
      for (var i = 0; i < bin.length; i++) {
        var h = bin.charCodeAt(i).toString(16);
        hex += h.length === 1 ? "0" + h : h;
      }
      return hex;
    } catch (e) {
      return String(hash);
    }
  }

  function shortAddr(a) {
    return a && a.length > 12 ? a.slice(0, 6) + "..." + a.slice(-4) : String(a || "");
  }

  function adenaOf(adena) {
    return adena || (typeof window !== "undefined" ? window.adena : null);
  }

  // Normalise an Adena response (or a thrown error) into either data
  // or a thrown error with a stable kind: "rejected" (code 4000, the
  // user said no), "locked" (code 2000), "no-account" (code 3002),
  // "not-connected" (code 1000), "unadded-network" (code 4001 with
  // type UNADDED_NETWORK) or "failed" (anything else).
  function unwrap(res, what) {
    if (!res || typeof res !== "object") {
      var e0 = new Error(what + " returned nothing usable.");
      e0.kind = "failed";
      throw e0;
    }
    if (res.status === "success" && (res.code === 0 || res.code === undefined)) {
      return res.data;
    }
    var e = new Error(res.message || (what + " failed."));
    if (res.code === 4000) e.kind = "rejected";
    else if (res.code === 2000) e.kind = "locked";
    else if (res.code === 3002) e.kind = "no-account";
    else if (res.code === 1000) e.kind = "not-connected";
    else if (res.code === 4001 && res.type === "UNADDED_NETWORK") e.kind = "unadded-network";
    else e.kind = "failed";
    e.code = res.code;
    e.type = res.type;
    throw e;
  }

  async function callAdena(aden, method, args, what) {
    var fn = aden && aden[method];
    if (typeof fn !== "function") {
      var e = new Error("Adena does not offer " + method + ".");
      e.kind = "failed";
      throw e;
    }
    try {
      return unwrap(await fn.apply(aden, args || []), what);
    } catch (err) {
      if (err && err.kind) throw err;
      var e2 = new Error((err && err.message) || (what + " failed."));
      e2.kind = "failed";
      throw e2;
    }
  }

  // Connect: establish the site connection, then read the account.
  // Returns { address, coins, chainId }. An already established
  // connection (4001 ALREADY_CONNECTED) counts as success.
  async function connectWallet(adena) {
    var aden = adenaOf(adena);
    if (!aden) {
      var e0 = new Error("Adena is not installed.");
      e0.kind = "not-installed";
      throw e0;
    }
    try {
      await callAdena(aden, "AddEstablish", [SITE_NAME], "Connect to Adena");
    } catch (err) {
      if (err.code === 4001 && err.type === "ALREADY_CONNECTED") {
        // Already connected to this site, carry on.
      } else {
        throw err;
      }
    }
    var account = await callAdena(aden, "GetAccount", [], "Get account");
    if (!account || !account.address) {
      var e = new Error("Adena returned no address.");
      e.kind = "failed";
      throw e;
    }
    return { address: account.address, coins: account.coins || "", chainId: account.chainId || "" };
  }

  // Read the wallet's current network. Returns the chain id string.
  async function currentChainId(adena) {
    var net = await callAdena(adenaOf(adena), "GetNetwork", [], "Get network");
    return (net && net.chainId) || "";
  }

  // Make sure Adena is on Onyx. Returns the chain id when it is.
  // Adds the network first when Adena has never seen it.
  async function ensureOnyxNetwork(adena) {
    var aden = adenaOf(adena);
    var chainId = await currentChainId(aden);
    if (chainId === CHAIN_ID) return chainId;
    try {
      await callAdena(aden, "SwitchNetwork", [CHAIN_ID], "Switch network");
    } catch (err) {
      if (err.kind === "unadded-network") {
        await callAdena(
          aden,
          "AddNetwork",
          [{ chainId: CHAIN_ID, chainName: CHAIN_NAME, rpcUrl: ONYX_RPC_URL }],
          "Add Onyx network"
        );
        await callAdena(aden, "SwitchNetwork", [CHAIN_ID], "Switch network");
      } else {
        throw err;
      }
    }
    chainId = await currentChainId(aden);
    if (chainId !== CHAIN_ID) {
      var e = new Error("Adena is still on " + (chainId || "an unknown network") + ".");
      e.kind = "failed";
      throw e;
    }
    return chainId;
  }

  // Post one comment. Returns { hash, height } on broadcast. A
  // success here only means the transaction was broadcast, so the
  // caller refreshes the comment list to confirm it landed.
  async function postComment(adena, address, proposalId, text) {
    var problem = validateComment(text);
    if (problem) {
      var e0 = new Error(problem);
      e0.kind = "invalid";
      throw e0;
    }
    var tx = buildPostCommentTx(address, proposalId, text);
    var res = await callAdena(adenaOf(adena), "DoContract", [tx], "Post comment");
    var data = res || {};
    return { hash: txHashToHex(data.hash || ""), height: data.height || "" };
  }

  // Friendly one line for a wallet error kind.
  function friendlyError(err) {
    if (!err) return "Something went wrong.";
    if (err.kind === "rejected") return "You rejected it in Adena. Nothing was posted.";
    if (err.kind === "locked") return "Adena is locked. Unlock it and try again.";
    if (err.kind === "no-account") return "Adena has no account yet. Create or restore one in Adena first.";
    if (err.kind === "not-connected") return "Adena is not connected to this site yet. Connect and try again.";
    if (err.kind === "not-installed") return "Adena is not installed.";
    if (err.kind === "invalid") return err.message || "That comment cannot be posted.";
    return err.message ? "Posting failed: " + err.message : "Posting failed.";
  }

  // Mount the comment form into container for one proposal.
  // options: { reloadComments: async function, adena?: object }.
  // reloadComments refreshes the comment list on the page and is
  // called after a successful post.
  function mountCommentForm(container, proposalId, options) {
    options = options || {};
    var reloadComments = options.reloadComments || function () { return Promise.resolve(); };
    var aden = adenaOf(options.adena);
    var state = { address: null, chainId: "", busy: false };

    var wrap = document.createElement("div");
    wrap.className = "comment-form";
    var head = document.createElement("h4");
    head.textContent = "Post a comment";
    wrap.appendChild(head);

    var walletLine = document.createElement("p");
    walletLine.className = "muted comment-wallet";
    wrap.appendChild(walletLine);

    var textarea = document.createElement("textarea");
    textarea.rows = 4;
    textarea.maxLength = MAX_COMMENT_LEN;
    textarea.placeholder = "Share your take on this proposal. Keep it under 500 characters.";
    textarea.setAttribute("aria-label", "Your comment");
    wrap.appendChild(textarea);

    var metaRow = document.createElement("p");
    metaRow.className = "muted comment-meta";
    var counter = document.createElement("span");
    counter.className = "comment-counter";
    counter.textContent = "0/" + MAX_COMMENT_LEN;
    metaRow.appendChild(counter);
    wrap.appendChild(metaRow);

    var actions = document.createElement("div");
    actions.className = "comment-actions";
    var connectBtn = document.createElement("button");
    connectBtn.type = "button";
    connectBtn.className = "btn";
    connectBtn.textContent = "Connect Adena";
    var switchBtn = document.createElement("button");
    switchBtn.type = "button";
    switchBtn.className = "btn";
    switchBtn.textContent = "Switch to Onyx";
    var postBtn = document.createElement("button");
    postBtn.type = "button";
    postBtn.className = "btn";
    postBtn.textContent = "Post comment (" + POST_FEE_GNOT + " GNOT)";
    actions.appendChild(connectBtn);
    actions.appendChild(switchBtn);
    actions.appendChild(postBtn);
    wrap.appendChild(actions);

    var feeNote = document.createElement("p");
    feeNote.className = "muted comment-fee";
    feeNote.textContent = "Posting costs " + POST_FEE_GNOT + " GNOT, burned by the forum. A small gas fee applies on top.";
    wrap.appendChild(feeNote);

    var status = document.createElement("p");
    status.className = "comment-status";
    status.setAttribute("role", "status");
    wrap.appendChild(status);

    container.appendChild(wrap);

    function setStatus(text, kind) {
      status.textContent = text || "";
      status.className = "comment-status" + (kind ? " " + kind : "");
    }

    function refreshCounter() {
      var n = textarea.value.length;
      counter.textContent = n + "/" + MAX_COMMENT_LEN;
      var overBytes = byteLength(textarea.value) > MAX_COMMENT_LEN;
      counter.classList.toggle("over", overBytes);
      if (overBytes) {
        setStatus("That text is over " + MAX_COMMENT_LEN + " bytes once encoded. Shorten it a little.", "err");
      } else if (status.classList.contains("err") && status.textContent.indexOf("bytes once encoded") === 0) {
        setStatus("");
      }
      syncButtons();
    }

    function syncButtons() {
      var hasText = textarea.value.trim().length > 0;
      var overBytes = byteLength(textarea.value) > MAX_COMMENT_LEN;
      var connected = !!state.address;
      var onOnyx = state.chainId === CHAIN_ID;
      connectBtn.style.display = !aden || connected ? "none" : "";
      switchBtn.style.display = connected && !onOnyx ? "" : "none";
      postBtn.style.display = connected && onOnyx ? "" : "none";
      postBtn.disabled = state.busy || !hasText || overBytes;
      textarea.disabled = state.busy || !connected || !onOnyx;
      connectBtn.disabled = state.busy;
      switchBtn.disabled = state.busy;
    }

    function renderWalletLine() {
      if (!aden) {
        walletLine.innerHTML = "";
        var t = document.createTextNode("Adena is not installed. ");
        var a = document.createElement("a");
        a.href = ADENA_INSTALL_URL;
        a.target = "_blank";
        a.rel = "noopener";
        a.textContent = "Install Adena";
        walletLine.appendChild(t);
        walletLine.appendChild(a);
        walletLine.appendChild(document.createTextNode(" to post from here."));
        return;
      }
      if (!state.address) {
        walletLine.textContent = "Connect your Adena wallet to post. Your wallet signs the comment, nothing leaves your browser except the signed transaction.";
        return;
      }
      if (state.chainId !== CHAIN_ID) {
        walletLine.textContent = "Connected as " + shortAddr(state.address) + ", but Adena is on " + (state.chainId || "an unknown network") + ". Pnyx comments need the Onyx testnet.";
        return;
      }
      walletLine.textContent = "Connected as " + shortAddr(state.address) + " on Onyx.";
    }

    function render() {
      renderWalletLine();
      syncButtons();
    }

    textarea.addEventListener("input", refreshCounter);

    connectBtn.addEventListener("click", async function () {
      if (state.busy) return;
      state.busy = true;
      setStatus("Waiting for Adena...", "");
      render();
      try {
        var account = await connectWallet(aden);
        state.address = account.address;
        state.chainId = account.chainId || (await currentChainId(aden));
        if (state.chainId !== CHAIN_ID) {
          setStatus("Connected. Now switch Adena to the Onyx testnet to post.", "");
        } else {
          setStatus("");
        }
      } catch (err) {
        setStatus(friendlyError(err), "err");
      } finally {
        state.busy = false;
        render();
      }
    });

    switchBtn.addEventListener("click", async function () {
      if (state.busy) return;
      state.busy = true;
      setStatus("Waiting for Adena...", "");
      render();
      try {
        state.chainId = await ensureOnyxNetwork(aden);
        setStatus("");
      } catch (err) {
        setStatus(friendlyError(err), "err");
      } finally {
        state.busy = false;
        render();
      }
    });

    postBtn.addEventListener("click", async function () {
      if (state.busy) return;
      var text = textarea.value;
      var problem = validateComment(text);
      if (problem) {
        setStatus(problem, "err");
        return;
      }
      state.busy = true;
      setStatus("Waiting for Adena to sign...", "");
      render();
      try {
        var result = await postComment(aden, state.address, proposalId, text);
        textarea.value = "";
        refreshCounter();
        setStatus(
          "Comment sent" + (result.hash ? ". Tx: " + result.hash : ".") + " It can take a few seconds to show up below.",
          "ok"
        );
        try {
          await reloadComments();
        } catch (e) {
          // The comment was sent; a stale list is a display issue,
          // not a posting failure. Leave the success message up.
        }
        setTimeout(function () {
          reloadComments().catch(function () {});
        }, 4000);
      } catch (err) {
        setStatus(friendlyError(err), "err");
      } finally {
        state.busy = false;
        render();
      }
    });

    // If the wallet already knows this site, show the connected
    // state straight away instead of asking again.
    async function silentCheck() {
      if (!aden || typeof aden.GetAccount !== "function") {
        render();
        return;
      }
      try {
        var account = await callAdena(aden, "GetAccount", [], "Get account");
        if (account && account.address) {
          state.address = account.address;
          state.chainId = account.chainId || (await currentChainId(aden));
        }
      } catch (err) {
        // Not connected yet. The Connect button is the way in.
      }
      render();
    }

    // Keep the form honest when the visitor changes account or
    // network inside Adena.
    if (aden && typeof aden.On === "function") {
      try {
        aden.On("changedAccount", function () {
          state.address = null;
          state.chainId = "";
          setStatus("Adena account changed. Connect again to post.", "");
          render();
        });
        aden.On("changedNetwork", function (chainId) {
          state.chainId = typeof chainId === "string" ? chainId : state.chainId;
          render();
        });
      } catch (e) {
        // Event hooks are a bonus, not a requirement.
      }
    }

    render();
    silentCheck();
    return wrap;
  }

  return {
    FORUM_PKG_PATH: FORUM_PKG_PATH,
    CHAIN_ID: CHAIN_ID,
    CHAIN_NAME: CHAIN_NAME,
    ONYX_RPC_URL: ONYX_RPC_URL,
    POST_FEE_UGNOT: POST_FEE_UGNOT,
    POST_FEE_GNOT: POST_FEE_GNOT,
    MAX_COMMENT_LEN: MAX_COMMENT_LEN,
    GAS_FEE: GAS_FEE,
    GAS_WANTED: GAS_WANTED,
    ADENA_INSTALL_URL: ADENA_INSTALL_URL,
    byteLength: byteLength,
    validateComment: validateComment,
    buildPostCommentTx: buildPostCommentTx,
    txHashToHex: txHashToHex,
    connectWallet: connectWallet,
    currentChainId: currentChainId,
    ensureOnyxNetwork: ensureOnyxNetwork,
    postComment: postComment,
    friendlyError: friendlyError,
    mountCommentForm: mountCommentForm,
  };
});
