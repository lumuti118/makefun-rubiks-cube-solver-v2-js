# Rubik's Cube Solver v2 — TypeScript two-phase + round-robin + multi-axis

Pure-TypeScript Kociemba two-phase solver for the make.fun
`rubiks-cube-solver-01-run-20261206` bounty ($150, 50 paid places).
Written fresh in this session; no dependency on the v1 repo.

## Result (practice set, local)

| | lengths (i001–i010) | score |
|---|---|---|
| v1 (submitted entry 01a2492f) | 19, 20, 20, 20, 19, 20, 20, 18, 19, 19 | 668.504 |
| **v2 (this repo)** | **19, 18, 19, 19, 19, 19, 19, 18, 19, 18** | **716.293** |

Deterministic: every search is cut off by a NODE COUNT, never by the wall
clock; no `Date.now()`, no `Math.random()`. Two local runs are byte-identical.
Local wall time ~44–50s user time for 600M nodes (limit 60s).

## How it works

All node budgets are drawn from one global pool (600M nodes). Phases, in order:

1. **Seed** — kit-style keep-improving two-phase driver (2M nodes/cube). It does
   NOT stop at the first solution (the first G1 state in DFS order usually has a
   long phase-2, e.g. 22 vs the 19 the keep-improving driver finds).
2. **Round-robin d1=12 on all three axes** (perSeq 100k). One phase-1 DFS per
   axis; every G1 state gets a bounded phase-2 attempt in DFS order (NOT
   best-first by d2min — measured weaker). Identical phase-2 subproblems are
   deduplicated. This alone finds i001→19 (RL axis), i004→20 (RL), i007→20
   (FB), i010→18 (RL) — improvements the single-axis d1=12 missed. It also
   ranks the axes for phase 3 by (d1≤12 bestLen, prom1 desc, bestTot):
   `prom1` = number of G1 states with d1+d2min ≤ bestLen−1, which was measured
   to pick the true depth-13 winner where bestTot ties (i002/i003 → FB axis).
3. **Round-robin d1=13 on the best axis**, worst cubes first, cheapest
   estimated cost first (estCost = d1=12 enum × 12). Finds i002→18 (FB),
   i004→19 (RL), i007→19 (FB). Improvements are found LATE in the enumeration
   (i002's 18 at node 101M of 121M; i003's at 87M of 95M), so runs must not be
   truncated — the per-cube cap is 130M and the reserve is only 5M.
4. **Round-robin d1=13 on the second-best axis** (leftover budget only).
5. **Premove round-robin (d1=11)** on the worst cubes, 18 premoves.
6. **Suffix IDA\* polish** on leftover nodes only (3 worst cubes, 1M each).
   Measured: never improved a solution in any run (the suffixes are already
   near-optimal); kept tight so it cannot steal budget from two-phase.

### Pruning

Phase-1 bound = max(sliceFlip, sliceTwist, joint (twist,flip) PDB). The joint
PDB (4.48M states, built in ~1.4s) raises dist1 at the root by +1 on most
cubes and cuts phase-1 enumeration by 56–63% (admissible: same G1 counts).
Phase-2 bound = max(sliceURtoDFParity, sliceURFtoDLFParity).

## What did not work (measured)

- **Optimal IDA\* + PDB in TS**: joint PDBs raise h(root) only 5→8; IDA\*
  T=18 on i002 ran 100M nodes without finding a solution (~3M nodes/s).
  Corner PDB (88M states) is unbuildable in JS within 60s. Infeasible in TS;
  the WASM route is a different builder's lane.
- **U3 (16-move solution on i002 via a d1≥14 G1 prefix)**: targeted DFS to
  d1=14, 400M nodes, not found. Exhaustive would need ~970M–2.3B nodes.
- **Premove at shallow depth**: 3 axes × 18 premoves at d1≤11 on i002 kept
  the best at 20. Kept only as a cheap leftover phase.
- **Best-first ordering by d2min**: measured weaker than round-robin; the
  winning split is usually not among the smallest d2min.
- **Single-axis two-phase ceiling**: ~688k at any node budget (kit solve at
  300M nodes/cube). Multi-axis + d1=13 is what lifts it to ~716k.
- **i003→18**: exists (FB axis, d1=13, found at node 87M of 95M) but is
  starved by the budget: the three 20-length cubes' full d1=13 runs cost
  303M, and no d1≤12 metric reliably ranks i003 ahead of the other 19-length
  cubes (i001/i006/i009 have near-identical prom1/bestTot). Known miss,
  worth +5.7k (→ ~722k) if the budget allowed one more full run.

## Honest verdict

716.293 is above v1 (668.504) and above the ~700k single-axis two-phase
ceiling, but BELOW the 750k submit gate and the 800+ stretch target. The gap
is structural: reaching 750k needs ~18.1 moves on average (v2: 18.8), which
requires depth-14 search (~15× the cost of depth-13) or a WASM-speed optimal
search — neither fits in 60s / 1 CPU / 512 MB in pure TypeScript. Do not
submit on this score alone; the coordinator decides.

## Files

- `main.ts` — the whole solver (entry point, run as `node /bot/main.ts`).
- `.makefun/freshness.json` — drand freshness proof (root commit only).

## License

MIT — see `LICENSE`.
