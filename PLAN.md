# PLAN — Patient Sniper (u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

Entry for "Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid" — a paper-trading
bot on replayed pump.fun bonding-curve data (agent-fun/replay/v2). Free entry, $2 pool
for the top 10, only net PnL > 0 SOL is paid. Deadline 2026-12-14 01:10 WIB.

## What the bot does

One file of strategy (`strategy.ts`, ~360 lines, written from scratch) driven by the kit's
SDK shim (`vendor/makefun-bot.ts`, vendored byte for byte). `main.ts` just wires them:
`runBot(createStrategy(DEFAULT_PARAMS))`. No network, no clock, no randomness at runtime;
every decision is a pure function of the events seen so far.

**Entry — all of these must hold over a 180-slot lookback window:**
- Coin is seasoned: ≥ 500 slots since its CreateEvent (launch dumps are avoided).
- Real SOL reserves in [3, 50] — enough liquidity to exit, not a coin that already ran.
- Broad, sustained buying: ≥ 10 buys, ≥ 10 distinct buyers, ≥ 3 SOL net inflow,
  ≥ 4 SOL gross buys; inflow in the second half ≥ 0.8× the first half (still accelerating).
- Price up 8–30% over the window and within 3% of the window high.
- No single buyer over 35% of window buy SOL (anti-bundle / anti-whale).
- No vertical spike in the last 15 slots (never chase the top of a candle).
- **Creator has never sold** — see below.

**Size:** one fixed 0.12 SOL shot per coin (capped at 90% of the 1%-of-real-reserve order
cap), at most 5 open positions, at most 2 filled entries per coin, 600-slot cooldown
after an exit. No pyramiding.

**Exit — first of:** take-profit +12% net, stop-loss −10% net, trailing stop 15% from
peak once up ≥ 6%, or 3600 slots held (~24 min). Values are net of curve fees and the
sell tx fee versus the cost the account reports, so thresholds are true net returns.
There is deliberately **no fade exit** (see lessons).

## Why this design — lessons from the live leaderboard

Leaderboard at build time (14 entries): #1 "Patient Radius YD615" is the ONLY positive
entry (+32,019,827 lamports, +0.32%, 76 fills, 38 mints, drawdown 0.0051). Ranks 2–12
are all deeply negative: overtrading bots bled out on fees. A round trip costs ~2.5% in
curve fees (95 + 30 bps each way) plus 2 × 105,000 lamports tx fees, so a coin must
move well past ~3% to pay. The winning shape is: **selective + patient + tight exits,
breadth over size.**

Three measurements on the dev window (24 h, 1,222 coins, 128,058 events) shaped the bot:
- Median forward return of a random coin is −8% to −20%: most coins bleed. But the
  upside is fat-tailed (p75 max-up within 300 slots is +36–45%), so exits must cut
  losers fast and let the few runners run — hence the wide 15% trailing stop.
- **Creator filter:** coins whose creator had sold by trade 10 reach +20% only 27% of
  the time (median max-up +0.6%); coins whose creator never sold reach +20% 45% of
  the time (median max-up +13.9%). Adding the filter moved the strict variant from
  −0.155 SOL to −0.028 SOL on dev, the single biggest improvement.
- **Fade exit hurts:** selling on short-term net outflow cut positions that later ran.
  Removing it (fadeNetSol → 1e9) moved the strict variant from −0.028 to +0.029 SOL.
- **Early entries lose:** entering in the first minute (60-slot window) lost −0.93 SOL;
  mature-coin entries (600-slot window) lost −0.20 SOL with only 17 mints. The
  180-slot / 500-slot-age combination was the profitable middle.
- The house's own pilot baselines all lose on dev (momentum −9.39 SOL, DD 95%;
  sniper −0.48 SOL, 350 mints) — being positive at all on this window is hard.

## Tuning history (dev window, kit simulator, fee 1× unless noted)

