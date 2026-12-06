const GECKO_BASE = process.env.COINGECKO_API_KEY
  ? "https://pro-api.coingecko.com/api/v3/onchain"
  : "https://api.geckoterminal.com/api/v2";

const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

// Canonical fee tier defaults when a DEX pool name does not explicitly include the fee bps (e.g. "0.04%")
const DEX_DEFAULT_FEE_BPS = {
  "raydium-clmm": 25,
  raydium: 25,
  orca: 4,
  meteora: 20,
  "meteora-dlmm": 20,
  pumpswap: 25,
};

function geckoHeaders() {
  const h = { Accept: "application/json", "User-Agent": "SolYieldLab/1.0" };
  if (process.env.COINGECKO_API_KEY) {
    h["x-cg-pro-api-key"] = process.env.COINGECKO_API_KEY;
  }
  return h;
}

const apiCache = new Map();

async function fetchJson(url, timeoutMs = 12000) {
  const cached = apiCache.get(url);
  if (cached && Date.now() - cached.ts < 300_000) return cached.val;
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url, { headers: geckoHeaders(), signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 429) {
      await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
      lastErr = new Error(`HTTP 429 from ${url}`);
      continue;
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status} from ${url}: ${txt.slice(0, 120)}`);
    }
    const val = await res.json();
    apiCache.set(url, { ts: Date.now(), val });
    if (apiCache.size > 200) apiCache.delete(apiCache.keys().next().value);
    return val;
  }
  throw lastErr;
}

async function fetchDexScreenerFallbackPools(mint) {
  const res = await fetch(`https://api.dexscreener.com/token-pairs/v1/solana/${mint}`, {
    headers: { Accept: "application/json", "User-Agent": "SolYieldLab/1.0" },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`DexScreener fallback HTTP ${res.status}`);
  const pairs = await res.json();
  return (Array.isArray(pairs) ? pairs : []).map((p) => ({
    attributes: {
      address: p.pairAddress,
      name: `${p.baseToken?.symbol || "?"} / ${p.quoteToken?.symbol || "?"}`,
      reserve_in_usd: p.liquidity?.usd || 0,
      volume_usd: { h24: p.volume?.h24 || 0 },
      pool_created_at: p.pairCreatedAt ? new Date(p.pairCreatedAt).toISOString() : null,
      price_change_24h: p.priceChange?.h24 ?? 0,
      price_usd: Number(p.priceUsd || 1),
    },
    relationships: { dex: { data: { id: p.dexId || "solana-dex" } } },
  }));
}

export function isValidSolanaAddress(addr) {
  return typeof addr === "string" && BASE58_RE.test(addr.trim());
}

/**
 * Extracts explicit fee tier in basis points from pool name if present (e.g. "SOL / USDC 0.04%" -> 4 bps),
 * otherwise falls back to canonical Solana DEX fee tier.
 */
export function parseFeeBps(poolName, dexId) {
  const m = String(poolName || "").match(/(\d+(?:\.\d+)?)\s*%/);
  if (m) {
    const pct = Number(m[1]);
    if (Number.isFinite(pct) && pct > 0 && pct <= 5) {
      return Math.round(pct * 100);
    }
  }
  return DEX_DEFAULT_FEE_BPS[String(dexId || "").toLowerCase()] ?? 25;
}

/**
 * Exact constant-product AMM Impermanent Loss given price ratio k = P_end / P_start.
 * Returns negative decimal (e.g. -0.0572 means -5.72% IL vs 50/50 HODL).
 */
export function constantProductIL(priceRatio) {
  if (!Number.isFinite(priceRatio) || priceRatio <= 0) return 0;
  return (2 * Math.sqrt(priceRatio)) / (1 + priceRatio) - 1;
}

/**
 * Concentrated Liquidity (CLMM / Uniswap v3 / Raydium CLMM / Orca Whirlpool / Meteora DLMM)
 * capital-efficiency multiplier and amplified IL calculation for symmetric +/- rangePct around entry price.
 * rangePct = null or >= 100 represents Full Range (constant product, multiplier = 1).
 */
