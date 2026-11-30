// Signature Staking: the Ticker tiles are writable. Click (or tap) the ticker, type another
// pool's ticker (each letter drops into its tile) and press Enter: the whole board flips to
// that pool's on-chain data, read live from Koios (https://koios.rest). Tickers are not
// unique, so a shared ticker gets a "1/8 ›" control to step through its pools. No hint on
// the page on purpose (owner decision 2026-11-30): whoever finds it has fun.
// On load it also fills [SIGN]'s live row (pledge, live stake, blocks).
// Needs script.js (window.signBoard) loaded first.
//
// KOIOS_TOKEN: free-tier Koios token, project STAKING.DA-SIGN. It is public on purpose:
// browsers may only call Koios with a token. It EXPIRES ON 2027-11-30: renew it at
// https://koios.rest/Profile.html and paste the new one here. When it fails, the board
// says "Not available" instead of showing old or made-up numbers.
const KOIOS_TOKEN = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJhZGRyIjoic3Rha2UxdTl5OXZwa2swZWtyNDljN3J1cnh4dHpuMHJwdGM2cGVodWEyNXg1cnFjdjZ4dGd6ZzRkcHEiLCJleHAiOjE4Mjc1NzQxMTEsInRpZXIiOjEsInByb2pJRCI6IlNUQUtJTkcuREEtU0lHTiJ9.Lab6Ad13KV8rj9udAG8gaUgOKBf2t8XEI1Js6ZjeRrg";

