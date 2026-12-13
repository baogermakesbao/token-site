(() => {
  "use strict";

  const GT = "https://api.geckoterminal.com/api/v2/networks/bsc";
  const DS = "https://api.dexscreener.com/tokens/v1/bsc/";
  const RPC = "https://bsc-rpc.publicnode.com";
  const DEAD = ["0x000000000000000000000000000000000000dEaD", "0x0000000000000000000000000000000000000000"];
  // GeckoTerminal's free tier is only a handful of requests per minute per visitor, so it is used for trades and
  // candles alone; DexScreener (much higher limit) carries the stats.
  const POLL_STATS = 10000;
  const POLL_TRADES = 15000;
  const POLL_SLOW = 60000; // burn and supply
  const POLL_CANDLES = 300000; // resync candles that are otherwise extended from the trade feed

  const cfg = window.SITE_CONFIG || {};
  const qs = new URLSearchParams(location.search);
  const CA = (qs.get("ca") || cfg.ca || "").trim();
  const $ = (id) => document.getElementById(id);

  const state = { pool: null, isBase: true, decimals: 18, supply: 0, tf: "minute:1", candles: [], seen: new Set(), trades: [] };

  // ---------- formatting ----------
  const SUB = "₀₁₂₃₄₅₆₇₈₉";
  function priceParts(p) {
    if (!isFinite(p) || p <= 0) return { lead: "0", zeros: 0, rest: "" };
    if (p >= 1) return { lead: p.toLocaleString("en-US", { maximumFractionDigits: p >= 1000 ? 2 : 4 }), zeros: 0, rest: "" };
    const s = p.toFixed(20).split(".")[1];
    const z = s.match(/^0*/)[0].length;
    const sig = s.slice(z, z + 4).replace(/0+$/, "") || "0";
    return { lead: "0.", zeros: z, rest: sig };
  }
  function fmtPriceHtml(p) {
    const { lead, zeros, rest } = priceParts(p);
    if (!rest) return "$" + lead;
    return zeros >= 4 ? `$0.0<sub>${zeros}</sub>${rest}` : "$" + lead + "0".repeat(zeros) + rest;
  }
  function fmtPriceText(p) {
    const { lead, zeros, rest } = priceParts(p);
    if (!rest) return lead;
    return zeros >= 4 ? "0.0" + String(zeros).split("").map((d) => SUB[d]).join("") + rest : lead + "0".repeat(zeros) + rest;
  }
  function compact(n, digits = 2) {
    if (!isFinite(n)) return "—";
    const a = Math.abs(n);
    for (const [v, u] of [[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]]) if (a >= v) return (n / v).toFixed(digits) + u;
    return n.toFixed(a < 10 ? digits : 0);
  }
  const usd = (n) => (isFinite(n) ? "$" + compact(n) : "—");
  const withUnit = (num, unit) => `${num}<span class="u">${unit}</span>`;
  const short = (a) => a.slice(0, 6) + "…" + a.slice(-4);
  const num = (x) => (x == null ? NaN : Number(x));

  // ---------- network ----------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function getJson(url, tries = 3) {
    for (let i = 0; ; i++) {
      // GeckoTerminal's 429 responses carry no CORS headers, so the browser reports them as a network error.
      let r;
      try { r = await fetch(url, { headers: { Accept: "application/json" } }); } catch { r = { ok: false, status: 429 }; }
      if (r.ok) return r.json();
      if (r.status !== 429 || i >= tries - 1) { const e = new Error("HTTP " + r.status); e.status = r.status; throw e; }
      markStale({ status: 429 });
      await sleep(6000 * (i + 1));
    }
  }
  const gt = (path) => getJson(GT + path);
  async function ethCall(data) {
    const r = await fetch(RPC, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: CA, data }, "latest"] }),
    });
    const j = await r.json();
    return j.result && j.result !== "0x" ? BigInt(j.result) : 0n;
  }
  const balanceOf = (holder) => ethCall("0x70a08231" + holder.slice(2).toLowerCase().padStart(64, "0"));
  const toUnits = (raw) => (state.decimals >= 6 ? Number(raw / 10n ** BigInt(state.decimals - 6)) / 1e6 : Number(raw) / 10 ** state.decimals);

  // ---------- chart ----------
  // Lightweight Charts loses precision on prices far below 1 (typical for meme coins), so candles are drawn
  // multiplied by `scale` and the axis divides it back out.
  let chart, candleSeries, volSeries, scale = 1;
  const axisLabel = (x) => fmtPriceText(x / scale);
  // Lightweight Charts renders timestamps as UTC; shift them so the axis matches the visitor's clock.
  const TZ = -new Date().getTimezoneOffset() * 60;
  const scaled = (c) => ({ time: c.time + TZ, open: c.open * scale, high: c.high * scale, low: c.low * scale, close: c.close * scale });
  function initChart() {
    const el = $("cv");
    chart = LightweightCharts.createChart(el, {
      autoSize: true,
      layout: { background: { color: "transparent" }, textColor: "#868b94", fontFamily: "Geist Mono, ui-monospace, monospace", fontSize: 11 },
      grid: { vertLines: { color: "#141619" }, horzLines: { color: "#141619" } },
      rightPriceScale: { borderColor: "#24272c" },
      timeScale: { borderColor: "#24272c", timeVisible: true, secondsVisible: false, rightOffset: 6 },
      crosshair: { mode: 0 },
      localization: { priceFormatter: axisLabel },
    });
    candleSeries = chart.addCandlestickSeries({
      upColor: "#22ab94", downColor: "#f23645", borderVisible: false, wickUpColor: "#22ab94", wickDownColor: "#f23645",
      priceFormat: { type: "custom", formatter: axisLabel, minMove: 0.01 },
    });
    volSeries = chart.addHistogramSeries({ priceScaleId: "", priceFormat: { type: "volume" }, lastValueVisible: false, priceLineVisible: false });
    volSeries.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
  }
  const tfSeconds = (tf) => { const [u, n] = tf.split(":"); return { minute: 60, hour: 3600, day: 86400 }[u] * Number(n); };
  const volBar = (c) => ({ time: c.time + TZ, value: c.volume, color: c.close >= c.open ? "rgba(34,171,148,.35)" : "rgba(242,54,69,.35)" });

  async function loadCandles() {
    if (!state.pool) return;
    const [unit, agg] = state.tf.split(":");
    const tf = state.tf;
    const j = await gt(`/pools/${state.pool}/ohlcv/${unit}?aggregate=${agg}&limit=1000&currency=usd&token=${CA}`);
    if (tf !== state.tf) return;
    const list = (j.data?.attributes?.ohlcv_list || []).slice().reverse();
    state.candlesAt = Date.now();
    state.candles = list.map(([t, o, h, l, c, v]) => ({ time: t, open: o, high: h, low: l, close: c, volume: v }));
    const ref = state.candles.length ? state.candles[state.candles.length - 1].close : 1;
    scale = ref > 0 ? 10 ** (Math.ceil(-Math.log10(ref)) + 3) : 1;
    candleSeries.setData(state.candles.map(scaled));
    volSeries.setData(state.candles.map(volBar));
    $("empty").hidden = state.candles.length > 0;
    if (!state.candles.length) $("empty").textContent = "No trades yet";
  }

  function applyTradeToChart(ts, price, volume) {
    if (!state.candles.length || !isFinite(price)) return;
    const p = tfSeconds(state.tf);
    const bucket = Math.floor(ts / p) * p;
    const last = state.candles[state.candles.length - 1];
    if (bucket < last.time) return;
    if (bucket === last.time) {
      last.high = Math.max(last.high, price); last.low = Math.min(last.low, price); last.close = price; last.volume += volume;
    } else {
      state.candles.push({ time: bucket, open: last.close, high: Math.max(last.close, price), low: Math.min(last.close, price), close: price, volume });
    }
    const c = state.candles[state.candles.length - 1];
    candleSeries.update(scaled(c));
    volSeries.update(volBar(c));
  }

  // ---------- trades ----------
  function tradeView(t) {
    const a = t.attributes;
    const isBuy = a.to_token_address.toLowerCase() === CA.toLowerCase();
    return {
      key: a.tx_hash + a.kind + a.from_token_amount,
      ts: Date.parse(a.block_timestamp) / 1000,
      isBuy,
      price: num(isBuy ? a.price_to_in_usd : a.price_from_in_usd),
      amount: num(isBuy ? a.to_token_amount : a.from_token_amount),
      usd: num(a.volume_in_usd),
      tx: a.tx_hash,
      from: a.tx_from_address,
    };
  }
  async function loadTrades(initial) {
    if (!state.pool) return;
    const j = await gt(`/pools/${state.pool}/trades`);
    const fresh = (j.data || []).map(tradeView).filter((t) => !state.seen.has(t.key)).sort((a, b) => a.ts - b.ts);
    for (const t of fresh) {
      state.seen.add(t.key);
      if (!initial) applyTradeToChart(t.ts, t.price, t.usd);
    }
    state.trades = fresh.reverse().concat(state.trades).slice(0, 300);
    renderTrades(initial ? new Set() : new Set(fresh.map((t) => t.key)));
  }
  function renderTrades(newKeys) {
    const fl = $("fl");
    if (!state.trades.length) { fl.innerHTML = `<div class="r"><span>No trades in the last 24h</span></div>`; return; }
    fl.innerHTML = state.trades.slice(0, 150).map((t) => {
      const d = new Date(t.ts * 1000);
      const time = d.toLocaleTimeString("en-GB", { hour12: false });
      return `<a class="r${newKeys.has(t.key) ? " new" : ""}" href="https://bscscan.com/tx/${t.tx}" target="_blank" rel="noopener">
        <span>${time}</span><span class="${t.isBuy ? "buy" : "sell"}">${t.isBuy ? "Buy" : "Sell"}</span>
        <span class="q">${compact(t.amount)}</span><span class="a ${t.isBuy ? "buy" : "sell"}">$${compact(t.usd)}</span>
        <span class="w">${short(t.from)}</span></a>`;
    }).join("");
    $("fc").textContent = state.trades.length + " recent";
  }

  // ---------- stats ----------
  const sameAddr = (a, b) => a.toLowerCase() === b.toLowerCase();
  const bscPairs = (pairs) => (pairs || []).filter((p) => p.chainId === "bsc").sort((a, b) => num(b.liquidity?.usd || 0) - num(a.liquidity?.usd || 0));

  function renderIdentity(pair) {
    const isBase = sameAddr(pair.baseToken.address, CA);
    const t = isBase ? pair.baseToken : pair.quoteToken;
    $("name").textContent = cfg.name || t.name;
    $("sym").textContent = "$" + (cfg.symbol || t.symbol);
    const logo = cfg.logo || (isBase && pair.info?.imageUrl) || "";
    if (logo) { $("logo").src = logo; $("logo").hidden = false; }

    const L = cfg.links || {};
    const info = (isBase && pair.info) || {};
    const social = (type) => info.socials?.find((s) => s.type === type)?.url;
    const links = [
      ["X", L.x || social("twitter")],
      ["Telegram", L.telegram || social("telegram")],
      ["Website", L.website || info.websites?.[0]?.url],
      ["BscScan", `https://bscscan.com/token/${CA}`],
    ];
    const box = $("links");
    box.textContent = "";
    for (const [label, url] of links) {
      if (!url || !/^https?:\/\//i.test(url)) continue;
      const a = document.createElement("a");
      a.href = url; a.target = "_blank"; a.rel = "noopener"; a.textContent = label;
      box.appendChild(a);
    }
  }

  function renderPairs(pairs) {
    const top = pairs[0];
    const price = state.isBase ? num(top.priceUsd) : num(top.priceUsd) / num(top.priceNative);
    $("price").innerHTML = fmtPriceHtml(price);
    const ch = num(top.priceChange?.h24);
    const chEl = $("change");
    if (state.isBase && isFinite(ch)) {
      chEl.textContent = (ch >= 0 ? "+" : "") + ch.toFixed(2) + "% 24h";
      chEl.className = "s " + (ch >= 0 ? "up" : "dn");
    } else { chEl.textContent = " "; chEl.className = "s"; }

    const mc = num(top.marketCap), fdv = num(top.fdv);
    $("mcap").innerHTML = usd(isFinite(mc) && mc > 0 ? mc : fdv);
    $("fdv").textContent = isFinite(fdv) ? "FDV " + usd(fdv) : " ";

    const sum = (f) => pairs.reduce((s, p) => s + (num(f(p)) || 0), 0);
    $("vol").innerHTML = usd(sum((p) => p.volume?.h24));
    $("txns").innerHTML = `<span class="buy">${sum((p) => p.txns?.h24?.buys)} buys</span> · <span class="sell">${sum((p) => p.txns?.h24?.sells)} sells</span>`;
    $("liq").innerHTML = usd(sum((p) => p.liquidity?.usd));
    $("pool").textContent = `${top.baseToken.symbol} / ${top.quoteToken.symbol}` + (pairs.length > 1 ? ` +${pairs.length - 1} pools` : "");
    document.title = `${fmtPriceText(price)} · ${$("name").textContent} ${$("sym").textContent}`;
  }

  async function loadSupply() {
    const [dec, total] = await Promise.all([ethCall("0x313ce567"), ethCall("0x18160ddd")]);
    state.decimals = Number(dec) || 18;
    state.supply = toUnits(total);
    $("supply").innerHTML = compactUnit(state.supply);
  }
  function compactUnit(n) {
    const s = compact(n);
    const m = s.match(/^([\d.]+)([KMBT]?)$/);
    return m && m[2] ? withUnit(m[1], m[2]) : s;
  }
  async function loadBurn() {
    const raw = (await Promise.all(DEAD.map(balanceOf))).reduce((s, b) => s + b, 0n);
    const burned = toUnits(raw);
    const pct = state.supply > 0 ? (burned / state.supply) * 100 : 0;
    $("burn").innerHTML = withUnit(pct.toFixed(2), "%");
    $("burnS").textContent = compact(burned) + " tokens";
  }

  // ---------- header ----------
  function renderStatic() {
    $("caAddr").textContent = short(CA);
    $("lnBuy").href = `https://pancakeswap.finance/swap?chain=bsc&outputCurrency=${CA}`;
    $("lnChart").href = `https://dexscreener.com/bsc/${CA}`;
    $("lnScan").href = `https://bscscan.com/token/${CA}`;
    $("ca").onclick = async () => {
      try { await navigator.clipboard.writeText(CA); } catch { return; }
      const b = $("ca"); b.classList.add("copied"); $("caAddr").textContent = "Copied";
      setTimeout(() => { b.classList.remove("copied"); $("caAddr").textContent = short(CA); }, 1200);
    };
    for (const b of $("tf").querySelectorAll("button")) {
      b.onclick = () => {
        if (state.tf === b.dataset.tf) return;
        for (const o of $("tf").querySelectorAll("button")) o.setAttribute("aria-pressed", String(o === b));
        state.tf = b.dataset.tf;
        loadCandles().then(() => chart.timeScale().scrollToRealTime()).catch(markStale);
      };
    }
  }

  function markLive() { const l = $("live"); l.classList.remove("stale", "flash"); void l.offsetWidth; l.classList.add("flash"); l.lastChild.textContent = "live"; }
  function markStale(e) { const l = $("live"); l.classList.add("stale"); l.lastChild.textContent = e?.status === 429 ? "rate limited" : "reconnecting"; }
  function fail(msg) { $("empty").hidden = false; $("empty").textContent = msg; document.documentElement.classList.add("ready"); }
  function every(ms, fn) { setInterval(() => fn().then(markLive, markStale), ms); }

  // ---------- boot ----------
  async function boot() {
    initChart();
    if (!/^0x[a-fA-F0-9]{40}$/.test(CA)) return fail("Set your token's contract address in config.js");
    renderStatic();

    let pairs;
    try { pairs = bscPairs(await getJson(DS + CA)); } catch { return fail("Could not load token data. Refresh to retry."); }
    if (!pairs.length) return fail("No liquidity pool found for this token yet. The page fills in once it has a pool on PancakeSwap.");
    state.pool = pairs[0].pairAddress.toLowerCase();
    state.isBase = sameAddr(pairs[0].baseToken.address, CA);
    renderIdentity(pairs[0]);
    renderPairs(pairs);

    loadSupply().then(loadBurn).catch(() => {});
    document.documentElement.classList.add("ready");
    try {
      await loadCandles();
      chart.timeScale().scrollToRealTime();
    } catch (e) {
      $("empty").hidden = false;
      $("empty").textContent = e.status === 404 ? "Chart appears once GeckoTerminal indexes the pool." : "Chart is busy, retrying shortly.";
    }
    await loadTrades(true).catch(() => {});

    every(POLL_STATS, async () => renderPairs(bscPairs(await getJson(DS + CA))));
    every(POLL_TRADES, () => loadTrades(false));
    every(POLL_SLOW, async () => { await loadSupply(); await loadBurn(); });
    every(POLL_SLOW, async () => { if (!state.candles.length || Date.now() - state.candlesAt > POLL_CANDLES) await loadCandles(); });
  }

  boot();
})();
