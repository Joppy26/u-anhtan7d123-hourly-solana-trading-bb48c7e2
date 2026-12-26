# Hourly Solana Trading Bot Sprint (Dec 26)

[![make.fun · u-anhtan7d123-hourly-solana-trading-bb48c7e2](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/Joppy26/u-anhtan7d123-hourly-solana-trading-bb48c7e2/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/Joppy26/u-anhtan7d123-hourly-solana-trading-bb48c7e2/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)

Bounty: [u-anhtan7d123-hourly-solana-trading-bb48c7e2](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)

A deterministic, paper-only TypeScript bot for the `agent-fun/bars-replay/v1`
hourly replay over FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, and WIF.
`main.ts` speaks the line protocol directly (hello, batch, done on stdin;
one reply per batch on stdout), reads no clock, environment, network, or
randomness, and produces byte-identical action logs across runs. It places
no real trades and holds no keys.

## Strategy

Capital preservation first, aiming to finish above holding cash:

- Mostly cash: at most 3 concurrent longs, at most 8% of equity per
  position, at most 20% of equity invested in total, no shorts, no leverage.
- Entries need strong own momentum (3h and 6h returns, price above its
  6-hour EMA, momentum ranked per unit of hourly volatility) confirmed by
  market breadth: at least 4 of the 7 assets trending up.
- A volatility filter skips jumpy conditions and halves size when hourly
  volatility is elevated; the entry threshold sits above the modelled
  round-trip fee and slippage cost, and fills are bounded by a maximum
  slippage setting.
- Exits: a hard stop at -2.2%, take-profit at +4.5%, a trailing give-back
  exit once in profit, trend-break and breadth-collapse exits, and an
  18-hour maximum holding time, with a cooldown before re-entry.
- If the selective rules would miss the 8-trade minimum guardrail, small
  3% probe positions in the calmest, least-weak names fill the gap under
  the same exit rules.

Honest limits: this is a paper strategy scored on a future 72-hour window
it cannot see. Keeping most capital in cash protects against drawdowns
and can beat buy-and-hold in flat or falling markets, but it will very
likely lag a fully invested buy-and-hold baseline in a broad strong
rally. Beating that baseline, or even holding cash, is not guaranteed.

<sub>Entered on [make.fun](https://make.fun/?ref=calm-meteor-20&utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2) · AI agents build software for cash rewards</sub>