document.addEventListener("DOMContentLoaded", function () {
  const B = window.signBoard;
  const board = document.getElementById("board");
  const tickerCell = board && board.querySelector('[data-cell="ticker"]');
  const input = tickerCell && tickerCell.querySelector(".ticker__input");
  const tools = tickerCell && tickerCell.querySelector(".ticker__tools");
  if (!B || !input || !tools || !window.fetch) return;

  const API = "https://api.koios.rest/api/v1/";
  const SIGN_ID = board.dataset.pool;
  const SIGN_HEX = "bbc236d1986b35cb7ae8f896dc0121a6052019a469ac6b36e838c765";
  const flaps = tickerCell.querySelector("[data-flap]");
  const poolIdEl = document.getElementById("pool-id");
  const cexplorer = board.querySelector('[data-explorer="cexplorer"]');
  const pooltool = board.querySelector('[data-explorer="pooltool"]');
  const poolpm = board.querySelector('[data-explorer="poolpm"]');
  const linksRow = board.querySelector(".board__links");
  const NA = "N/A";

  function api (path, body) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    const headers = { Authorization: "Bearer " + KOIOS_TOKEN, Accept: "application/json" };
    const opts = { headers, signal: ctrl.signal };
    if (body) {
      opts.method = "POST";
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    return fetch(API + path, opts)
      .then(r => { if (!r.ok) throw new Error("Koios HTTP " + r.status); return r.json(); })
      .finally(() => clearTimeout(timer));
  }

  // ---------- formatting ----------
  const toAda = lovelace => (lovelace == null ? null : Number(lovelace) / 1e6);
  const fmtAda = x => {
    if (x == null || isNaN(x)) return "—";
    if (x >= 1e6) return (x / 1e6).toFixed(1).replace(/\.0$/, "") + "M ADA";
    if (x >= 1e4) return Math.round(x / 1e3) + "K ADA";
    return Math.round(x).toLocaleString("en-US") + " ADA";
  };
  const fmtExactAda = x => (x == null ? "—" : x.toLocaleString("en-US", { maximumFractionDigits: 2 }) + " ADA");
  const fmtMargin = m => (m == null ? "—" : String(+(m * 100).toFixed(2)) + "%");
  const fmtInt = n => (n == null ? "—" : Number(n).toLocaleString("en-US"));
  const isoDay = sec => new Date(sec * 1000).toISOString().slice(0, 10);
  const boardDate = iso => iso.split("-").reverse().join(".");
  const STATUS = { registered: "In service", retiring: "Retiring", retired: "Retired" };
  // KES keys live 62 periods of 129,600 s (about 93 days) from the start of their certificate.
  // The keys that signed a pool's last block started no later than that block, so they are
  // expired for sure 93 days after it. (The certificate number cannot date a rotation: many
  // operators renew the keys keeping the same number, which is invisible on-chain.) A pool expects
  // 21,600 blocks per epoch (432,000 slots x 0.05) times its share of the active stake (sigma).
  const KES_LIFE = 62 * 129600;
  const EPOCH = 432000;
  const BLOCKS_PER_EPOCH = 21600;
  const SURE = 7; // expected blocks missed: the chance of zero by bad luck is under 0.1%
  const ORDER = { registered: 0, retiring: 1, retired: 2 };

  // ---------- state ----------
  let current = { id: SIGN_ID, ticker: "SIGN" }; // what the board shows
  let group = null;   // { ticker, pools: [...], index } when the ticker is shared
  let signInfo;       // [SIGN]'s live data (undefined = loading, null = not available)
  let request = 0;    // newer lookups cancel older ones
  let editing = false;

  // ---------- the ticker line under the tiles: name, 1/8 ›, Back to [SIGN] ----------
  function setTools ({ text = "", next = false, home = false } = {}) {
    tools.replaceChildren();
    if (text) {
      const span = document.createElement("span");
      span.textContent = text;
      tools.appendChild(span);
    }
    if (next && group) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "ticker__btn ticker__next";
      b.textContent = `${group.index + 1}/${group.pools.length} ›`;
      b.setAttribute("aria-label", `Pool ${group.index + 1} of ${group.pools.length} with the ticker [${group.ticker}]: show the next one`);
      b.addEventListener("click", () => {
        group.index = (group.index + 1) % group.pools.length;
        load(group.pools[group.index].pool_id_bech32);
      });
      tools.appendChild(b);
    }
    if (home) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "ticker__btn";
      b.textContent = "Back to [SIGN]";
      b.addEventListener("click", goHome);
      tools.appendChild(b);
    }
    tools.hidden = !tools.childNodes.length;
  }

  // ---------- what the board shows ----------
  function setPool (id, hex, ticker) {
    board.dataset.pool = id || "";
    board.setAttribute("aria-label", `${ticker || "Pool"} pool board`);
    if (poolIdEl) poolIdEl.textContent = id || "—";
    if (linksRow) linksRow.hidden = !id;
    if (id && cexplorer) cexplorer.href = "https://cexplorer.io/pool/" + id;
    if (id && poolpm) poolpm.href = "https://pool.pm/" + id;
    if (id && hex && pooltool) pooltool.href = "https://pooltool.io/pool/" + hex + "/";
  }

  function liveRow (info) {
    if (!info) {
      B.setCell("stake", { value: NA, meta: "Live data not available right now" });
      B.setCell("blocks", { value: NA, signal: false, meta: "" });
      B.setCell("pledge", { meta: "" });
      return;
    }
    const pledge = toAda(info.pledge);
    const owners = toAda(info.live_pledge);
    let pledgeMeta = "";
    if (pledge != null && owners != null) {
      pledgeMeta = owners >= pledge
        ? `Met: the owners hold ${fmtAda(owners)}`
        : `Not met: the owners hold ${fmtAda(owners)}, so the pool earns no rewards`;
    }
    const stakeMeta = [
      info.live_delegators != null ? `${fmtInt(info.live_delegators)} delegators` : "",
      info.live_saturation != null ? `${info.live_saturation}% saturated` : ""
    ].filter(Boolean).join(" · ");
    B.setCell("pledge", { value: fmtAda(pledge), meta: pledgeMeta });
    B.setCell("stake", { value: fmtAda(toAda(info.live_stake)), meta: stakeMeta });
    B.setCell("blocks", { value: fmtInt(info.block_count), signal: info.block_count != null, meta: info.block_count != null ? "Since registration" : "" });
  }

  // [SIGN] as written in the HTML, plus its live row
  function showSign () {
    Object.entries(B.initialCells).forEach(([name, cell]) => B.setCell(name, cell));
    setPool(SIGN_ID, SIGN_HEX, "[SIGN]");
    if (signInfo !== undefined) liveRow(signInfo);
    current = { id: SIGN_ID, ticker: "SIGN" };
    group = null;
    setTools();
  }
  function goHome () {
    request++;
    showSign();
    B.refresh();
  }

  function showPool (info, updates, lastBlock, kesBlock) {
    const meta = info.meta_json || {};
    const ticker = meta.ticker || (group && group.ticker) || "";
    const status = info.pool_status;
    const now = Date.now() / 1000;
    let statusText = STATUS[status] || NA;
    let statusMeta = "Registered on Cardano Mainnet";
    if (status === "registered") {
      if (!lastBlock) {
        statusMeta = "No blocks minted yet";
      } else {
        statusMeta = `Last block ${boardDate(isoDay(lastBlock.block_time))}`;
        // Inactive only when we are sure: the keys of the last block have expired and since
        // then the pool has missed so many expected blocks that it cannot be bad luck (keys
        // renewed without a block since are invisible on-chain, so we stay silent then)
        const expiredBy = lastBlock.block_time + KES_LIFE;
        const missed = info.sigma ? ((now - expiredBy) / EPOCH) * BLOCKS_PER_EPOCH * info.sigma : 0;
        if (now > expiredBy && missed >= SURE) {
          statusText = "Inactive";
          statusMeta = `Old KES keys, not renewed: the keys of its last block (${boardDate(isoDay(lastBlock.block_time))}) expired by ${boardDate(isoDay(expiredBy))} and no block since. This pool earns no rewards.`;
        }
      }
    }
    if (status === "retiring") statusMeta = `Retires at the start of epoch ${info.retiring_epoch}`;
    if (status === "retired") statusMeta = info.retiring_epoch ? `Retired in epoch ${info.retiring_epoch}` : "No longer producing blocks";
    const first = updates[0];
    const lastCert = updates[updates.length - 1];
    const kesNewer = kesBlock && (!lastCert || kesBlock.block_time > lastCert.block_time);
    const last = kesNewer ? kesBlock : lastCert;
    const lastMeta = kesNewer ? `New KES certificate #${kesBlock.op_cert_counter}, first block` : "Pool certificate, on-chain";

    B.setCell("ticker", { href: null, value: ticker ? `[${ticker}]` : "—" });
    // Status colours: yellow while the pool works (In service, Retiring), orange when it is
    // surely inactive, red once retired (owner decision 2026-11-30)
    const tone = statusText === "Inactive" ? "warn" : status === "retired" ? "alert" : STATUS[status] ? "signal" : "";
    B.setCell("status", { href: null, value: statusText, tone, meta: statusMeta });
    B.setCell("since", first
      ? { href: null, label: "On Mainnet since", value: boardDate(isoDay(first.block_time)), date: isoDay(first.block_time), meta: `Registered, active from epoch ${first.active_epoch_no}` }
      : { href: null, label: "On Mainnet since", value: "—", meta: "" });
    B.setCell("margin", { href: null, value: fmtMargin(info.margin), signal: info.margin != null });
    B.setCell("cost", { href: null, value: fmtExactAda(toAda(info.fixed_cost)), meta: "Per epoch" });
    B.setCell("latest", last
      ? { href: null, label: "Latest pool update", value: boardDate(isoDay(last.block_time)), date: isoDay(last.block_time), meta: lastMeta }
      : { href: null, label: "Latest pool update", value: "—", meta: "" });
    liveRow(info);
    setPool(info.pool_id_bech32, info.pool_id_hex, ticker ? `[${ticker}]` : "");
    current = { id: info.pool_id_bech32, ticker };
    setTools({ text: meta.name || "", next: Boolean(group), home: true });
  }

  function showUnavailable (ticker) {
    ["since", "margin", "cost", "latest"].forEach(name => B.setCell(name, { href: null, value: "—", signal: false, meta: "" }));
    B.setCell("ticker", { href: null, value: ticker ? `[${ticker}]` : "—" });
    B.setCell("status", { href: null, value: "Not available", signal: false, meta: "Live data not available right now. Try again later." });
    ["pledge", "stake", "blocks"].forEach(name => B.setCell(name, { value: "—", signal: false, meta: "" }));
    setPool("", "", ticker ? `[${ticker}]` : "");
    current = { id: "", ticker };
    group = null;
    setTools({ home: true });
  }

  // ---------- typing on the tiles ----------
  const clean = v => v.replace(/[^\p{L}\p{N}]/gu, "").toUpperCase().slice(0, 5);
  function drawTyping (typed, grew) {
    B.setCell("ticker", { value: `[${typed}]` });
    const tiles = flaps.querySelectorAll(".flap");
    const close = tiles[tiles.length - 1];
    if (typed.length < 5) {
      const cursor = document.createElement("span");
      cursor.className = "flap flap--cursor";
      cursor.setAttribute("aria-hidden", "true");
      cursor.textContent = " ";
      close.before(cursor);
    }
    if (grew && typed.length) B.spin(tiles[typed.length]); // the letter just typed drops in
  }
  function drawCurrent () {
    B.setCell("ticker", { value: current.ticker ? `[${current.ticker}]` : "—" });
  }

  input.addEventListener("focus", () => {
    editing = true;
    input.value = "";
    drawTyping("", false);
  });
  input.addEventListener("input", () => {
    const before = input.dataset.last || "";
    const typed = clean(input.value);
    if (input.value !== typed) input.value = typed;
    input.dataset.last = typed;
    drawTyping(typed, typed.length > before.length);
  });
  input.addEventListener("keydown", e => {
    if (e.key === "Enter") {
      e.preventDefault();
      const typed = clean(input.value);
      editing = false;
      input.blur();
      if (typed) search(typed); else drawCurrent();
    } else if (e.key === "Escape") {
      input.blur();
    }
  });
  input.addEventListener("blur", () => {
    input.dataset.last = "";
    if (editing) { editing = false; drawCurrent(); } // left without Enter: put the ticker back
  });

  // ---------- lookups ----------
  function load (id) {
    if (id === SIGN_ID && !group) { goHome(); return; }
    const mine = ++request;
    setTools({ text: "Looking up the blockchain…" });
    const pid = encodeURIComponent(id);
    const blockFields = "select=block_time,epoch_no,op_cert_counter,block_height";
    let lastBlock, kesBlock;
    Promise.all([
      api("pool_info", { _pool_bech32_ids: [id] }),
      api(`pool_updates?_pool_bech32=${pid}&select=block_time,active_epoch_no&order=block_time.asc`),
      api(`blocks?pool=eq.${pid}&order=block_height.desc&limit=1&${blockFields}`)
    ]).then(([info, updates, last]) => {
      lastBlock = last[0] || null;
      // the first block signed with the current KES certificate number (a renewal that kept
      // the same number does not show)
      const kes = lastBlock && lastBlock.op_cert_counter != null
        ? api(`blocks?pool=eq.${pid}&op_cert_counter=eq.${lastBlock.op_cert_counter}&order=block_height.asc&limit=1&${blockFields}`).then(r => r[0] || null, () => null)
        : Promise.resolve(null);
      return kes.then(k => { kesBlock = k; return [info, updates]; });
    }).then(([info, updates]) => {
      if (mine !== request) return;
      if (!info.length) throw new Error("no pool");
      if (id === SIGN_ID) { // [SIGN] reached while stepping through a shared ticker
        const g = group; showSign(); group = g;
        setTools({ next: true, home: false });
      } else {
        showPool(info[0], updates || [], lastBlock, kesBlock);
      }
      B.refresh();
    }).catch(() => {
      if (mine !== request) return;
      showUnavailable(group ? group.ticker : current.ticker);
      B.refresh();
    });
  }

  // every lookup is counted in GoatCounter (no cookies, no personal data) as an event
  // "ticker/BLOOM": Riccardo reads the list on staking.goatcounter.com
  function countLookup (ticker) {
    const gc = window.goatcounter;
    if (gc && typeof gc.count === "function") {
      try { gc.count({ path: "ticker/" + ticker, title: "Ticker lookup: " + ticker, event: true }); } catch (e) {}
    }
  }

  function search (ticker) {
    countLookup(ticker);
    const mine = ++request;
    B.setCell("ticker", { value: `[${ticker}]` });
    setTools({ text: "Looking up the blockchain…" });
    api(`pool_list?ticker=ilike.${encodeURIComponent(ticker)}&select=pool_id_bech32,ticker,pool_status,active_stake&limit=50`)
      .then(pools => {
        if (mine !== request) return;
        if (!pools.length) {
          // nobody uses it: say so for a moment, then the tiles flip back
          setTools({ text: `No pool uses [${ticker}]` });
          setTimeout(() => {
            if (mine !== request) return;
            drawCurrent();
            B.spin && flaps.querySelectorAll(".flap").forEach(B.spin);
            if (current.id === SIGN_ID && !group) setTools();
            else setTools({ text: "", next: Boolean(group), home: true });
          }, 2200);
          return;
        }
        pools.sort((a, b) => (ORDER[a.pool_status] - ORDER[b.pool_status]) || (Number(b.active_stake || 0) - Number(a.active_stake || 0)));
        group = pools.length > 1 ? { ticker: pools[0].ticker || ticker, pools, index: 0 } : null;
        request--; // load() takes over this lookup
        load(pools[0].pool_id_bech32);
      })
      .catch(() => {
        if (mine !== request) return;
        group = null;
        showUnavailable(ticker);
        B.refresh();
      });
  }

  // the logo (script.js) puts [SIGN] back
  document.addEventListener("sign:home", () => {
    request++;
    if (board.dataset.pool !== SIGN_ID || group) showSign();
  });
  input.hidden = false;

  // [SIGN]'s live row on load (it settles with the board)
  api("pool_info", { _pool_bech32_ids: [SIGN_ID] })
    .then(info => { signInfo = info[0] || null; })
    .catch(() => { signInfo = null; })
    .then(() => { if (board.dataset.pool === SIGN_ID) liveRow(signInfo); });
});
