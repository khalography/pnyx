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
// - Tip: the same DoContract call, func "TipComment", args
//   [String(commentId)], send set to the chosen tip (at least
//   100000ugnot, uncapped). The tip goes to the comment's author
//   in full, and the realm refuses a tip on your own comment.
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
  var CHAIN_ID = "gnoland-1";
  var CHAIN_NAME = "Gno.land";
  var ONYX_RPC_URL = "https://rpc.gno.land:443";
  var POST_FEE_UGNOT = 250000;
  var POST_FEE_GNOT = "0.25";
  var MAX_COMMENT_LEN = 500; // characters, and also bytes (see validateComment)
  var GAS_FEE = 5000; // ugnot, matches the worker's proven ArchiveDigest call
  var GAS_WANTED = 5000000;
  var MIN_TIP_UGNOT = 100000; // 0.1 GNOT minimum tip, about half a cent
  var MIN_TIP_GNOT = "0.1";
  var TIP_PRESETS_GNOT = [0.1, 0.25, 0.5, 1];
  var UGNOT_PER_GNOT = 1000000;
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

  // Convert a GNOT amount (number or decimal string) to ugnot
  // exactly, using string arithmetic so 0.1 becomes 100000 and not
  // a float neighbour. Returns an integer, or null when the input
  // is not a plain decimal with at most 6 places.
  function gnotToUgnot(input) {
    var s = String(input).trim();
    var m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(s);
    if (!m) return null;
    var whole = Number(m[1]);
    var frac = m[2] ? m[2] : "";
    while (frac.length < 6) frac += "0";
    var ugnot = whole * UGNOT_PER_GNOT + Number(frac);
    if (ugnot > Number.MAX_SAFE_INTEGER) return null;
    return ugnot;
  }

  // Format an integer ugnot amount as GNOT, trimming trailing
  // zeros: 250000 becomes "0.25", 1000000 becomes "1".
  function formatGnotAmount(ugnot) {
    var whole = Math.floor(ugnot / UGNOT_PER_GNOT);
    var frac = String(ugnot % UGNOT_PER_GNOT);
    while (frac.length < 6) frac = "0" + frac;
    frac = frac.replace(/0+$/, "");
    return frac ? whole + "." + frac : String(whole);
  }

  // Validate a tip amount the visitor typed. Returns { ugnot } on
  // success, or { error } with a plain message. Nothing here calls
  // a wallet: the check runs before any signing.
  function parseTipAmount(input) {
    var ugnot = gnotToUgnot(input);
    if (ugnot === null) return { error: "Enter an amount in GNOT, like 0.25." };
    if (ugnot < MIN_TIP_UGNOT) return { error: "Tips are at least " + MIN_TIP_GNOT + " GNOT." };
    return { ugnot: ugnot };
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

  // The exact DoContract call for one tip. The amount is the send
  // envelope itself: the realm pays the comment's author in full
  // from what arrives, so send is the tip. Kept pure for the same
  // reason as buildPostCommentTx.
  function buildTipCommentTx(callerAddress, commentId, amountUgnot) {
    return {
      messages: [
        {
          type: "/vm.m_call",
          value: {
            caller: callerAddress,
            send: amountUgnot + "ugnot",
            pkg_path: FORUM_PKG_PATH,
            func: "TipComment",
            args: [String(commentId)],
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
          "Add Gno.land network"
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

  // Send one tip to a comment's author. Returns { hash, height } on
  // broadcast. As with posting, the caller refreshes the comment
  // list to confirm it landed and see the new total.
  async function tipComment(adena, address, commentId, amountUgnot) {
    if (!amountUgnot || amountUgnot < MIN_TIP_UGNOT) {
      var e0 = new Error("Tips are at least " + MIN_TIP_GNOT + " GNOT.");
      e0.kind = "invalid";
      throw e0;
    }
    var tx = buildTipCommentTx(address, commentId, amountUgnot);
    var res = await callAdena(adenaOf(adena), "DoContract", [tx], "Send tip");
    var data = res || {};
    return { hash: txHashToHex(data.hash || ""), height: data.height || "" };
  }

  // Friendly one line for a wallet error kind. `action` is "post"
  // (default) or "tip", which only changes the wording.
  function friendlyError(err, action) {
    var tipping = action === "tip";
    if (!err) return "Something went wrong.";
    if (err.kind === "rejected") return "You rejected it in Adena. Nothing was " + (tipping ? "tipped." : "posted.");
    if (err.kind === "locked") return "Adena is locked. Unlock it and try again.";
    if (err.kind === "no-account") return "Adena has no account yet. Create or restore one in Adena first.";
    if (err.kind === "not-connected") return "Adena is not connected to this site yet. Connect and try again.";
    if (err.kind === "not-installed") return "Adena is not installed.";
    if (err.kind === "invalid") return err.message || (tipping ? "That tip cannot be sent." : "That comment cannot be posted.");
    return err.message ? (tipping ? "Tipping failed: " : "Posting failed: ") + err.message : (tipping ? "Tipping failed." : "Posting failed.");
  }

  // One shared wallet session per Adena object, so the comment
  // form and the tip buttons on the same page agree about who is
  // connected. Only the address and chain id are shared; each
  // component keeps its own busy flag. A component that connects
  // or switches publishes to the store, and the others re-render
  // from it, so connecting once through the form is enough for a
  // tip, and the other way round.
  var walletStores = typeof WeakMap !== "undefined" ? new WeakMap() : null;
  var fallbackStore = null;
  function getWalletStore(adena) {
    var aden = adenaOf(adena);
    if (!aden) return null;
    if (walletStores) {
      var s = walletStores.get(aden);
      if (!s) {
        s = newWalletStore(aden);
        walletStores.set(aden, s);
      }
      return s;
    }
    if (!fallbackStore) fallbackStore = newWalletStore(aden);
    return fallbackStore;
  }
  function newWalletStore(aden) {
    var store = {
      adena: aden,
      address: null,
      chainId: "",
      listeners: [],
      setConnected: function (address, chainId) {
        store.address = address || null;
        store.chainId = chainId || "";
        store.notify();
      },
      setChainId: function (chainId) {
        store.chainId = chainId || "";
        store.notify();
      },
      clear: function () {
        store.address = null;
        store.chainId = "";
        store.notify();
      },
      subscribe: function (fn) {
        store.listeners.push(fn);
      },
      notify: function () {
        store.listeners.forEach(function (fn) {
          try {
            fn();
          } catch (e) {}
        });
      },
    };
    return store;
  }

  // Read the wallet's account once per page and publish it to the
  // shared session, so components mounted later see the connected
  // state without asking again. Concurrent callers share the one
  // check: the first caller starts it, the rest wait on the
  // store's notification when it publishes.
  function seedStore(store) {
    if (!store || store.address || store._seeded) return;
    store._seeded = true;
    callAdena(store.adena, "GetAccount", [], "Get account")
      .then(function (account) {
        if (!account || !account.address) return;
        if (account.chainId) {
          store.setConnected(account.address, account.chainId);
          return;
        }
        return currentChainId(store.adena).then(function (chainId) {
          store.setConnected(account.address, chainId);
        });
      })
      .catch(function () {});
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
    var store = getWalletStore(aden);
    // Seed from the shared session: a tip button may have
    // connected already, so the form should not ask again.
    if (store && store.address) {
      state.address = store.address;
      state.chainId = store.chainId;
    }
    if (store) {
      store.subscribe(function () {
        if (state.address !== store.address || state.chainId !== store.chainId) {
          state.address = store.address;
          state.chainId = store.chainId;
          render();
        }
      });
    }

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
    switchBtn.textContent = "Switch to Gno.land mainnet";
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
        walletLine.textContent = "Connected as " + shortAddr(state.address) + ", but Adena is on " + (state.chainId || "an unknown network") + ". Pnyx comments need Gno.land mainnet.";
        return;
      }
      walletLine.textContent = "Connected as " + shortAddr(state.address) + " on Gno.land mainnet.";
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
        if (store) store.setConnected(state.address, state.chainId);
        if (state.chainId !== CHAIN_ID) {
          setStatus("Connected. Now switch Adena to Gno.land mainnet to post.", "");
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
        if (store) store.setChainId(state.chainId);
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
          if (store) store.setConnected(state.address, state.chainId);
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
          if (store) store.clear();
          setStatus("Adena account changed. Connect again to post.", "");
          render();
        });
        aden.On("changedNetwork", function (chainId) {
          state.chainId = typeof chainId === "string" ? chainId : state.chainId;
          if (store) store.setChainId(state.chainId);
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

  // Mount a Tip button for one comment. `comment` is { id, author,
  // tipsGnot }. options: { reloadComments, adena }.
  // The button opens an inline picker with preset amounts and a
  // custom field. The tip is signed in the visitor's own browser
  // and goes to the comment's author in full; the realm refuses a
  // tip on your own comment, so your own comments show a note
  // instead of the button. The picker shares the wallet session
  // with the comment form, so connecting once is enough.
  function mountTipButton(container, comment, options) {
    options = options || {};
    var reloadComments = options.reloadComments || function () { return Promise.resolve(); };
    var aden = adenaOf(options.adena);
    var store = getWalletStore(aden);
    var state = { amountUgnot: 250000, busy: false, open: false };

    var wrap = document.createElement("div");
    wrap.className = "tip-box";

    var tipBtn = document.createElement("button");
    tipBtn.type = "button";
    tipBtn.className = "btn tip-btn";
    tipBtn.textContent = "Tip";
    wrap.appendChild(tipBtn);

    var selfNote = document.createElement("p");
    selfNote.className = "muted tip-self";
    selfNote.textContent = "This is your comment, so you cannot tip it.";
    wrap.appendChild(selfNote);

    var picker = document.createElement("div");
    picker.className = "tip-picker";
    picker.style.display = "none";

    var note = document.createElement("p");
    note.className = "muted";
    note.textContent = "The tip goes to the author in full. Tips are at least 0.1 GNOT.";
    picker.appendChild(note);

    var presetsRow = document.createElement("div");
    presetsRow.className = "tip-presets";
    var presetBtns = TIP_PRESETS_GNOT.map(function (gnot) {
      var b = document.createElement("button");
      b.type = "button";
      b.className = "tip-preset";
      b.textContent = formatGnotAmount(gnotToUgnot(gnot)) + " GNOT";
      b.setAttribute("data-ugnot", String(gnotToUgnot(gnot)));
      b.addEventListener("click", function () {
        state.amountUgnot = gnotToUgnot(gnot);
        customInput.value = "";
        setStatus("");
        render();
      });
      presetsRow.appendChild(b);
      return b;
    });
    picker.appendChild(presetsRow);

    var customInput = document.createElement("input");
    customInput.type = "text";
    customInput.className = "tip-custom";
    customInput.inputMode = "decimal";
    customInput.placeholder = "Custom amount (GNOT)";
    customInput.setAttribute("aria-label", "Custom tip amount in GNOT");
    picker.appendChild(customInput);

    var actions = document.createElement("div");
    actions.className = "comment-actions tip-actions";
    var connectBtn = document.createElement("button");
    connectBtn.type = "button";
    connectBtn.className = "btn";
    connectBtn.textContent = "Connect Adena";
    var switchBtn = document.createElement("button");
    switchBtn.type = "button";
    switchBtn.className = "btn";
    switchBtn.textContent = "Switch to Gno.land mainnet";
    var sendBtn = document.createElement("button");
    sendBtn.type = "button";
    sendBtn.className = "btn";
    sendBtn.textContent = "Send tip";
    var cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn tip-cancel";
    cancelBtn.textContent = "Cancel";
    actions.appendChild(connectBtn);
    actions.appendChild(switchBtn);
    actions.appendChild(sendBtn);
    actions.appendChild(cancelBtn);
    picker.appendChild(actions);

    var walletLine = document.createElement("p");
    walletLine.className = "muted tip-wallet";
    picker.appendChild(walletLine);

    var status = document.createElement("p");
    status.className = "comment-status tip-status";
    status.setAttribute("role", "status");
    picker.appendChild(status);

    wrap.appendChild(picker);
    container.appendChild(wrap);

    function setStatus(text, kind) {
      status.textContent = text || "";
      status.className = "comment-status tip-status" + (kind ? " " + kind : "");
    }

    // The amount to send: the custom field wins when it is not
    // empty, otherwise the selected preset.
    function selectedAmount() {
      var custom = customInput.value.trim();
      if (custom !== "") {
        var parsed = parseTipAmount(custom);
        if (parsed.error) return { error: parsed.error };
        return { ugnot: parsed.ugnot };
      }
      if (!state.amountUgnot) return { error: "Pick an amount first." };
      return { ugnot: state.amountUgnot };
    }

    function render() {
      var isOwn = !!(store && store.address && store.address === comment.author);
      var connected = !!(store && store.address);
      var onOnyx = connected && store.chainId === CHAIN_ID;
      tipBtn.style.display = state.open || isOwn ? "none" : "";
      selfNote.style.display = !state.open && isOwn ? "" : "none";
      picker.style.display = state.open ? "" : "none";
      if (!state.open) return;
      if (!aden) {
        walletLine.innerHTML = "";
        walletLine.appendChild(document.createTextNode("Adena is not installed. "));
        var a = document.createElement("a");
        a.href = ADENA_INSTALL_URL;
        a.target = "_blank";
        a.rel = "noopener";
        a.textContent = "Install Adena";
        walletLine.appendChild(a);
        walletLine.appendChild(document.createTextNode(" to tip from here."));
      } else if (!connected) {
        walletLine.textContent = "Connect your Adena wallet to tip.";
      } else if (!onOnyx) {
        walletLine.textContent = "Connected as " + shortAddr(store.address) + ", but Adena is on " + (store.chainId || "an unknown network") + ". Tips need Gno.land mainnet.";
      } else {
        walletLine.textContent = "Connected as " + shortAddr(store.address) + " on Gno.land mainnet.";
      }
      connectBtn.style.display = aden && !connected ? "" : "none";
      switchBtn.style.display = connected && !onOnyx ? "" : "none";
      var sel = selectedAmount();
      sendBtn.style.display = connected && onOnyx ? "" : "none";
      sendBtn.textContent = sel.error ? "Send tip" : "Send " + formatGnotAmount(sel.ugnot) + " GNOT tip";
      sendBtn.disabled = state.busy || !!sel.error;
      connectBtn.disabled = state.busy;
      switchBtn.disabled = state.busy;
      cancelBtn.disabled = state.busy;
      customInput.disabled = state.busy;
      presetBtns.forEach(function (b) {
        b.classList.toggle("selected", customInput.value.trim() === "" && state.amountUgnot === Number(b.getAttribute("data-ugnot")));
      });
    }

    tipBtn.addEventListener("click", function () {
      state.open = true;
      setStatus("");
      render();
    });

    cancelBtn.addEventListener("click", function () {
      state.open = false;
      setStatus("");
      render();
    });

    customInput.addEventListener("input", function () {
      var sel = selectedAmount();
      if (customInput.value.trim() !== "" && sel.error) {
        setStatus(sel.error, "err");
      } else if (status.textContent === "Tips are at least 0.1 GNOT." || status.textContent.indexOf("Enter an amount") === 0) {
        setStatus("");
      }
      render();
    });

    connectBtn.addEventListener("click", async function () {
      if (state.busy) return;
      state.busy = true;
      setStatus("Waiting for Adena...", "");
      render();
      try {
        var account = await connectWallet(aden);
        var chainId = account.chainId || (await currentChainId(aden));
        if (store) store.setConnected(account.address, chainId);
        if (chainId !== CHAIN_ID) {
          setStatus("Connected. Now switch Adena to Gno.land mainnet to tip.", "");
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
        var chainId = await ensureOnyxNetwork(aden);
        if (store) store.setChainId(chainId);
        setStatus("");
      } catch (err) {
        setStatus(friendlyError(err), "err");
      } finally {
        state.busy = false;
        render();
      }
    });

    sendBtn.addEventListener("click", async function () {
      if (state.busy) return;
      var sel = selectedAmount();
      if (sel.error) {
        setStatus(sel.error, "err");
        return;
      }
      if (!store || !store.address) {
        setStatus("Connect your Adena wallet to tip.", "err");
        return;
      }
      state.busy = true;
      setStatus("Waiting for Adena to sign...", "");
      render();
      try {
        var result = await tipComment(aden, store.address, comment.id, sel.ugnot);
        setStatus("Tip sent" + (result.hash ? ". Tx: " + result.hash : ".") + " The total updates in a moment.", "ok");
        setTimeout(function () {
          reloadComments().catch(function () {});
        }, 1200);
        setTimeout(function () {
          reloadComments().catch(function () {});
        }, 5000);
      } catch (err) {
        setStatus(friendlyError(err, "tip"), "err");
      } finally {
        state.busy = false;
        render();
      }
    });

    // Follow the shared session: if the comment form connects or
    // switches, this button updates without asking again.
    if (store) {
      store.subscribe(function () {
        render();
      });
    }

    // Seed the shared session if nothing has yet: a returning
    // visitor who already connected sees the tip buttons ready
    // without clicking Connect. The check runs once per page even
    // with many tip buttons on it.
    seedStore(store);

    render();
    return wrap;
  }

  return {
    FORUM_PKG_PATH: FORUM_PKG_PATH,
    CHAIN_ID: CHAIN_ID,
    CHAIN_NAME: CHAIN_NAME,
    ONYX_RPC_URL: ONYX_RPC_URL,
    POST_FEE_UGNOT: POST_FEE_UGNOT,
    POST_FEE_GNOT: POST_FEE_GNOT,
    MIN_TIP_UGNOT: MIN_TIP_UGNOT,
    MIN_TIP_GNOT: MIN_TIP_GNOT,
    TIP_PRESETS_GNOT: TIP_PRESETS_GNOT,
    UGNOT_PER_GNOT: UGNOT_PER_GNOT,
    MAX_COMMENT_LEN: MAX_COMMENT_LEN,
    GAS_FEE: GAS_FEE,
    GAS_WANTED: GAS_WANTED,
    ADENA_INSTALL_URL: ADENA_INSTALL_URL,
    byteLength: byteLength,
    validateComment: validateComment,
    gnotToUgnot: gnotToUgnot,
    formatGnotAmount: formatGnotAmount,
    parseTipAmount: parseTipAmount,
    buildPostCommentTx: buildPostCommentTx,
    buildTipCommentTx: buildTipCommentTx,
    txHashToHex: txHashToHex,
    connectWallet: connectWallet,
    currentChainId: currentChainId,
    ensureOnyxNetwork: ensureOnyxNetwork,
    postComment: postComment,
    tipComment: tipComment,
    getWalletStore: getWalletStore,
    friendlyError: friendlyError,
    mountCommentForm: mountCommentForm,
    mountTipButton: mountTipButton,
  };
});
