// Pixel Verdict — nonogram solver (zeon entry, written from scratch).
//
// Method: exact DP line solving to a fixed point (forward/backward
// feasibility over each line's blocks), full probing at the root (every
// unknown cell tried both ways; a side that contradicts is ruled out and
// the other side's propagated grid is adopted; cells both sides agree on
// are set), then depth-first search branching on ONE cell at a time.
// The branch cell
// is picked by MRV: the unknown cell whose row and column together admit
// the fewest consistent placements ('#' tried first, then '.').
// Propagation is incremental: a trial dirties only the changed cell's row
// and column, and solving cascades through dirty lines only. All budgets
// are counted in work (line solves / trials / nodes), never in wall-clock
// time, so two runs produce identical bytes.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Work budgets (deterministic: counted, never timed).
const NODE_CAP_PER_PUZZLE = 5000; // DFS nodes allowed for one puzzle
const NODE_CAP_TOTAL = 30000; // DFS nodes allowed across the whole set
const COUNT_CAP = 100000; // cap on DP placement counts (MRV scoring only)
const TRIAL_CAP_PER_PUZZLE = 25000; // probe trials allowed for one puzzle
const WORK_CAP_PER_PUZZLE = 90000; // line solves allowed for one puzzle
const WORK_CAP_TOTAL = 600000; // line solves allowed across the whole set
const PROBE_MAX_PASSES = 8; // probe passes per probe call

const UNKNOWN = -1;
const EMPTY = 0;
const FILLED = 1;

let totalNodes = 0;
let totalTrials = 0;
let work = 0;
let budgetHit = false;
let trialLimit = 0; // per-puzzle trial cap, set in solvePuzzle
let workLimit = 0; // per-puzzle work cap, set in solvePuzzle

// Scratch buffers for the DP line solver (reused, never reallocated per call).
let fBuf = new Uint8Array(8192);
let gBuf = new Uint8Array(8192);
let cBuf = new Int32Array(8192);
function needScratch(n: number): void {
  if (fBuf.length < n) {
    const m = Math.max(n, fBuf.length * 2);
    fBuf = new Uint8Array(m);
    gBuf = new Uint8Array(m);
    cBuf = new Int32Array(m);
  }
}

function parseClue(line: string): number[] {
  const t = line.trim();
  if (t === '' || t === '0') return [];
  return t.split(/\s+/).map(Number);
}

function parsePuzzle(text: string): { W: number; H: number; rows: number[][]; cols: number[][] } {
  const lines = text.split('\n');
  const parts = lines[0].trim().split(/\s+/).map(Number);
  const W = parts[0];
  const H = parts[1];
  const rows: number[][] = [];
  const cols: number[][] = [];
  for (let y = 0; y < H; y++) rows.push(parseClue(lines[1 + y] ?? '0'));
  for (let x = 0; x < W; x++) cols.push(parseClue(lines[1 + H + x] ?? '0'));
  return { W, H, rows, cols };
}

