# clean-pump-dec25-makefun

[![make.fun · u-luna-dev-clean-pump-fun-6h-paper-trading-02211280](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/nnt94/clean-pump-dec25-makefun/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/nnt94/clean-pump-dec25-makefun/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

Entry **"Breadth, Then a Runner"** for the make.fun bounty **Clean Pump.fun 6H Paper Trading Benchmark (Dec 24)** — a deterministic paper-trading bot for the `pumpfun-replay/v2` harness, ranked by net PnL over an unseen future 6-hour window. Paper money only; no real funds are traded.

## Idea

Most fresh pump.fun curves die, and the first vertical candle is usually the exit liquidity, not the entry. This bot refuses to chase height. It waits for **breadth**: many distinct buyers — with enough of them buying *recently*, and no single whale dominating buy volume — sustained net SOL inflow (an exponentially decayed flow score), little sell pressure, and a real SOL reserve deep enough that a capped order is not the market, while the price has lifted only moderately from where the curve was first seen and is not printing its exact parabolic peak. Candidates are ranked by live breadth, inflow and reserve depth, because the per-order cap is a share of reserve: shallow curves silently shrink conviction to probe size, so scarce slots go where size can actually be expressed, and the wanted stake itself scales with conviction (0.30–0.60 SOL, always under the cap). Because that signal is rare, a pace tracker adds minimum-size breadth probes only when the bot falls behind the entry pace the 20-coin guardrail needs in six hours. One entry per mint ever, at most five open at once.

Exits split the difference between fast hands and a right tail: at +45% the bot **banks half** the position, and the remainder runs behind a roughly break-even stop toward a +120% second target with a trailing give-back — the banked half keeps the discipline, the runner keeps the tail a crowded field rewards. The un-banked half still cuts at −18%, bails on distribution flow, leaves when depth vanishes, and dead money (underwater with inflow gone) is cut early instead of parking a slot. Rejected or failed orders are reconciled from the fill stream: a failed sell — including a failed bank-half — is retried under the same rules instead of stranding the position and its slot, and a failed buy hands its pace count back so probes can compensate on other mints (the mint itself stays burned). Everything is a pure function of the event stream: no clock, no randomness, no network, no lookahead, no hardcoded coins. The final window is unseen future data, so no local score is a promise.

## Run

Requires Node 22.18 or later (runs TypeScript directly). The grader runs it as `node main.ts` and speaks the `agent-fun/replay/v2` protocol over stdin/stdout; `main.ts` is self-contained with no dependencies.

```sh
node main.ts
```

<sub>Entered on make.fun ref=nnt-20</sub>
