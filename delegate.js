// Delegate to [SIGN] from this page, with a browser wallet (CIP-30: Lace, Eternl, Typhon...).
//
// No library: the delegation transaction is small enough to be written by hand in CBOR.
// What happens:
//   1. the visitor picks one of the Cardano wallets installed in the browser;
//   2. we read from the wallet its coins (UTxOs), its change address and its stake address;
//   3. we read from Koios the current slot, the protocol parameters (fees, deposit) and
//      whether the stake address is already registered and where it delegates;
//   4. we build a transaction that spends a few ADA-only coins, gives the change back to
//      the visitor's own address, (registers the stake address if needed) and delegates to
//      [SIGN];
//   5. the wallet shows it, the visitor signs it there, the wallet submits it.
// The page never sees keys. The only output goes back to the visitor's change address.
//
// Uses KOIOS_TOKEN from lookup.js (loaded before this file). The wallet and transaction steps
// are also exposed as window.signDelegate, for the launch page (launch.js).

(function () {
  "use strict";

  const API = "https://api.koios.rest/api/v1/";
  const POOL_ID = "pool1h0prd5vcdv6uk7hglztdcqfp5czjqxdydxkxkdhg8rrk22mr4ym";
  const POOL_HEX = "bbc236d1986b35cb7ae8f896dc0121a6052019a469ac6b36e838c765";
  const TTL_SLOTS = 7200; // the transaction is valid for 2 hours

  // ---------- small helpers ----------
  const hexToBytes = hex => {
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
    return out;
  };
  const bytesToHex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  const concat = parts => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  };
  const ada = lovelace => (Number(lovelace) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 6 }) + " ADA";

  // ---------- bech32 (stake addresses, and wallets that answer bech32 instead of hex) ----------
  const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
  function polymod (values) {
    const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
    let chk = 1;
    for (const v of values) {
      const b = chk >> 25;
      chk = ((chk & 0x1ffffff) << 5) ^ v;
      for (let i = 0; i < 5; i++) if ((b >> i) & 1) chk ^= G[i];
    }
    return chk;
  }
  const hrpExpand = hrp => [...hrp].map(c => c.charCodeAt(0) >> 5).concat([0], [...hrp].map(c => c.charCodeAt(0) & 31));
  function convertBits (data, from, to, pad) {
    let acc = 0, bits = 0;
    const out = [], maxv = (1 << to) - 1;
    for (const v of data) {
      acc = (acc << from) | v; bits += from;
      while (bits >= to) { bits -= to; out.push((acc >> bits) & maxv); }
    }
    if (pad && bits > 0) out.push((acc << (to - bits)) & maxv);
    return out;
  }
  function bech32Encode (hrp, bytes) {
    const data = convertBits(bytes, 8, 5, true);
    const mod = polymod(hrpExpand(hrp).concat(data, [0, 0, 0, 0, 0, 0])) ^ 1;
    const checksum = [0, 1, 2, 3, 4, 5].map(i => (mod >> (5 * (5 - i))) & 31);
    return hrp + "1" + data.concat(checksum).map(d => CHARSET[d]).join("");
  }
  function bech32Decode (str) {
    const s = str.toLowerCase();
    const pos = s.lastIndexOf("1");
    const hrp = s.slice(0, pos);
    const data = [...s.slice(pos + 1)].map(c => CHARSET.indexOf(c));
    if (data.some(d => d < 0) || polymod(hrpExpand(hrp).concat(data)) !== 1) throw new Error("bad bech32");
    return new Uint8Array(convertBits(data.slice(0, -6), 5, 8, false));
  }
  // CIP-30 says hex; a few wallets answer bech32
  const addrBytes = a => (/^[0-9a-f]+$/i.test(a) ? hexToBytes(a) : bech32Decode(a));

  // ---------- CBOR ----------
  // Encoder: numbers/BigInt (unsigned), Uint8Array (bytes), arrays, Map (keys in insertion
  // order), true/null, and Raw (bytes already encoded).
  class Raw { constructor (bytes) { this.bytes = bytes; } }
  function head (major, n) {
    n = BigInt(n);
    const m = major << 5;
    if (n < 24n) return Uint8Array.of(m | Number(n));
    if (n < 0x100n) return Uint8Array.of(m | 24, Number(n));
    if (n < 0x10000n) return Uint8Array.of(m | 25, Number(n >> 8n), Number(n & 0xffn));
    if (n < 0x100000000n) {
      const b = new Uint8Array(5); b[0] = m | 26;
      new DataView(b.buffer).setUint32(1, Number(n));
      return b;
    }
    const b = new Uint8Array(9); b[0] = m | 27;
    new DataView(b.buffer).setBigUint64(1, n);
    return b;
  }
  function enc (v) {
    if (v instanceof Raw) return v.bytes;
    if (typeof v === "number" || typeof v === "bigint") return head(0, v);
    if (v instanceof Uint8Array) return concat([head(2, v.length), v]);
    if (Array.isArray(v)) return concat([head(4, v.length), ...v.map(enc)]);
    if (v instanceof Map) {
      const parts = [head(5, v.size)];
      for (const [k, x] of v) parts.push(enc(k), enc(x));
      return concat(parts);
    }
    if (v === true) return Uint8Array.of(0xf5);
    if (v === null) return Uint8Array.of(0xf6);
    throw new Error("cannot encode");
  }

  // Decoder: enough for what wallets send (UTxOs). Integers come back as BigInt, maps as Map,
  // tags are unwrapped (e.g. tag 24 for inline datums, tag 258 for sets).
  function dec (bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let p = 0;
    function len (info) {
      if (info < 24) return BigInt(info);
      if (info === 24) return BigInt(bytes[p++]);
      if (info === 25) { const v = view.getUint16(p); p += 2; return BigInt(v); }
      if (info === 26) { const v = view.getUint32(p); p += 4; return BigInt(v); }
      if (info === 27) { const v = view.getBigUint64(p); p += 8; return v; }
      if (info === 31) return null; // indefinite
      throw new Error("bad CBOR");
    }
    function item () {
      const ib = bytes[p++];
      const major = ib >> 5, info = ib & 31;
      if (major === 7) {
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22 || info === 23) return null;
        if (info === 25) { p += 2; return 0; }
        if (info === 26) { p += 4; return 0; }
        if (info === 27) { p += 8; return 0; }
        throw new Error("bad CBOR");
      }
      const n = len(info);
      if (major === 0) return n;
      if (major === 1) return -1n - n;
      if (major === 2 || major === 3) {
        let chunk;
        if (n === null) { // indefinite string: concatenate chunks
          const parts = [];
          while (bytes[p] !== 0xff) parts.push(item());
          p++;
          chunk = major === 2 ? concat(parts) : parts.join("");
          return chunk;
        }
        chunk = bytes.slice(p, p + Number(n)); p += Number(n);
        return major === 2 ? chunk : new TextDecoder().decode(chunk);
      }
      if (major === 4) {
        const out = [];
        if (n === null) { while (bytes[p] !== 0xff) out.push(item()); p++; }
        else for (let i = 0n; i < n; i++) out.push(item());
        return out;
      }
      if (major === 5) {
        const out = new Map();
        if (n === null) { while (bytes[p] !== 0xff) { const k = item(); out.set(k, item()); } p++; }
        else for (let i = 0n; i < n; i++) { const k = item(); out.set(k, item()); }
        return out;
      }
      if (major === 6) return item(); // tag: keep the content
      throw new Error("bad CBOR");
    }
    return item();
  }

  // ---------- reading the wallet's coins ----------
  // Keeps only coins we can spend safely and simply: ADA only (no tokens), no datum, no
  // script, sitting at an address paid by a key (not a script). Others stay untouched.
  function parseUtxo (hex) {
    try {
      const [input, output] = dec(hexToBytes(hex));
      let address, value, extra;
      if (output instanceof Map) {
        address = output.get(0n); value = output.get(1n);
        extra = [...output.keys()].some(k => k !== 0n && k !== 1n);
      } else {
        [address, value] = output; extra = output.length > 2;
      }
      if (extra || typeof value !== "bigint" || !(address instanceof Uint8Array)) return null;
      const type = address[0] >> 4;
      if (![0, 2, 4, 6].includes(type)) return null; // payment part must be a key
      return { txHash: input[0], index: input[1], lovelace: value, keyHash: bytesToHex(address.slice(1, 29)) };
    } catch (e) {
      return null;
    }
  }

  // ---------- Koios ----------
  function koios (path, body) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    const headers = { Accept: "application/json" };
    if (typeof KOIOS_TOKEN !== "undefined") headers.Authorization = "Bearer " + KOIOS_TOKEN;
    const opts = { headers, signal: ctrl.signal };
    if (body) {
      opts.method = "POST";
      headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    return fetch(API + path, opts)
      .then(r => { if (!r.ok) throw new Error("Koios HTTP " + r.status); return r.json(); })
      .finally(() => clearTimeout(timer));
  }

  // ---------- building the transaction ----------
  function buildBody ({ inputs, changeAddr, change, fee, ttl, stakeHash, register }) {
    const cred = [0, stakeHash]; // stake credential: key hash
    const certs = [];
    if (register) certs.push([0, cred]); // stake registration (deposit from the protocol params)
    certs.push([2, cred, hexToBytes(POOL_HEX)]); // stake delegation to [SIGN]
    return enc(new Map([
      [0, inputs.map(u => [u.txHash, Number(u.index)])],
      [1, [[changeAddr, change]]],
      [2, fee],
      [3, ttl],
      [4, certs]
    ]));
  }
  // Placeholder witnesses of the right size, only to compute the fee
  const fakeWitnesses = n => enc(new Map([[0, Array.from({ length: n }, () => [new Uint8Array(32), new Uint8Array(64)])]]));
  const fullTx = (body, witnesses) => concat([Uint8Array.of(0x84), body, witnesses, Uint8Array.of(0xf5, 0xf6)]);

  function makeTx ({ utxos, changeAddr, stakeHash, register, params, slot }) {
    const deposit = register ? BigInt(params.key_deposit) : 0n;
    const a = BigInt(params.min_fee_a), b = BigInt(params.min_fee_b);
    const perByte = BigInt(params.coins_per_utxo_size);
    const ttl = slot + TTL_SLOTS;
    // Minimum ADA an output must hold: (160 + output size) * coins per byte, with a margin
    const minChange = (160n + BigInt(enc([changeAddr, 0xffffffffffn]).length)) * perByte + 200000n;

    // Biggest coins first, as few as possible
    const sorted = utxos.slice().sort((x, y) => (y.lovelace > x.lovelace ? 1 : y.lovelace < x.lovelace ? -1 : 0));
    const inputs = [];
    let total = 0n;
    for (const u of sorted) {
      inputs.push(u); total += u.lovelace;
      if (total >= deposit + minChange + 1000000n || inputs.length >= 20) break;
    }
    // one signature per payment key used, plus the stake key
    const signers = new Set(inputs.map(u => u.keyHash)).size + 1;
    let fee = 200000n, body;
    for (let i = 0; i < 4; i++) {
      const change = total - deposit - fee;
      body = buildBody({ inputs, changeAddr, change, fee, ttl, stakeHash, register });
      const size = BigInt(fullTx(body, fakeWitnesses(signers)).length);
      const next = a * size + b + 2000n; // small margin
      if (next === fee) break;
      fee = next;
    }
    const change = total - deposit - fee;
    if (change < minChange) return { error: "funds", need: deposit + fee + minChange };
    body = buildBody({ inputs, changeAddr, change, fee, ttl, stakeHash, register });
    return { body, fee, deposit };
  }

  // ---------- steps shared by the home page (below) and the launch page (launch.js) ----------
  // CIP-30 wallets announce themselves in window.cardano
  function wallets () {
    const c = window.cardano || {};
    const seen = new Set();
    return Object.keys(c).filter(key => {
      const w = c[key];
      if (!w || typeof w !== "object" || typeof w.enable !== "function" || !w.name) return false;
      if (seen.has(w.name)) return false; // same wallet under two keys
      seen.add(w.name);
      return true;
    }).map(key => ({ key, name: String(c[key].name), icon: String(c[key].icon || "") }));
  }
  const walletName = w => w.name.charAt(0).toUpperCase() + w.name.slice(1);

  // One button per wallet, inside the container; onPick(wallet) on click
  function renderWallets (container, list, onPick) {
    container.innerHTML = "";
    for (const w of list) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn--line delegate__wallet";
      if (/^data:image\//.test(w.icon)) {
        const img = document.createElement("img");
        img.src = w.icon; img.alt = ""; img.width = 24; img.height = 24;
        btn.appendChild(img);
      }
      btn.appendChild(document.createTextNode(walletName(w)));
      btn.addEventListener("click", () => onPick(w));
      container.appendChild(btn);
    }
    container.hidden = false;
    container.querySelector("button").focus();
  }

  // GoatCounter event (no cookies, no addresses): "delegate/done", "launch/open"...
  function count (name, prefix) {
    const p = prefix || "delegate/";
    const gc = window.goatcounter;
    if (gc && typeof gc.count === "function") {
      try { gc.count({ path: p + name, title: (p === "delegate/" ? "Delegate: " : p.replace(/\/$/, "") + ": ") + name, event: true }); } catch (e) {}
    }
  }

  function escapeHtml (s) {
    return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }

  // Reads from an enabled wallet its coins, change address and stake address.
  // null when the wallet has no standard stake key (it cannot delegate from here).
  async function readWallet (api) {
    const [utxoHex, changeHex, rewardList] = await Promise.all([
      api.getUtxos(), api.getChangeAddress(), api.getRewardAddresses()
    ]);
    const reward = rewardList && rewardList[0] && addrBytes(rewardList[0]);
    if (!reward || reward[0] !== 0xe1) return null;
    return {
      stakeHash: reward.slice(1, 29),
      stakeAddr: bech32Encode("stake", reward),
      changeAddr: addrBytes(changeHex),
      utxos: (utxoHex || []).map(parseUtxo).filter(Boolean)
    };
  }

  // Builds the delegation to [SIGN], shows its cost, has the wallet sign it and submits it.
  // Returns the transaction hash, or null when it stopped (the reason is already shown by say).
  async function signAndSend (api, { info, registered, params, slot }, say) {
    const built = makeTx({ utxos: info.utxos, changeAddr: info.changeAddr, stakeHash: info.stakeHash, register: !registered, params, slot });
    if (built.error) {
      say("Not enough free ADA in this wallet: delegating needs about " + ada(built.need) +
          " in coins without tokens. Add some ADA, or copy the pool ID into your wallet.", "error");
      return null;
    }

    say("Please check and sign in your wallet: network fee " + ada(built.fee) +
        (built.deposit ? ", plus a refundable deposit of " + ada(built.deposit) + " to register your stake key (you get it back if you ever deregister)" : "") + ".");
    const unsigned = fullTx(built.body, enc(new Map()));
    let witnessHex;
    try {
      witnessHex = await api.signTx(bytesToHex(unsigned), false);
    } catch (e) {
      say("Signing cancelled. Nothing was sent.", "error");
      return null;
    }
    const signed = fullTx(built.body, hexToBytes(witnessHex));
    say("Sending the transaction…");
    return api.submitTx(bytesToHex(signed));
  }

  window.signDelegate = { POOL_ID, wallets, walletName, renderWallets, count, escapeHtml, koios, readWallet, signAndSend };

  // ---------- home page: the "Delegate to [SIGN]" panel in the hero ----------
  const panel = document.getElementById("delegate");
  if (!panel) return;
  const startBtn = panel.querySelector("[data-delegate-start]");
  const walletList = panel.querySelector(".delegate__wallets");
  const statusEl = panel.querySelector(".delegate__status");
  const noWallet = panel.querySelector(".delegate__none");
  if (!startBtn || !walletList || !statusEl) return;

  function say (html, kind) {
    statusEl.innerHTML = html;
    statusEl.hidden = !html;
    statusEl.dataset.kind = kind || "";
  }

  function showWallets () {
    const list = wallets();
    walletList.innerHTML = "";
    say("");
    if (!list.length) {
      if (noWallet) noWallet.hidden = false;
      count("no-wallet");
      return;
    }
    if (noWallet) noWallet.hidden = true;
    renderWallets(walletList, list, delegate);
  }

  let busy = false;
  async function delegate (w) {
    if (busy) return;
    busy = true;
    walletList.querySelectorAll("button").forEach(b => { b.disabled = true; });
    try {
      say("Asking " + escapeHtml(w.name) + " for access… check the wallet window.");
      let api;
      try {
        api = await window.cardano[w.key].enable();
      } catch (e) {
        say("The wallet did not give access. Try again, or copy the pool ID into your wallet.", "error");
        return;
      }

      say("Reading your wallet and the current chain parameters…");
      const net = await api.getNetworkId();
      if (net !== 1) { say("Your wallet is set to a test network. Switch it to Cardano Mainnet and try again.", "error"); return; }

      const [info, tip] = await Promise.all([readWallet(api), koios("tip")]);
      if (!info) {
        say("This wallet has no standard stake key, so it cannot delegate from here. Copy the pool ID into your wallet instead.", "error");
        return;
      }
      const t = tip[0];

      const [paramsList, accounts] = await Promise.all([
        koios("epoch_params?_epoch_no=" + t.epoch_no),
        koios("account_info", { _stake_addresses: [info.stakeAddr] })
      ]);
      const account = accounts[0];
      const registered = !!account && account.status === "registered";
      if (registered && account.delegated_pool === POOL_ID) {
        say("<strong>Good news: this wallet already delegates to [SIGN].</strong> Nothing to do. Thank you!", "done");
        count("already");
        return;
      }

      const hash = await signAndSend(api, { info, registered, params: paramsList[0], slot: Number(t.abs_slot) }, say);
      if (!hash) return;
      say("<strong>Done, thank you!</strong> Your delegation to [SIGN] is on its way: " +
          '<a href="https://cexplorer.io/tx/' + encodeURIComponent(hash) + '" target="_blank" rel="noopener noreferrer">see the transaction</a>. ' +
          "Your ADA stay in your wallet. The first rewards arrive in about 15–20 days.", "done");
      count("done");
    } catch (e) {
      say("Something went wrong (" + escapeHtml(e && (e.info || e.message) || "unknown error") +
          "). Nothing was sent. You can still copy the pool ID into your wallet.", "error");
      count("error");
    } finally {
      busy = false;
      walletList.querySelectorAll("button").forEach(b => { b.disabled = false; });
    }
  }

  // Wallet extensions inject window.cardano a moment after the page loads, so look on click
  // The button is a link to the 4 steps: without JavaScript it still leads somewhere useful
  startBtn.addEventListener("click", e => { e.preventDefault(); count("open"); showWallets(); });

  // Internals, exposed only so the transaction builder can be tested locally
  window.__signDelegate = { enc, dec, parseUtxo, makeTx, bech32Encode, bech32Decode, hexToBytes, bytesToHex, fullTx };
})();