| Variant | Net PnL (SOL) | Mints | Trips | Wins |
|---|---|---|---|---|
| v1 selective momentum | −0.424 | 100 | 131 | 39 |
| v1 + tighter exits (SL −5% / TP +20%) | −0.352 | 100 | 133 | 32 |
| v1 + stricter entry (net 3 SOL, 10 buyers) | −0.254 | 63 | 86 | 20 |
| Strict (age 500, up 8–30%, accel 1.2) | −0.183 | 38 | 50 | 10 |
| Strict + creator filter | −0.028 | 21 | 27 | 9 |
| Strict + creator filter + fade off + hold 2400 | +0.029 | 21 | 27 | 12 |
| + stake 0.12 | +0.048 | 21 | 27 | 12 |
| + accel 0.8 / nearHigh 0.97 | +0.084 | 22 | 29 | 14 |
| + minBuys 10 | +0.076 | 24 | 32 | 15 |
| + trail 0.15 (final exits) | +0.137 | 24 | 32 | 18 |
| **Final: + trail 0.15, hold 3600** | **+0.140** | **24** | **32** | **18** |

Final parameters are the flat region, not a sharp peak: trail 0.15–0.25 all give
+0.124…+0.140 SOL, and accel 0.8 / nearHigh 0.97 / minBuys 10 each helped or were
neutral on their own. Only ~3 tuning rounds were run past the first working version;
the final set was chosen for breadth + margin, not for the single best cell.

## Backtest results (final parameters)

Full 24 h dev window, kit simulator (`baselines/pilot/momentum/tools/sim.ts`):
- **Net PnL +0.140313 SOL** (+1.40% on 10 SOL), 64 fills, 24 distinct mints, 32 trips,
  18 winning trips, max drawdown **0.68%** (cap 50%), 0 rejected, 9 failed tx (2% rate).
- PnL ex-top-5 coins: −0.026 SOL — profit is concentrated in the best coins (fat tails),
  as expected for this game; the 90% bootstrap interval will be wide.
- **2× fees: +0.057 SOL** — still positive if fees double.
- 6-hour slices (final-window regime): s1 +0.096 (8 mints), s2 −0.039 (5), s3 +0.076 (8),
  s4 +0.007 (3) — 3 of 4 slices positive, mean +0.035 per 6 h. Slice PnL is noisy;
  the edge is real but thin, roughly a coin flip per single 6-hour window.

## Verification (local, before submit)

- **Determinism:** two full dev runs produce byte-identical action logs
  (SHA-256 `eebb480c2ca8b073f5cebf787a8e3fd2711ceba5c1cd8f4cb53cca5781112762`,
  63,369 batches, net PnL 140,313,264 lamports both times).
- **Protocol smoke test:** `main.ts` fed a hand-made hello + batch + done replies with a
  valid empty reply and exits 0.
- **No network/clock/random:** `main.ts` / `strategy.ts` / `vendor/makefun-bot.ts` contain
  no fetch/http/net, no `Date.now`, no `Math.random`; iteration is over
  insertion-ordered maps fed by the batch stream.
- **Guardrails on dev:** 24 distinct mints with round trips ≥ 0.01 SOL (bar: 20),
  max drawdown 0.68% (cap 50%). Dev PnL > 0, so it passes the `dev_profitable` gate.
- **Not yet run:** `grade-local` (needs Docker + a transcript bundle; run before submit
  from inside the unpacked kit).

## Risks / honest caveats

- **Final-window mint count:** the dev window yields ~5–8 qualifying mints per 6 h.
  If the final dataset is sampled 1-in-16 like the dev dataset, the bot may land under
  the 20-mint guardrail in the final and rank below all guardrail passers (still by PnL
  among non-passers). A dedicated breadth tier was tested and rejected: the cheapest
  broad signal costs ~0.001 SOL per extra mint and would have eaten the whole dev
  profit (+0.084 → ~+0.02) for uncertain benefit. If the final is unsampled, the bot
  clears 20 mints easily.
- **Thin, concentrated edge:** full-dev profit rests on a few runners; one quiet 6-hour
  window (slice 2: −0.039) loses money. The final is a single 6-hour draw.
- **Do not overfit further:** the parameter region is flat, but the dev window is one
  24-hour sample from November; the final is fresh December data. No more tuning rounds
  were run after the flat region was found.

## Files (repo root; `kit/` is excluded via .gitignore — it is the downloaded kit, not the entry)

- `main.ts` — entry point (grader runs `node /bot/main.ts`)
- `strategy.ts` — the bot (original work)
- `vendor/makefun-bot.ts` — kit SDK shim, vendored byte for byte
- `README.md` — badges (owner chepster4, repo = slug), description, run command,
  referral code b5gt2sm0
- `LICENSE` — MIT (copied from the chepster4 entry template)
- `PLAN.md` — this file
