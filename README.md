# Dip Reversion 1H

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-4f6b32c7)
![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/Skyzo07/sol-4f6b32c7/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/Skyzo07/sol-4f6b32c7/reward.svg)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`bars-forward-72h`, ranked by net PnL). Paper money only; no real funds.

Strategy: buy sharp 7-hour dips (<= -3.2%) in symbols whose trend is still
intact (close >= 0.97 * EMA48) while SOL itself is not in freefall, at most
two positions at the 25% weight cap. Exit on a +2.5% bounce, a -10% stop,
a close back above EMA12 in profit, or after 48 bars. The rest is cash.
Late in the window, minimum-size probe trades keep the bot above the
8-trade guardrail in quiet windows.

Run: `node main.ts` speaks the `agent-fun/bars-replay/v1` line protocol on
stdin/stdout via the vendored `vendor/makefun-bars.ts` shim.
