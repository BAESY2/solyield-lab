import assert from "node:assert/strict";
import test from "node:test";
import { comparePoolsForToken, constantProductIL, parseFeeBps, simulateLpPosition } from "../lib/lp-engine.mjs";
import { createServer } from "../server.mjs";

test("constantProductIL matches exact AMM formula (2x price -> -5.719%)", () => {
  const il2x = constantProductIL(2.0);
  assert.ok(Math.abs(il2x - -0.0571909584) < 1e-6, `unexpected IL for 2x: ${il2x}`);
  assert.equal(constantProductIL(1.0), 0);
});

test("parseFeeBps parses explicit pool fee tiers and defaults accurately", () => {
  assert.equal(parseFeeBps("SOL / USDC 0.04%", "orca"), 4);
  assert.equal(parseFeeBps("JUP / SOL 0.25%", "raydium-clmm"), 25);
  assert.equal(parseFeeBps("BONK / SOL", "meteora-dlmm"), 20);
});

test("simulateLpPosition quantifies CLMM out-of-range risk and IL > fees warning", () => {
  const candles = [
    [1796000000, 100, 105, 98, 100, 500_000],
    [1796086400, 100, 130, 99, 130, 500_000],
    [1796172800, 130, 145, 128, 145, 500_000],
    [1796259200, 145, 150, 140, 150, 500_000],
  ];
  const sim = simulateLpPosition({
    depositUsd: 10_000,
    poolTvlUsd: 10_000_000,
    avgDailyVolumeUsd: 500_000,
    feeBps: 25,
    candles,
    rangePct: 10,
    horizonDays: 30,
  });
  assert.ok(sim.metrics.timeInRangePct <= 50, "expected tight range to spend >=50% out of range on +50% move");
  assert.ok(sim.metrics.ilUsd < 0, "expected negative IL");
  assert.ok(sim.riskNotes.length >= 1, "expected explicit risk warnings");
  assert.equal(sim.scenarios.length, 8);
});

test("live end-to-end comparePoolsForToken fetches real Solana DEX pools & 30d OHLCV for JUP", async () => {
  const res = await comparePoolsForToken("JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", {
    depositUsd: 10000,
    rangePct: 15,
    horizonDays: 30,
  });
  assert.ok(res.pools.length >= 1, "expected at least 1 live JUP Solana pool");
  assert.ok(res.pools[0].tvlUsd > 50_000);
  assert.ok(res.pools[0].simulation.metrics.annualizedFeeAprPct >= 0);
});

test("HTTP server serves /api/compare and UI", async () => {
  const srv = createServer();
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = srv.address().port;
  try {
    const html = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
    assert.ok(html.includes("SolYield Lab"));
    const api = await fetch(`http://127.0.0.1:${port}/api/compare?mint=JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN&deposit=5000&range=15&days=30`).then((r) => r.json());
    assert.ok(Array.isArray(api.pools) && api.pools.length >= 1);
  } finally {
    srv.close();
  }
});
