# SolYield Lab — Solana LP Position Planner & Real-History IL Simulator

- **Live Public Demo**: https://baesy2.github.io/solyield-lab/
- **GitHub Repository**: https://github.com/BAESY2/solyield-lab

![SolYield Lab Live UI](demo-screenshot.png)

Built for **CoinGecko × Superteam Long Tail Hackathon — Trading & Financial Markets Track** (`$3,000` 1st / `$2,000` 2nd / `$1,250` 3rd USDC, Deadline Dec 15 · Results Dec 22, 2026).

- **Track URL**: https://superteam.fun/earn/listing/long-tail-trading-and-financial-markets-with-coingecko-data/

## What It Does
- **Cross-DEX Pool Comparison (Raydium, Orca, Meteora)**: Enter any Solana token mint (WSOL, JUP, BONK, RAY, or any long-tail SPL token) to compare active DEX pools side-by-side on TVL, 24h volume, fee tier, realized capital turnover, fee APR, and historical Impermanent Loss.
- **Real 30-Day Historical OHLCV Backtest**: Pulls live daily candles from CoinGecko Onchain / GeckoTerminal (`/networks/solana/pools/{pool}/ohlcv/day`), computes exact **time-in-range %**, realized annualized volatility, max drawdown, exact Uniswap-v2/CLMM Impermanent Loss (`2*sqrt(k)/(1+k) - 1`), and Net LP PnL vs 50/50 HODL.
- **Explicit Risk Transparency**: Automatically flags spoofed/low-utilization TVL pools, tight CLMM out-of-range fee shutoff, and negative net-vs-HODL regimes, plus an 8-point price-move stress test (`-50%` to `+100%`).
- **Phantom Wallet Connect**: Connect Phantom directly in the browser.

## Run & Test
```bash
npm test   # 5/5 automated unit + live CoinGecko Solana OHLCV integration tests
npm start  # http://localhost:3081
```

---
**More from the author:** [ZEC Route — non-custodial Zcash swaps](https://zecroute.com) · [ZecPocket — non-custodial ZEC wallet](https://zecpocket.com)
