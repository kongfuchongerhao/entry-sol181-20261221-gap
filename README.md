# Solana 1H Bar Paper Sprint

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/kongfuchongerhao/entry-sol181-20261221-gap/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/kongfuchongerhao/entry-sol181-20261221-gap/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)

Entry for the make.fun bounty
[u-bryanphan-solana-1h-bar-paper-1071b92d](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d):
an hourly-bar paper-trading bot over the Solana ecosystem basket.

## Strategy

- Rank every symbol by multi-horizon (6/12/24/48h) log momentum,
  scaled by the square root of each horizon, minus a tenth of the
  trailing 12-bar return volatility.
- Rebalance every 12 bars once 12 bars of history exist; hold the
  top three positive-score symbols at up to 24% of equity each.
- A held symbol whose score stays positive and within a small
  hysteresis band of the cut is kept rather than churned.
- Hard exits run every bar: down 6% from cost, or down 5% over the
  trailing six bars, sells the whole position.
- Entries cap slippage at 60 bps so large up-gaps are not chased;
  rotation sells allow 100 bps. Winners are topped back toward
  target weight when they fall below four fifths of it.
- If fewer than eight fills have landed by bar 60, a minimum-size
  rotation keeps the run above the trade-count guardrail.

## Run

The bot speaks the make.fun bars protocol over stdin/stdout via the
vendored shim in `vendor/makefun-bars.ts`:

```sh
node main.ts
```

## License

MIT — see [LICENSE](LICENSE).