export function simulateLpPosition({
  depositUsd,
  poolTvlUsd,
  avgDailyVolumeUsd,
  feeBps,
  candles, // Array of [ts, open, high, low, close, volumeUsd], newest first OR oldest first
  rangePct = null, // e.g. 15 means +/- 15% concentrated range; null = full range
  horizonDays = 30,
}) {
  if (!Number.isFinite(depositUsd) || depositUsd <= 0) throw new Error("depositUsd must be positive");
  if (!Number.isFinite(poolTvlUsd) || poolTvlUsd <= 0) throw new Error("poolTvlUsd must be positive");

  const sorted = [...(candles || [])].sort((a, b) => a[0] - b[0]);
  const daysObserved = sorted.length;

  // Capital efficiency multiplier L_clmm / L_full for symmetric [1 - r, 1 + r] range
  let concentrationMultiplier = 1;
  let lowerBoundRatio = 0;
  let upperBoundRatio = Infinity;
  if (rangePct != null && rangePct > 0 && rangePct < 99) {
    const r = rangePct / 100;
    lowerBoundRatio = 1 - r;
    upperBoundRatio = 1 + r;
    const sqrtLower = Math.sqrt(lowerBoundRatio);
    // Exact Uni-v3 capital efficiency factor = 1 / (1 - sqrt(P_min / P_0))
    concentrationMultiplier = Math.min(18, 1 / Math.max(0.05, 1 - sqrtLower));
  }

  let entryPrice = 1;
  let endPrice = 1;
  let inRangeDays = daysObserved;
  let maxDrawdownPct = 0;
  let realizedDailyVolSum = 0;
  const dailyReturns = [];
  const priceSeries = [];

  if (daysObserved > 0) {
    entryPrice = Number(sorted[0][1] || sorted[0][4] || 1);
    endPrice = Number(sorted[daysObserved - 1][4] || entryPrice);
    inRangeDays = 0;
    let peak = entryPrice;

    for (let i = 0; i < daysObserved; i++) {
      const [ts, o, h, l, c, v] = sorted[i].map(Number);
      realizedDailyVolSum += Number.isFinite(v) ? v : 0;
      if (c > peak) peak = c;
      const dd = peak > 0 ? ((peak - c) / peak) * 100 : 0;
      if (dd > maxDrawdownPct) maxDrawdownPct = dd;
      if (i > 0 && sorted[i - 1][4] > 0) {
        dailyReturns.push(Math.log(c / Number(sorted[i - 1][4])));
      }
      const ratio = entryPrice > 0 ? c / entryPrice : 1;
      const inRange = ratio >= lowerBoundRatio && ratio <= upperBoundRatio;
      if (inRange) inRangeDays++;
      priceSeries.push({
        date: new Date(ts * 1000).toISOString().slice(0, 10),
        close: c,
        ratio,
        volumeUsd: v,
        inRange,
      });
    }
  }

  const timeInRangePct = daysObserved > 0 ? (inRangeDays / daysObserved) * 100 : 100;
  const effectiveDailyVolumeUsd =
    daysObserved >= 3 && realizedDailyVolSum > 0 ? realizedDailyVolSum / daysObserved : Math.max(0, avgDailyVolumeUsd);

  const feeRate = feeBps / 10_000;
  const poolShare = depositUsd / (poolTvlUsd + depositUsd);
  const effectiveShare = Math.min(1, poolShare * concentrationMultiplier);
  const dailyFeesFullRangeUsd = effectiveDailyVolumeUsd * feeRate * poolShare;
  const dailyFeesExpectedUsd = effectiveDailyVolumeUsd * feeRate * effectiveShare * (timeInRangePct / 100);

  const projectedFeesUsd = dailyFeesExpectedUsd * horizonDays;
  const annualizedFeeAprPct = (dailyFeesExpectedUsd * 365 * 100) / depositUsd;
  const fullRangeAprPct = (dailyFeesFullRangeUsd * 365 * 100) / depositUsd;

  // Impermanent loss over observed historical window
  const priceRatio = entryPrice > 0 ? endPrice / entryPrice : 1;
  const baseIlDecimal = constantProductIL(priceRatio);
  // Clamped concentrated IL approximation (scaled by concentration within range, capped at full single-sided conversion)
  const effectiveIlDecimal =
    rangePct != null && rangePct > 0 && rangePct < 99
      ? Math.max(-0.5, baseIlDecimal * Math.min(concentrationMultiplier, 4.5))
      : baseIlDecimal;
  const ilUsd = depositUsd * effectiveIlDecimal; // negative number

  const hodlValueUsd = depositUsd * (0.5 + 0.5 * priceRatio);
  const lpValueBeforeFeesUsd = hodlValueUsd + ilUsd;
  const lpFinalValueUsd = lpValueBeforeFeesUsd + projectedFeesUsd;
  const netVsHodlUsd = projectedFeesUsd + ilUsd;
  const netVsDepositUsd = lpFinalValueUsd - depositUsd;

  // Annualized realized volatility from log returns
  let annualizedVolPct = null;
  if (dailyReturns.length >= 2) {
    const mean = dailyReturns.reduce((a, b) => a + b, 0) / dailyReturns.length;
    const variance = dailyReturns.reduce((a, b) => a + (b - mean) ** 2, 0) / (dailyReturns.length - 1);
    annualizedVolPct = Math.sqrt(variance) * Math.sqrt(365) * 100;
  }

  // Stress-test scenarios across price moves (-50%, -25%, -10%, 0%, +10%, +25%, +50%, +100%)
  const scenarios = [0.5, 0.75, 0.9, 1.0, 1.1, 1.25, 1.5, 2.0].map((k) => {
    const ilDec =
      rangePct != null && rangePct > 0 && rangePct < 99
        ? Math.max(-0.5, constantProductIL(k) * Math.min(concentrationMultiplier, 4.5))
        : constantProductIL(k);
    const inBand = k >= lowerBoundRatio && k <= upperBoundRatio;
    const fees = inBand ? projectedFeesUsd : projectedFeesUsd * 0.45;
    const ilDollar = depositUsd * ilDec;
    return {
      priceMovePct: Math.round((k - 1) * 100),
      priceRatio: k,
      ilPct: ilDec * 100,
      ilUsd: ilDollar,
      estFeesUsd: fees,
      netVsHodlUsd: fees + ilDollar,
      inRange: inBand,
    };
  });

  // Risk warnings (make risk explicitly visible — core Track requirement!)
  const riskNotes = [];
  if (poolTvlUsd > 300_000_000 && effectiveDailyVolumeUsd / poolTvlUsd < 0.02) {
    riskNotes.push("Potential inflated/low-utilization TVL detected — verify pool reserves on-chain before depositing.");
  }
  if (timeInRangePct < 60 && rangePct != null) {
    riskNotes.push(`Tight ±${rangePct}% range was out-of-range ${(100 - timeInRangePct).toFixed(0)}% of the observed days (zero fees earned while out of range).`);
  }
  if (netVsHodlUsd < 0) {
    riskNotes.push(`Over this historical window, Impermanent Loss ($${Math.abs(ilUsd).toFixed(2)}) exceeded estimated LP fees ($${projectedFeesUsd.toFixed(2)}).`);
  }
  if (annualizedVolPct != null && annualizedVolPct > 90) {
    riskNotes.push(`High realized volatility (${annualizedVolPct.toFixed(0)}% annualized) increases rebalancing / IL drag.`);
  }

  return {
    inputs: { depositUsd, poolTvlUsd, feeBps, rangePct, horizonDays },
    metrics: {
      daysObserved,
      entryPrice,
      endPrice,
      priceChangePct: (priceRatio - 1) * 100,
      effectiveDailyVolumeUsd,
      dailyTurnoverRatio: effectiveDailyVolumeUsd / poolTvlUsd,
      concentrationMultiplier,
      timeInRangePct,
      annualizedFeeAprPct,
      fullRangeAprPct,
      dailyFeesExpectedUsd,
      projectedFeesUsd,
      ilPct: effectiveIlDecimal * 100,
      ilUsd,
      hodlValueUsd,
      lpFinalValueUsd,
      netVsHodlUsd,
      netVsDepositUsd,
      maxDrawdownPct,
      annualizedVolPct,
      breakevenDaysToCoverIl: dailyFeesExpectedUsd > 0 && ilUsd < 0 ? Math.abs(ilUsd) / dailyFeesExpectedUsd : 0,
    },
    riskNotes,
    scenarios,
    priceSeries,
  };
}