// ---- exact DP line solve ----
// F[p][j]: first j blocks fit in the first p cells. G[p][j]: blocks j.. fit in cells [p, len).
// Stored flat in scratch buffers: index p * (k + 1) + j.
function dpForced(clue: number[], len: number, known: Int8Array): Int8Array | null {
  const k = clue.length;
  const K1 = k + 1;
  needScratch((len + 1) * K1);
  const F = fBuf;
  const G = gBuf;
  F[0] = 1;
  for (let j = 1; j <= k; j++) F[j] = 0; // boundary row: no blocks fit in 0 cells
  for (let p = 1; p <= len; p++) F[p * K1] = F[(p - 1) * K1] && known[p - 1] !== FILLED ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const blen = clue[j - 1];
    for (let p = 1; p <= len; p++) {
      let v = 0;
      if (known[p - 1] !== FILLED && F[(p - 1) * K1 + j]) v = 1;
      if (!v && p >= blen) {
        let ok = true;
        for (let t = p - blen; t < p; t++) if (known[t] === EMPTY) { ok = false; break; }
        if (ok && (p - blen === 0 || known[p - blen - 1] !== FILLED) && F[Math.max(0, p - blen - 1) * K1 + (j - 1)]) v = 1;
      }
      F[p * K1 + j] = v;
    }
  }
  if (!F[len * K1 + k]) return null;
  G[len * K1 + k] = 1;
  for (let j = 0; j < k; j++) G[len * K1 + j] = 0; // boundary row: blocks remain, no cells left
  for (let p = len - 1; p >= 0; p--) G[p * K1 + k] = known[p] !== FILLED && G[(p + 1) * K1 + k] ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const blen = clue[j];
    for (let p = len - 1; p >= 0; p--) {
      let v = 0;
      if (known[p] !== FILLED && G[(p + 1) * K1 + j]) v = 1;
      if (!v && p + blen <= len) {
        let ok = true;
        for (let t = p; t < p + blen; t++) if (known[t] === EMPTY) { ok = false; break; }
        if (ok && (p + blen === len || known[p + blen] !== FILLED)) {
          if (p + blen === len) v = j + 1 === k ? 1 : 0;
          else v = G[(p + blen + 1) * K1 + (j + 1)];
        }
      }
      G[p * K1 + j] = v;
    }
  }
  const forced = new Int8Array(len).fill(UNKNOWN);
  for (let i = 0; i < len; i++) {
    if (known[i] !== UNKNOWN) { forced[i] = known[i]; continue; }
    // can cell i be filled? some block j covering i with a valid split around it.
    let canFill = false;
    for (let j = 0; j < k && !canFill; j++) {
      const blen = clue[j];
      for (let s = i - blen + 1; s <= i; s++) {
        if (s < 0 || s + blen > len) continue;
        let ok = true;
        for (let t = s; t < s + blen; t++) if (known[t] === EMPTY) { ok = false; break; }
        if (!ok) continue;
        if (s > 0 && known[s - 1] === FILLED) continue;
        if (s + blen < len && known[s + blen] === FILLED) continue;
        const beforeOk = s === 0 ? j === 0 : !!F[(s - 1) * K1 + j];
        if (!beforeOk) continue;
        const afterOk = s + blen === len ? j + 1 === k : !!G[(s + blen + 1) * K1 + (j + 1)];
        if (afterOk) { canFill = true; break; }
      }
    }
    // can cell i be empty? some split j with first j blocks before i, rest after i.
    let canEmpty = false;
    for (let j = 0; j <= k; j++) {
      if (F[i * K1 + j] && G[(i + 1) * K1 + j]) { canEmpty = true; break; }
    }
    if (!canFill && !canEmpty) return null;
    if (!canFill) forced[i] = EMPTY;
    else if (!canEmpty) forced[i] = FILLED;
  }
  return forced;
}

// Solve one line: returns forced cells, or null on contradiction.
function solveLine(clue: number[], len: number, known: Int8Array): Int8Array | null {
  return dpForced(clue, len, known);
}

// Count consistent placements of a line (DP, capped) — used for MRV scoring.
function countPlacements(clue: number[], len: number, known: Int8Array): number {
  const k = clue.length;
  const K1 = k + 1;
  needScratch((len + 1) * K1);
  const C = cBuf;
  C[0] = 1;
  for (let j = 1; j <= k; j++) C[j] = 0; // boundary row: no blocks fit in 0 cells
  for (let p = 1; p <= len; p++) C[p * K1] = known[p - 1] === FILLED ? 0 : C[(p - 1) * K1];
  for (let j = 1; j <= k; j++) {
    const blen = clue[j - 1];
    for (let p = 1; p <= len; p++) {
      let v = 0;
      if (known[p - 1] !== FILLED) v += C[(p - 1) * K1 + j];
      if (p >= blen) {
        let ok = true;
        for (let t = p - blen; t < p; t++) if (known[t] === EMPTY) { ok = false; break; }
        if (ok && (p - blen === 0 || known[p - blen - 1] !== FILLED)) v += C[Math.max(0, p - blen - 1) * K1 + (j - 1)];
      }
      C[p * K1 + j] = v > COUNT_CAP ? COUNT_CAP : v;
    }
  }
  return C[len * K1 + k];
}

// ---- propagation (incremental via dirty lines) ----

type PropResult = 'solved' | 'stuck' | 'contradiction';

function lineClueMatch(cells: Int8Array, len: number, clue: number[]): boolean {
  const runs: number[] = [];
  let n = 0;
  for (let i = 0; i < len; i++) {
    if (cells[i] === FILLED) n++;
    else if (n > 0) { runs.push(n); n = 0; }
  }
  if (n > 0) runs.push(n);
  if (runs.length !== clue.length) return false;
  for (let i = 0; i < runs.length; i++) if (runs[i] !== clue[i]) return false;
  return true;
}

function verifyGrid(grid: Int8Array, W: number, H: number, rowClues: number[][], colClues: number[][]): boolean {
  const buf = new Int8Array(Math.max(W, H));
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) buf[x] = grid[y * W + x];
    if (!lineClueMatch(buf, W, rowClues[y])) return false;
  }
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) buf[y] = grid[y * W + x];
    if (!lineClueMatch(buf, H, colClues[x])) return false;
  }
  return true;
}

