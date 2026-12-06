// Launch page (/launch/): the board counts down to the departure of Signature Staking
// Service, and "Connect your wallet" tells the visitor whether they are on board, that is
// delegated to [SIGN]. No sign-in signature: we only read the stake address from the wallet
// and ask Koios about it. Nothing about the wallet (addresses, stake address) is shown.
// Needs script.js (window.signBoard), lookup.js (KOIOS_TOKEN) and delegate.js
// (window.signDelegate) loaded first.

// Launch time: 02.02.2027 00:00, Italian time (CET = UTC+1 in February)
const LAUNCH_AT = "2027-02-02T00:00:00+01:00";
const LAUNCH_DAY = "02.02.2027";

// Teaser under the title: one question per visit, in order (the next one each time the
// page opens, then from the start again). The first one is also in the static HTML.
const TEASER_QUESTIONS = [
  "Have you ever heard about Signature Staking Service?",
  "What if your delegation was also your ticket?",
  "Do you know what's coming for SIGN delegators?",
  "Are you already on board?",
  "Ready for departure?",
  "What if delegating to SIGN could win you rich prizes?"
];

(function () {
  "use strict";

  // ---------- teaser: the next question on every visit ----------
  const teaserQ = document.querySelector(".teaser__q");
  if (teaserQ) {
    try {
      const last = parseInt(localStorage.getItem("sign-launch-teaser"), 10);
      const n = Number.isFinite(last) ? (last + 1) % TEASER_QUESTIONS.length : 0;
      localStorage.setItem("sign-launch-teaser", String(n));
      teaserQ.textContent = TEASER_QUESTIONS[n];
    } catch (e) { /* no storage: the first question stays */ }
  }

  // ---------- countdown ----------
  const launch = Date.parse(LAUNCH_AT);
  const MINUTE = 6e4, HOUR = 36e5, DAY = 864e5;
  const pad = n => String(n).padStart(2, "0");
  function left () {
    const ms = Math.max(0, launch - Date.now());
    return {
      days: pad(Math.floor(ms / DAY)),
      hours: pad(Math.floor((ms % DAY) / HOUR)),
      minutes: pad(Math.floor((ms % HOUR) / MINUTE))
    };
  }
  const board = document.getElementById("board");
  const cellFlaps = name => board && board.querySelector(`[data-cell="${name}"] [data-flap]`);
  // Before script.js splits the tiles (this file runs before DOMContentLoaded): write the
  // real values into the static text, so the first board refresh flips to them
  const first = left();
  Object.keys(first).forEach(name => { const el = cellFlaps(name); if (el) el.textContent = first[name]; });

  // Once a minute, only the tiles that change turn (static under reduced motion)
  let timer;
  const schedule = () => { clearTimeout(timer); if (launch > Date.now()) timer = setTimeout(tick, MINUTE - (Date.now() % MINUTE) + 50); };
  function tick () {
    const B = window.signBoard;
    const now = left();
    Object.keys(now).forEach(name => {
      const el = cellFlaps(name);
      if (!el || !B) return;
      const before = [...el.querySelectorAll(".flap")].map(t => t.dataset.final).join("");
      if (before === now[name]) return;
      B.setCell(name, { value: now[name] });
      const tiles = [...el.querySelectorAll(".flap")];
      tiles.forEach((t, i) => { if (before.length !== tiles.length || before[i] !== t.dataset.final) B.spin(t); });
    });
    schedule();
  }

  document.addEventListener("DOMContentLoaded", function () {
    schedule();
    // background tabs slow timers down: catch up when the page is seen again
    document.addEventListener("visibilitychange", () => { if (!document.hidden) tick(); });
    initWallet();
  });

  // ---------- connect the wallet: are you on board? ----------
  function initWallet () {
    const S = window.signDelegate;
    const B = window.signBoard;
    const panel = document.getElementById("launch");
    if (!S || !B || !panel || !window.fetch) return;
    const connectBtn = panel.querySelector("[data-launch-connect]");
    const walletList = panel.querySelector(".delegate__wallets");
    const connectedEl = panel.querySelector(".launch__connected");
    const stateEl = panel.querySelector(".launch__state");
    const msgEl = stateEl.querySelector(".launch__msg");
    const delegateBtn = stateEl.querySelector("[data-launch-delegate]");
    const progressEl = panel.querySelector(".delegate__status");
    const POLL_MS = 20000, POLL_TRIES = 18; // after sending: every 20 s, for 6 minutes
    const count = name => S.count(name, "launch/");

    // one state at a time, always plain text
    function state (text, kind, withDelegate) {
      msgEl.textContent = text;
      stateEl.dataset.kind = kind || "";
      stateEl.hidden = !text;
      delegateBtn.hidden = !withDelegate;
    }
    // messages while the delegation is built, signed and sent (from delegate.js, may hold a link)
    function progress (html, kind) {
      progressEl.innerHTML = html;
      progressEl.hidden = !html;
      progressEl.dataset.kind = kind || "";
    }
    const dayOf = d => [d.getUTCDate(), d.getUTCMonth() + 1].map(pad).join(".") + "." + d.getUTCFullYear();

    let session = null; // { api, info, account }
    let busy = false;

    connectBtn.hidden = false;
    connectBtn.addEventListener("click", () => {
      count("open");
      progress("");
      const list = S.wallets();
      if (!list.length) {
        walletList.hidden = true;
        state("No Cardano wallet in this browser. On a computer install Eternl or Lace; on a phone open this page in the browser of your wallet app, or copy the pool ID.", "error");
        count("no-wallet");
        return;
      }
      state("");
      S.renderWallets(walletList, list, connect);
    });

    async function connect (w) {
      if (busy) return;
      busy = true;
      walletList.querySelectorAll("button").forEach(b => { b.disabled = true; });
      try {
        state("");
        progress("Asking " + S.escapeHtml(S.walletName(w)) + " for access… check the wallet window.");
        let api;
        try {
          api = await window.cardano[w.key].enable();
        } catch (e) {
          progress("");
          state("The wallet did not give access. Try again, or copy the pool ID.", "error");
          return;
        }
        if (await api.getNetworkId() !== 1) {
          progress("");
          state("Your wallet is on a test network. Switch it to Cardano Mainnet.", "error");
          return;
        }
        progress("Reading the blockchain…");
        const info = await S.readWallet(api);
        if (!info) {
          progress("");
          state("This wallet has no standard stake key, so it cannot delegate from here. Copy the pool ID into your wallet instead.", "error");
          return;
        }
        session = { api, info, account: null };
        walletList.hidden = true;
        connectBtn.hidden = true;
        connectedEl.textContent = "";
        connectedEl.append(S.walletName(w) + " ");
        const ok = document.createElement("span");
        ok.className = "launch__check";
        ok.textContent = "✓ Connected";
        connectedEl.append(ok);
        connectedEl.hidden = false;
        const delegated = await check();
        progress("");
        if (delegated) count("already");
      } catch (e) {
        progress("");
        state("Could not read your wallet or the blockchain right now. Please try again in a minute.", "error");
        count("error");
      } finally {
        busy = false;
        walletList.querySelectorAll("button").forEach(b => { b.disabled = false; });
      }
    }

    // Reads the account from Koios and shows where the visitor stands.
    // Returns true when the wallet is delegated to [SIGN].
    async function check () {
      const stake = { _stake_addresses: [session.info.stakeAddr] };
      const account = (await S.koios("account_info", stake))[0] || null;
      session.account = account;
      const registered = !!account && account.status === "registered";
      if (!registered || account.delegated_pool !== S.POOL_ID) {
        state("You are not delegated to SIGN yet.", "", true);
        return false;
      }
      // the delegation counts from the second epoch after the one it was made in
      const updates = ((await S.koios("account_updates", stake))[0] || {}).updates || [];
      const last = updates
        .filter(u => u.action_type === "delegation_pool" || u.action_type === "delegation")
        .sort((a, b) => b.absolute_slot - a.absolute_slot)[0];
      const activeFrom = last ? Number(last.epoch_no) + 2 : 0;
      if (activeFrom > B.epochNow()) {
        state("You're in! Your delegation to SIGN becomes active from epoch " + activeFrom +
              " (around " + dayOf(B.epochStart(activeFrom)) + "). See you on " + LAUNCH_DAY + ".", "done");
      } else {
        state("You're in! Your wallet is delegated to SIGN. See you on " + LAUNCH_DAY + ".", "done");
      }
      return true;
    }

    delegateBtn.addEventListener("click", async () => {
      if (busy || !session) return;
      busy = true;
      delegateBtn.disabled = true;
      try {
        progress("Reading the current chain parameters…");
        const t = (await S.koios("tip"))[0];
        const params = (await S.koios("epoch_params?_epoch_no=" + t.epoch_no))[0];
        const registered = !!session.account && session.account.status === "registered";
        const hash = await S.signAndSend(session.api, { info: session.info, registered, params, slot: Number(t.abs_slot) }, progress);
        if (!hash) return;
        count("done");
        state("");
        progress("<strong>Sent, thank you!</strong> Your delegation to [SIGN] is on its way: " +
          '<a href="https://cexplorer.io/tx/' + encodeURIComponent(hash) + '" target="_blank" rel="noopener noreferrer">see the transaction</a>. ' +
          "Waiting for the blockchain to confirm it…", "done");
        watch(hash, 0);
      } catch (e) {
        progress("Something went wrong (" + S.escapeHtml(e && (e.info || e.message) || "unknown error") +
                 "). Nothing was sent. You can still copy the pool ID into your wallet.", "error");
        count("error");
      } finally {
        busy = false;
        delegateBtn.disabled = false;
      }
    });

    // After sending: ask Koios every 20 seconds, for a few minutes, until the delegation shows
    function watch (hash, n) {
      setTimeout(async () => {
        let delegated = false;
        try {
          const account = (await S.koios("account_info", { _stake_addresses: [session.info.stakeAddr] }))[0];
          delegated = !!account && account.status === "registered" && account.delegated_pool === S.POOL_ID;
          if (delegated) delegated = await check();
        } catch (e) { /* try again at the next round */ }
        if (delegated) {
          progress('Confirmed on the blockchain: <a href="https://cexplorer.io/tx/' + encodeURIComponent(hash) +
                   '" target="_blank" rel="noopener noreferrer">see the transaction</a>.', "done");
        } else if (n + 1 < POLL_TRIES) {
          watch(hash, n + 1);
        } else {
          progress('Your transaction was sent (<a href="https://cexplorer.io/tx/' + encodeURIComponent(hash) +
                   '" target="_blank" rel="noopener noreferrer">see it</a>), but the blockchain does not show it yet. ' +
                   "Reload this page and connect again in a few minutes.", "");
        }
      }, POLL_MS);
    }
  }
})();
