[![make.fun · nonogram-solver-01-run-20261202](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/dikadion55-cmd/nonogram-solver-01-run-20261202-zeon/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/dikadion55-cmd/nonogram-solver-01-run-20261202-zeon/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)

# Pixel Verdict — nonogram solver

A from-scratch nonogram solver in a single `main.ts` (Node 22, builtins only).

## How it works

1. **Exact DP line solving.** Each row/column is solved by forward/backward
   feasibility DP over its blocks: a cell is forced filled/empty only when
   every consistent placement agrees. Solved lines propagate to a fixed
   point, with dirty-line tracking so only affected lines are re-solved.
2. **Full probing at the root.** Every unknown cell is tried both ways with
   incremental propagation (only the changed cell's row/column start dirty).
   A side that contradicts is ruled out and the other side's propagated
   grid is adopted; cells both trial grids agree on are set. Passes repeat
   until nothing moves. This is what cracks the dense random puzzles that
   plain line solving leaves untouched.
3. **Depth-first search** branching on a single cell chosen by MRV (the
   unknown cell whose row and column admit the fewest consistent placements,
   counted by capped DP; `#` tried first, then `.`).

## Budgets

All budgets are counted in work, never wall-clock time, so two runs write
identical bytes: at most 5,000 DFS nodes, 25,000 probe trials and 90,000
line solves per puzzle (600,000 line solves for the whole set). A puzzle
that exhausts its budget still writes a valid-format grid (best partial,
unknowns as `.`) so the run always completes.

## Run

```sh
MAKEFUN_INPUT_DIR=<input> MAKEFUN_OUTPUT_DIR=<output> node main.ts
```

Reads `$MAKEFUN_INPUT_DIR/<id>/puzzle.txt` (`W H`, then row clues, then
column clues) and writes `$MAKEFUN_OUTPUT_DIR/<id>/solution.txt` (one line
per row of `#`/`.`).