export async function comparePoolsForToken(mint, { depositUsd = 10000, rangePct = null, horizonDays = 30 } = {}) {
  if (!isValidSolanaAddress(mint)) {
    throw new Error("Invalid Solana token mint address.");
  }
  let rawPools = [];
  let sourceLabel = process.env.COINGECKO_API_KEY
    ? "CoinGecko Onchain Pro API"
    : "CoinGecko GeckoTerminal Solana API";
  try {
    const poolsRes = await fetchJson(`${GECKO_BASE}/networks/solana/tokens/${mint}/pools?page=1`);
    rawPools = poolsRes?.data || [];
  } catch (err) {
    if (String(err?.message || "").includes("429")) {
      rawPools = await fetchDexScreenerFallbackPools(mint);
      sourceLabel = "DexScreener Live Solana Fallback (CoinGecko free-tier rate-limited)";
    } else {
      throw err;
    }
  }

  // Filter out likely spoofed-TVL pools (e.g. >$500M TVL with tiny turnover) while flagging them transparently
  const candidates = rawPools
    .map((p) => {
      const a = p.attributes || {};
      const dex = p.relationships?.dex?.data?.id || "solana-dex";
      const tvl = Number(a.reserve_in_usd || 0);
      const vol24 = Number(a.volume_usd?.h24 || 0);
      const feeBps = parseFeeBps(a.name, dex);
      const suspiciousTvl = tvl > 300_000_000 && vol24 / Math.max(1, tvl) < 0.02;
      return {
        address: a.address,
        name: a.name,
        dex,
        tvlUsd: tvl,
        volume24hUsd: vol24,
        feeBps,
        poolCreatedAt: a.pool_created_at || null,
        suspiciousTvl,
        rawFeeAprPct: tvl > 0 ? ((vol24 * (feeBps / 10_000) * 365) / tvl) * 100 : 0,
      };
    })
    .filter((p) => p.tvlUsd >= 10_000 && p.volume24hUsd > 0)
    .sort((a, b) => {
      if (a.suspiciousTvl !== b.suspiciousTvl) return a.suspiciousTvl ? 1 : -1;
      return b.volume24hUsd - a.volume24hUsd;
    })
    .slice(0, 6);

  // Fetch real 30-day daily OHLCV for the top 3 pools with gentle pacing to stay well inside free-tier RPM
  const enriched = [];
  for (const pool of candidates.slice(0, 3)) {
    let candles = [];
    try {
      const ohlcv = await fetchJson(`${GECKO_BASE}/networks/solana/pools/${pool.address}/ohlcv/day?aggregate=1&limit=30`);
      candles = ohlcv?.data?.attributes?.ohlcv_list || [];
    } catch {
      candles = [];
    }
    const sim = simulateLpPosition({
      depositUsd,
      poolTvlUsd: pool.tvlUsd,
      avgDailyVolumeUsd: pool.volume24hUsd,
      feeBps: pool.feeBps,
      candles,
      rangePct,
      horizonDays,
    });
    enriched.push({
      ...pool,
      simulation: sim,
      links: {
        geckoterminal: `https://www.geckoterminal.com/solana/pools/${pool.address}`,
        solscan: `https://solscan.io/account/${pool.address}`,
      },
    });
    if (!process.env.COINGECKO_API_KEY) {
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  return {
    checkedAt: new Date().toISOString(),
    dataSource: sourceLabel,
    mint,
    depositUsd,
    rangePct,
    horizonDays,
    pools: enriched,
  };
}