// Propagate line solving to a fixed point. Only lines in the given dirty
// sets are solved at first (all lines when omitted); solving cascades by
// dirtying the perpendicular lines of every cell it sets.
function propagate(grid: Int8Array, W: number, H: number, rowClues: number[][], colClues: number[][], rowDirtyIn?: Uint8Array, colDirtyIn?: Uint8Array): PropResult {
  const rowDirty = rowDirtyIn ? rowDirtyIn.slice() : new Uint8Array(H).fill(1);
  const colDirty = colDirtyIn ? colDirtyIn.slice() : new Uint8Array(W).fill(1);
  const lineKnown = new Int8Array(Math.max(W, H));
  let unknown = 0;
  for (let i = 0; i < W * H; i++) if (grid[i] === UNKNOWN) unknown++;
  for (;;) {
    let changed = false;
    for (let y = 0; y < H; y++) {
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      let unk = 0;
      for (let x = 0; x < W; x++) { lineKnown[x] = grid[y * W + x]; if (lineKnown[x] === UNKNOWN) unk++; }
      if (unk === 0) continue;
      if (work >= workLimit || work >= WORK_CAP_TOTAL) { budgetHit = true; return 'stuck'; }
      work++;
      const forced = solveLine(rowClues[y], W, lineKnown.subarray(0, W));
      if (forced === null) return 'contradiction';
      for (let x = 0; x < W; x++) {
        if (forced[x] !== UNKNOWN && grid[y * W + x] === UNKNOWN) {
          grid[y * W + x] = forced[x];
          colDirty[x] = 1;
          unknown--;
          changed = true;
        }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      let unk = 0;
      for (let y = 0; y < H; y++) { lineKnown[y] = grid[y * W + x]; if (lineKnown[y] === UNKNOWN) unk++; }
      if (unk === 0) continue;
      if (work >= workLimit || work >= WORK_CAP_TOTAL) { budgetHit = true; return 'stuck'; }
      work++;
      const forced = solveLine(colClues[x], H, lineKnown.subarray(0, H));
      if (forced === null) return 'contradiction';
      for (let y = 0; y < H; y++) {
        if (forced[y] !== UNKNOWN && grid[y * W + x] === UNKNOWN) {
          grid[y * W + x] = forced[y];
          rowDirty[y] = 1;
          unknown--;
          changed = true;
        }
      }
    }
    if (unknown === 0) return verifyGrid(grid, W, H, rowClues, colClues) ? 'solved' : 'contradiction';
    if (!changed) return 'stuck';
  }
}

// ---- probing ----

// One cell set, on a copy, propagated incrementally from that cell's row/col.
function trial(grid: Int8Array, W: number, H: number, rowClues: number[][], colClues: number[][], cell: number, value: number): { grid: Int8Array; status: PropResult } {
  const g = grid.slice();
  g[cell] = value;
  const y = Math.floor(cell / W);
  const x = cell % W;
  const rd = new Uint8Array(H);
  const cd = new Uint8Array(W);
  rd[y] = 1;
  cd[x] = 1;
  const status = propagate(g, W, H, rowClues, colClues, rd, cd);
  return { grid: g, status };
}

// Full probing on a grid already propagated to a fixed point: every unknown
// cell tried both ways; a contradicting side is ruled out (the other side's
// grid is adopted wholesale); cells both sides agree on are set. Repeats
// until a full pass moves nothing. Mutates the grid in place.
function probe(g: Int8Array, W: number, H: number, rowClues: number[][], colClues: number[][]): PropResult {
  for (let pass = 0; pass < PROBE_MAX_PASSES; pass++) {
    let moved = false;
    for (let cell = 0; cell < W * H; cell++) {
      if (budgetHit) return 'stuck';
      if (g[cell] !== UNKNOWN) continue;
      if (totalTrials >= trialLimit) return 'stuck';
      totalTrials++;
      const a = trial(g, W, H, rowClues, colClues, cell, FILLED);
      if (a.status === 'solved') { g.set(a.grid); return 'solved'; }
      if (totalTrials >= trialLimit) return 'stuck';
      totalTrials++;
      const b = trial(g, W, H, rowClues, colClues, cell, EMPTY);
      if (b.status === 'solved' && a.status === 'contradiction') { g.set(b.grid); return 'solved'; }
      if (a.status === 'contradiction' && b.status === 'contradiction') return 'contradiction';
      let changed = false;
      if (a.status === 'contradiction') {
        g.set(b.grid);
        changed = true;
      } else if (b.status === 'contradiction') {
        g.set(a.grid);
        changed = true;
      } else {
        // Consensus: cells both trials agree on, starting from the cells
        // the trials actually set; then propagate from those cells' lines.
        const rd = new Uint8Array(H);
        const cd = new Uint8Array(W);
        for (let i = 0; i < W * H; i++) {
          if (g[i] === UNKNOWN && a.grid[i] !== UNKNOWN && a.grid[i] === b.grid[i]) {
            g[i] = a.grid[i];
            rd[Math.floor(i / W)] = 1;
            cd[i % W] = 1;
            changed = true;
          }
        }
        if (changed) {
          const r = propagate(g, W, H, rowClues, colClues, rd, cd);
          if (r !== 'stuck') return r;
        }
      }
      if (changed) moved = true;
    }
    if (!moved) break;
  }
  return 'stuck';
}

// ---- DFS: branch on one MRV cell ----

function dfs(grid: Int8Array, W: number, H: number, rowClues: number[][], colClues: number[][], nodeLimit: number, depth: number): Int8Array | null {
  totalNodes++;
  if (totalNodes > NODE_CAP_TOTAL || totalNodes >= nodeLimit || depth > 1500 || budgetHit) return null;
  const g = grid.slice();
  const res = propagate(g, W, H, rowClues, colClues);
  if (res === 'contradiction' || budgetHit) return null;
  if (res === 'solved') return g;
  // Probe at the root only: probing is what collapses the dense random
  // puzzles, but re-probing at every node would burn the whole work budget.
  if (depth === 0) {
    const pr = probe(g, W, H, rowClues, colClues);
    if (pr === 'contradiction' || budgetHit) return null;
    if (pr === 'solved') return g;
  }
  // MRV: unknown cell whose row+column placement counts multiply smallest;
  // ties go to the cell whose row+column hold the fewest unknowns, then row-major.
  const rowKnown = new Int8Array(W);
  const colKnown = new Int8Array(H);
  const rowCount = new Array<number>(H);
  const colCount = new Array<number>(W);
  const rowUnk = new Array<number>(H).fill(0);
  const colUnk = new Array<number>(W).fill(0);
  for (let y = 0; y < H; y++) {
    let u = 0;
    for (let x = 0; x < W; x++) { rowKnown[x] = g[y * W + x]; if (g[y * W + x] === UNKNOWN) u++; }
    rowUnk[y] = u;
    rowCount[y] = countPlacements(rowClues[y], W, rowKnown);
  }
  for (let x = 0; x < W; x++) {
    let u = 0;
    for (let y = 0; y < H; y++) { colKnown[y] = g[y * W + x]; if (g[y * W + x] === UNKNOWN) u++; }
    colUnk[x] = u;
    colCount[x] = countPlacements(colClues[x], H, colKnown);
  }
  let bestScore = Infinity;
  let bestUnk = Infinity;
  let bestCell = -1;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (g[y * W + x] !== UNKNOWN) continue;
      const score = rowCount[y] * colCount[x];
      const unk = rowUnk[y] + colUnk[x];
      if (score < bestScore || (score === bestScore && unk < bestUnk)) {
        bestScore = score;
        bestUnk = unk;
        bestCell = y * W + x;
      }
    }
  }
  if (bestCell < 0) return g; // no unknowns left (defensive)
  for (const v of [FILLED, EMPTY]) {
    const next = g.slice();
    next[bestCell] = v;
    const solved = dfs(next, W, H, rowClues, colClues, nodeLimit, depth + 1);
    if (solved !== null) return solved;
    if (totalNodes > NODE_CAP_TOTAL || totalNodes >= nodeLimit || budgetHit) return null;
  }
  return null;
}

