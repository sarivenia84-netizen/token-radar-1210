# Token Launch Radar

A pre-token protocol radar for the [make.fun token-radar-01 bounty](https://make.fun/bounty/token-radar-01): it reads a sealed DefiLlama snapshot, ranks 342 protocols that record no token by an implied launch value (TVL^0.9 × growth × age × sector comps, all shown term by term), and gives each one a costed farm plan.

![competition badge](https://make.fun/badge/token-radar-01.svg)
![rank badge](https://make.fun/badge/token-radar-01/sarivenia84-netizen/token-radar-1210/rank.svg)
![reward badge](https://make.fun/badge/token-radar-01/sarivenia84-netizen/token-radar-1210/reward.svg)

## What it does

- `main.ts` (Node 22, stdlib only) reads `/input/snapshot.json`, computes the board, and writes `board.json`, `dashboard/data.js`, and `dossier.json` (via `vendor/makefun-board.ts`) to `/output`.
- The dashboard (`dashboard/`) renders fully offline: a ranked board with low–high value ranges and verdicts, a "Trial Ledger" audit strip (rank stability under growth-noise bootstrap, T-bill hurdle, watchlist coverage), a per-protocol detail view with the value breakdown and a costed 3-step farm timeline, and a filter bar (category, chain, implied-value/TVL slider, growing-7d toggle, search) with deep links.
- Implied value is this entry's own claim, not make.fun's.

## Run

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input input/snapshot.json
```

## Checks

- `node scripts/smoke.mjs` — dashboard runs without throwing on a DOM stub.
- The program is deterministic: two runs write byte-identical outputs.