function solvePuzzle(p: { W: number; H: number; rows: number[][]; cols: number[][] }): Int8Array {
  const { W, H, rows, cols } = p;
  const start = new Int8Array(W * H).fill(UNKNOWN);
  const nodeLimit = Math.min(totalNodes + NODE_CAP_PER_PUZZLE, NODE_CAP_TOTAL + 1);
  budgetHit = false;
  trialLimit = totalTrials + TRIAL_CAP_PER_PUZZLE;
  workLimit = work + WORK_CAP_PER_PUZZLE;
  const solved = dfs(start, W, H, rows, cols, nodeLimit, 0);
  if (solved !== null) return solved;
  // Budget exhausted or search failed: fall back to line propagation alone
  // and emit the best partial grid (unknowns as empty) in valid format.
  budgetHit = false;
  workLimit = work + 5000;
  const g = start.slice();
  propagate(g, W, H, rows, cols);
  return g;
}

function main(): void {
  const ids = readdirSync(INPUT).sort();
  for (const id of ids) {
    const puzzle = parsePuzzle(readFileSync(join(INPUT, id, 'puzzle.txt'), 'utf8'));
    const grid = solvePuzzle(puzzle);
    const lines: string[] = [];
    for (let y = 0; y < puzzle.H; y++) {
      let row = '';
      for (let x = 0; x < puzzle.W; x++) row += grid[y * puzzle.W + x] === FILLED ? '#' : '.';
      lines.push(row);
    }
    mkdirSync(join(OUTPUT, id), { recursive: true });
    writeFileSync(join(OUTPUT, id, 'solution.txt'), lines.join('\n') + '\n');
  }
}

main();
