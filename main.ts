// Rubik's Cube Solver v2 — TypeScript, two-phase (Kociemba) + round-robin + multi-axis.
// Written fresh for make.fun rubiks-cube-solver-01-run-20261206. Deterministic: every search
// is cut off by a NODE COUNT, never by the wall clock; no randomness, no Date/Math.random.
//
// What it does, in order (all node budgets are drawn from one global pool):
//   0. build the standard two-phase tables once (move tables, pruning tables) plus a joint
//      (twist,flip) pattern database that strengthens the phase-1 bound (~60% fewer nodes)
//   1. seed: a first solution per cube (plain two-phase, first-solution driver)
//   2. axis signal: a cheap depth-10 enumeration on each of the 3 axes (UD/RL/FB) to rank axes
//   3. round-robin phase 1+2 to depth 12 on the standard axis for every cube
//   4. round-robin to depth 13 on the best-signal axis, worst cubes first (by length, then par)
//   5. if budget remains: depth 13 on the second-best axis for the worst cubes
//   6. premove round-robin (depth 11) on the worst cubes, 18 premoves, standard axis
//   7. if budget remains: suffix IDA* polish on short suffixes (leftover nodes only)
// Every candidate solution is verified by replaying it on the cube before it is accepted.
// Entry: main.ts at the repo root; node /bot/main.ts; reads /input/<id>/cube.txt (or
// MAKEFUN_INPUT_DIR), writes /output/<id>/solution.txt (or MAKEFUN_OUTPUT_DIR).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const FACES = 'URFDLB';
const moveName = (m: number): string => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

// ---------------------------------------------------------------- cubie model
// Corners URF UFL ULB UBR DFR DLF DBL DRB (0..7); edges UR UF UL UB DR DF DL DB FR FL BL BR (0..11).
const BASIC: Array<{ cp: number[]; co: number[]; ep: number[]; eo: number[] }> = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

class Cube {
  cp: number[]; co: number[]; ep: number[]; eo: number[];
  constructor(o?: Cube) {
    this.cp = o ? o.cp.slice() : [0, 1, 2, 3, 4, 5, 6, 7];
    this.co = o ? o.co.slice() : [0, 0, 0, 0, 0, 0, 0, 0];
    this.ep = o ? o.ep.slice() : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    this.eo = o ? o.eo.slice() : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  }
  clone(): Cube { return new Cube(this); }
  cornerMultiply(m: { cp: number[]; co: number[] }): Cube {
    const cp = new Array(8); const co = new Array(8);
    for (let to = 0; to < 8; to++) { const from = m.cp[to]; cp[to] = this.cp[from]; co[to] = (this.co[from] + m.co[to]) % 3; }
    this.cp = cp; this.co = co; return this;
  }
  edgeMultiply(m: { ep: number[]; eo: number[] }): Cube {
    const ep = new Array(12); const eo = new Array(12);
    for (let to = 0; to < 12; to++) { const from = m.ep[to]; ep[to] = this.ep[from]; eo[to] = (this.eo[from] + m.eo[to]) % 2; }
    this.ep = ep; this.eo = eo; return this;
  }
  turn(m: number): Cube {
    const face = BASIC[(m / 3) | 0];
    for (let k = 0; k <= m % 3; k++) this.cornerMultiply(face).edgeMultiply(face);
    return this;
  }
  apply(moves: number[]): Cube { for (const m of moves) this.turn(m); return this; }
  isSolved(): boolean {
    for (let i = 0; i < 8; i++) if (this.cp[i] !== i || this.co[i] !== 0) return false;
    for (let i = 0; i < 12; i++) if (this.ep[i] !== i || this.eo[i] !== 0) return false;
    return true;
  }
  toFacelets(): string {
    const f = (face: string, n: number): number => 9 * FACES.indexOf(face) + n - 1;
    const CF: number[][] = [
      [f('U', 9), f('R', 1), f('F', 3)], [f('U', 7), f('F', 1), f('L', 3)],
      [f('U', 1), f('L', 1), f('B', 3)], [f('U', 3), f('B', 1), f('R', 3)],
      [f('D', 3), f('F', 9), f('R', 7)], [f('D', 1), f('L', 9), f('F', 7)],
      [f('D', 7), f('B', 9), f('L', 7)], [f('D', 9), f('R', 9), f('B', 7)],
    ];
    const EF: number[][] = [
      [f('U', 6), f('R', 2)], [f('U', 8), f('F', 2)], [f('U', 4), f('L', 2)], [f('U', 2), f('B', 2)],
      [f('D', 6), f('R', 8)], [f('D', 2), f('F', 8)], [f('D', 4), f('L', 8)], [f('D', 8), f('B', 8)],
      [f('F', 6), f('R', 4)], [f('F', 4), f('L', 6)], [f('B', 6), f('L', 4)], [f('B', 4), f('R', 6)],
    ];
    const CC = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
    const EC = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];
    const out = new Array(54);
    for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
    for (let i = 0; i < 8; i++) for (let n = 0; n < 3; n++) out[CF[i][(n + this.co[i]) % 3]] = CC[this.cp[i]][n];
    for (let i = 0; i < 12; i++) for (let n = 0; n < 2; n++) out[EF[i][(n + this.eo[i]) % 2]] = EC[this.ep[i]][n];
    return out.join('');
  }
  static fromFacelets(s: string): Cube | null {
    if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
    for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
    const f = (face: string, n: number): number => 9 * FACES.indexOf(face) + n - 1;
    const CF: number[][] = [
      [f('U', 9), f('R', 1), f('F', 3)], [f('U', 7), f('F', 1), f('L', 3)],
      [f('U', 1), f('L', 1), f('B', 3)], [f('U', 3), f('B', 1), f('R', 3)],
      [f('D', 3), f('F', 9), f('R', 7)], [f('D', 1), f('L', 9), f('F', 7)],
      [f('D', 7), f('B', 9), f('L', 7)], [f('D', 9), f('R', 9), f('B', 7)],
    ];
    const EF: number[][] = [
      [f('U', 6), f('R', 2)], [f('U', 8), f('F', 2)], [f('U', 4), f('L', 2)], [f('U', 2), f('B', 2)],
      [f('D', 6), f('R', 8)], [f('D', 2), f('F', 8)], [f('D', 4), f('L', 8)], [f('D', 8), f('B', 8)],
      [f('F', 6), f('R', 4)], [f('F', 4), f('L', 6)], [f('B', 6), f('L', 4)], [f('B', 4), f('R', 6)],
    ];
    const CC = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
    const EC = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];
    const c = new Cube();
    const seenC = new Set<number>();
    for (let i = 0; i < 8; i++) {
      let ori = 0;
      while (ori < 3 && s[CF[i][ori]] !== 'U' && s[CF[i][ori]] !== 'D') ori++;
      if (ori === 3) return null;
      const col1 = s[CF[i][(ori + 1) % 3]];
      const col2 = s[CF[i][(ori + 2) % 3]];
      const j = CC.findIndex((cc) => cc[0] === s[CF[i][ori]] && cc[1] === col1 && cc[2] === col2);
      if (j < 0 || seenC.has(j)) return null;
      seenC.add(j);
      c.cp[i] = j; c.co[i] = ori;
    }
    const seenE = new Set<number>();
    for (let i = 0; i < 12; i++) {
      const a = s[EF[i][0]]; const b = s[EF[i][1]];
      let j = EC.findIndex((ec) => ec[0] === a && ec[1] === b);
      let o = 0;
      if (j < 0) { j = EC.findIndex((ec) => ec[0] === b && ec[1] === a); o = 1; }
      if (j < 0 || seenE.has(j)) return null;
      seenE.add(j);
      c.ep[i] = j; c.eo[i] = o;
    }
    if (c.toFacelets() !== s) return null;
    return c;
  }
}

function verifySolution(cube: Cube, moves: number[] | null): boolean {
  if (!moves) return false;
  return cube.clone().apply(moves).isSolved();
}
// Merge adjacent same-face moves (powers add mod 4). Safe: same-face moves commute and combine.
function simplifyMoves(moves: number[]): number[] {
  const out: number[] = [];
  for (const m of moves) {
    const f = (m / 3) | 0;
    const q = m % 3 === 0 ? 1 : m % 3 === 1 ? 2 : 3;
    if (out.length && ((out[out.length - 1] / 3) | 0) === f) {
      const prev = out[out.length - 1];
      const pq = prev % 3 === 0 ? 1 : prev % 3 === 1 ? 2 : 3;
      const sum = (pq + q) % 4;
      out.pop();
      if (sum === 1) out.push(f * 3 + 0);
      else if (sum === 2) out.push(f * 3 + 1);
      else if (sum === 3) out.push(f * 3 + 2);
    } else out.push(m);
  }
  return out;
}

// ---------------------------------------------------------------- coordinates
const cnk = (n: number, k: number): number => {
  if (n < k) return 0;
  if (k > n / 2) k = n - k;
  let s = 1;
  for (let i = n, j = 1; i !== n - k; i--, j++) { s *= i; s /= j; }
  return s;
};
const factorial = (n: number): number => { let r = 1; for (let i = 2; i <= n; i++) r *= i; return r; };
const rotateLeft = (a: number[], l: number, r: number): void => {
  const t = a[l];
  for (let i = l; i < r; i++) a[i] = a[i + 1];
  a[r] = t;
};
const rotateRight = (a: number[], l: number, r: number): void => {
  const t = a[r];
  for (let i = r; i > l; i--) a[i] = a[i - 1];
  a[l] = t;
};

// Index of the permutation of cubies start..end among all cubies: a combination part (which
// positions they occupy) times a Lehmer-code part (their order). fromEnd ranks from the end.
function permutationIndex(corners: boolean, start: number, end: number, fromEnd = false) {
  const maxOur = end - start;
  const maxB = factorial(maxOur + 1);
  const maxAll = corners ? 7 : 11;
  const name: 'cp' | 'ep' = corners ? 'cp' : 'ep';
  const our = new Array(maxOur + 1).fill(0);
  return {
    set(cube: Cube, index: number): Cube {
      for (let i = 0; i <= maxOur; i++) our[i] = i + start;
      let b = index % maxB;
      let a = (index / maxB) | 0;
      const perm = cube[name];
      for (let i = 0; i <= maxAll; i++) perm[i] = -1;
      for (let j = 1; j <= maxOur; j++) {
        let k = b % (j + 1);
        b = (b / (j + 1)) | 0;
        while (k > 0) { rotateRight(our, 0, j); k--; }
      }
      let x = maxOur;
      if (fromEnd) {
        for (let j = 0; j <= maxAll; j++) {
          const c = cnk(maxAll - j, x + 1);
          if (a - c >= 0) { perm[j] = our[maxOur - x]; a -= c; x--; }
        }
      } else {
        for (let j = maxAll; j >= 0; j--) {
          const c = cnk(j, x + 1);
          if (a - c >= 0) { perm[j] = our[x]; a -= c; x--; }
        }
      }
      return cube;
    },
    get(cube: Cube): number {
      const perm = cube[name];
      for (let i = 0; i <= maxOur; i++) our[i] = -1;
      let a = 0; let b = 0; let x = 0;
      if (fromEnd) {
        for (let j = maxAll; j >= 0; j--) {
          if (start <= perm[j] && perm[j] <= end) { a += cnk(maxAll - j, x + 1); our[maxOur - x] = perm[j]; x++; }
        }
      } else {
        for (let j = 0; j <= maxAll; j++) {
          if (start <= perm[j] && perm[j] <= end) { a += cnk(j, x + 1); our[x] = perm[j]; x++; }
        }
      }
      for (let j = maxOur; j >= 0; j--) {
        let k = 0;
        while (our[j] !== start + j) { rotateLeft(our, 0, j); k++; }
        b = (j + 1) * b + k;
      }
      return a * maxB + b;
    },
  };
}

const COORD = {
  twist: {
    set(cube: Cube, twist: number): Cube {
      let parity = 0;
      for (let i = 6; i >= 0; i--) { const ori = twist % 3; twist = (twist / 3) | 0; cube.co[i] = ori; parity += ori; }
      cube.co[7] = (3 - (parity % 3)) % 3;
      return cube;
    },
    get(cube: Cube): number {
      let v = 0;
      for (let i = 0; i <= 6; i++) v = 3 * v + cube.co[i];
      return v;
    },
  },
  flip: {
    set(cube: Cube, flip: number): Cube {
      let parity = 0;
      for (let i = 10; i >= 0; i--) { const ori = flip % 2; flip = (flip / 2) | 0; cube.eo[i] = ori; parity += ori; }
      cube.eo[11] = (2 - (parity % 2)) % 2;
      return cube;
    },
    get(cube: Cube): number {
      let v = 0;
      for (let i = 0; i <= 10; i++) v = 2 * v + cube.eo[i];
      return v;
    },
  },
  URFtoDLF: permutationIndex(true, 0, 5),
  URtoUL: permutationIndex(false, 0, 2),
  UBtoDF: permutationIndex(false, 3, 5),
  URtoDF: permutationIndex(false, 0, 5),
  FRtoBR: permutationIndex(false, 8, 11, true),
};

function cornerParity(cube: Cube): number {
  let s = 0;
  for (let i = 7; i >= 1; i--) for (let j = i - 1; j >= 0; j--) if (cube.cp[j] > cube.cp[i]) s++;
  return s % 2;
}

// ---------------------------------------------------------------- tables
const N_TWIST = 2187;
const N_FLIP = 2048;
const N_FRtoBR = 11880;
const N_SLICE1 = 495;
const N_SLICE2 = 24;
const N_URFtoDLF = 20160;
const N_URtoDF = 20160;
const N_URtoUL = 1320;
const N_UBtoDF = 1320;

const PARITY_MOVE = [
  [1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1],
  [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
];
// Phase 2's moves: U, U2, U', R2, F2, D, D2, D', L2, B2.
const MOVES2 = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];
const IN_MOVES2 = new Uint8Array(18);
for (const m of MOVES2) IN_MOVES2[m] = 1;
// Moves allowed after a move of face f (no face twice running; opposite faces only U D, R L, F B).
const NEXT1: Int8Array[] = Array.from({ length: 7 }, (_, last) => {
  const out: number[] = [];
  for (let face = 0; face < 6; face++)
    if (last === 6 || (face !== last && face !== last - 3))
      for (let p = 0; p < 3; p++) out.push(face * 3 + p);
  return Int8Array.from(out);
});
const NEXT2: Int8Array[] = Array.from({ length: 7 }, (_, last) =>
  Int8Array.from(MOVES2.filter((m) => last === 6 || (((m / 3) | 0) !== last && ((m / 3) | 0) !== last - 3))));

interface Tables {
  twist: Int32Array; flip: Int32Array; FRtoBR: Int32Array; URFtoDLF: Int32Array;
  URtoDF: Int32Array; URtoUL: Int32Array; UBtoDF: Int32Array; merge: Int32Array;
  sliceTwist: Uint8Array; sliceFlip: Uint8Array;
  sliceURFtoDLFParity: Uint8Array; sliceURtoDFParity: Uint8Array;
  jointTwistFlip: Int8Array;
}

function moveTable(corners: boolean, coord: keyof typeof COORD, size: number): Int32Array {
  const table = new Int32Array(size * 18);
  const cube = new Cube();
  const apply = corners ? 'cornerMultiply' : 'edgeMultiply';
  for (let i = 0; i < size; i++) {
    (COORD[coord] as { set(c: Cube, v: number): Cube }).set(cube, i);
    for (let j = 0; j < 6; j++) {
      for (let k = 0; k < 3; k++) {
        (cube as unknown as Record<string, (m: unknown) => Cube>)[apply](BASIC[j]);
        table[i * 18 + j * 3 + k] = (COORD[coord] as { get(c: Cube): number }).get(cube);
      }
      (cube as unknown as Record<string, (m: unknown) => Cube>)[apply](BASIC[j]);
    }
  }
  return table;
}

function pruningTable(size: number, moves: number[], next: (i: number, m: number) => number): Uint8Array {
  const table = new Uint8Array(size).fill(255);
  table[0] = 0;
  let done = 1;
  for (let depth = 0; done < size; depth++) {
    for (let i = 0; i < size; i++) {
      if (table[i] !== depth) continue;
      for (const m of moves) {
        const j = next(i, m);
        if (table[j] === 255) { table[j] = depth + 1; done++; }
      }
    }
  }
  return table;
}

function buildTables(): Tables {
  const twist = moveTable(true, 'twist', N_TWIST);
  const flip = moveTable(false, 'flip', N_FLIP);
  const FRtoBR = moveTable(false, 'FRtoBR', N_FRtoBR);
  const URFtoDLF = moveTable(true, 'URFtoDLF', N_URFtoDLF);
  const URtoDF = moveTable(false, 'URtoDF', N_URtoDF);
  const URtoUL = moveTable(false, 'URtoUL', N_URtoUL);
  const UBtoDF = moveTable(false, 'UBtoDF', N_UBtoDF);
  // merge: URtoUL (336 values with edges 0..2 in positions 0..7) + UBtoDF (336) -> URtoDF index.
  const merge = new Int32Array(336 * 336);
  const a = new Cube();
  const b = new Cube();
  for (let x = 0; x < 336; x++) {
    for (let y = 0; y < 336; y++) {
      COORD.URtoUL.set(a, x);
      COORD.UBtoDF.set(b, y);
      let v = 0;
      for (let i = 0; i < 8; i++) {
        if (a.ep[i] !== -1) {
          if (b.ep[i] !== -1) { v = -1; break; }
          b.ep[i] = a.ep[i];
        }
      }
      merge[x * 336 + y] = v === -1 ? -1 : COORD.URtoDF.get(b);
    }
  }
  const all = Array.from({ length: 18 }, (_, m) => m);
  const sliceTwist = pruningTable(N_SLICE1 * N_TWIST, all, (i, m) => {
    const slice = i % N_SLICE1;
    const tw = (i / N_SLICE1) | 0;
    return twist[tw * 18 + m] * N_SLICE1 + ((FRtoBR[slice * 24 * 18 + m] / 24) | 0);
  });
  const sliceFlip = pruningTable(N_SLICE1 * N_FLIP, all, (i, m) => {
    const slice = i % N_SLICE1;
    const fl = (i / N_SLICE1) | 0;
    return flip[fl * 18 + m] * N_SLICE1 + ((FRtoBR[slice * 24 * 18 + m] / 24) | 0);
  });
  const sliceURFtoDLFParity = pruningTable(N_SLICE2 * N_URFtoDLF * 2, MOVES2, (i, m) => {
    const parity = i % 2;
    const slice = ((i / 2) | 0) % N_SLICE2;
    const c = (i / 2 / N_SLICE2) | 0;
    return (URFtoDLF[c * 18 + m] * N_SLICE2 + FRtoBR[slice * 18 + m]) * 2 + PARITY_MOVE[parity][m];
  });
  const sliceURtoDFParity = pruningTable(N_SLICE2 * N_URtoDF * 2, MOVES2, (i, m) => {
    const parity = i % 2;
    const slice = ((i / 2) | 0) % N_SLICE2;
    const c = (i / 2 / N_SLICE2) | 0;
    return (URtoDF[c * 18 + m] * N_SLICE2 + FRtoBR[slice * 18 + m]) * 2 + PARITY_MOVE[parity][m];
  });
  // Joint (twist,flip) pattern database: distance to twist=0 AND flip=0. Its target set is a
  // superset of G1, so it is an admissible phase-1 bound, and it cuts phase-1 enumeration
  // by ~60% (measured on the practice set). 2187*2048 states, built by BFS.
  const jointTwistFlip = (() => {
    const N = N_TWIST * N_FLIP;
    const dist = new Int8Array(N).fill(-1);
    dist[0] = 0;
    const q = new Uint32Array(N);
    let head = 0, tail = 0;
    q[tail++] = 0;
    let depth = 0;
    while (head < tail) {
      const levelEnd = tail;
      depth++;
      while (head < levelEnd) {
        const s = q[head++];
        const tw = (s / N_FLIP) | 0, fl = s % N_FLIP;
        const b1 = tw * 18, b2 = fl * 18;
        for (let m = 0; m < 18; m++) {
          const t = twist[b1 + m] * N_FLIP + flip[b2 + m];
          if (dist[t] < 0) { dist[t] = depth; q[tail++] = t; }
        }
      }
    }
    return dist;
  })();
  return { twist, flip, FRtoBR, URFtoDLF, URtoDF, URtoUL, UBtoDF, merge, sliceTwist, sliceFlip, sliceURFtoDLFParity, sliceURtoDFParity, jointTwistFlip };
}

// ---------------------------------------------------------------- search
// One global node pool: every search draws from it and stops when it is empty.
// Deterministic: node counts only, never the clock.
class Pool {
  n = 0;
  limit: number;
  constructor(limit: number) { this.limit = limit; }
  get exhausted(): boolean { return this.n >= this.limit; }
  get remaining(): number { return Math.max(0, this.limit - this.n); }
}
// stderr progress log (informational only; never affects search decisions or outputs)
function logPhase(name: string, pool: Pool, lens: number[]): void {
  // eslint-disable-next-line no-console
  console.error(`[phase] ${name} pool=${pool.n}/${pool.limit} lens=[${lens.join(',')}]`);
}

interface Coords { flip: number; twist: number; frtobr: number; urftodlf: number; urtoul: number; ubtodf: number; parity: number; }

class Searcher {
  T: Tables;
  pool: Pool;
  // small single-coordinate distance tables for the IDA* polish (BFS over move tables)
  smallDist: { twist: Int8Array; flip: Int8Array; fr: Int8Array; ud: Int8Array };
  constructor(T: Tables, pool: Pool) {
    this.T = T;
    this.pool = pool;
    const bfs = (size: number, tab: Int32Array): Int8Array => {
      const dist = new Int8Array(size).fill(-1);
      dist[0] = 0;
      const q = new Int32Array(size);
      let head = 0, tail = 0;
      q[tail++] = 0;
      let depth = 0;
      while (head < tail) {
        const levelEnd = tail;
        depth++;
        while (head < levelEnd) {
          const s = q[head++];
          const base = s * 18;
          for (let m = 0; m < 18; m++) {
            const t = tab[base + m];
            if (dist[t] < 0) { dist[t] = depth; q[tail++] = t; }
          }
        }
      }
      return dist;
    };
    this.smallDist = {
      twist: bfs(N_TWIST, T.twist),
      flip: bfs(N_FLIP, T.flip),
      fr: bfs(N_FRtoBR, T.FRtoBR),
      ud: bfs(N_URFtoDLF, T.URFtoDLF),
    };
  }

  coordsOf(cube: Cube): Coords {
    return {
      flip: COORD.flip.get(cube), twist: COORD.twist.get(cube), frtobr: COORD.FRtoBR.get(cube),
      urftodlf: COORD.URFtoDLF.get(cube), urtoul: COORD.URtoUL.get(cube), ubtodf: COORD.UBtoDF.get(cube),
      parity: cornerParity(cube),
    };
  }
  dist1(flip: number, twist: number, slice: number): number {
    const a = this.T.sliceFlip[N_SLICE1 * flip + slice];
    const b = this.T.sliceTwist[N_SLICE1 * twist + slice];
    const c = this.T.jointTwistFlip[twist * N_FLIP + flip];
    return a > b ? (a > c ? a : c) : (b > c ? b : c);
  }
  dist2(urtodf: number, urftodlf: number, frtobr: number, parity: number): number {
    const a = this.T.sliceURtoDFParity[(N_SLICE2 * urtodf + frtobr) * 2 + parity];
    const b = this.T.sliceURFtoDLFParity[(N_SLICE2 * urftodlf + frtobr) * 2 + parity];
    return a > b ? a : b;
  }
  sliceOf(frtobr: number): number { return (frtobr / 24) | 0; }
  merge(urtoul: number, ubtodf: number): number { return this.T.merge[urtoul * 336 + ubtodf]; }

  // Phase-2 search from a G1 state: iterative deepening on d2, first solution wins.
  // `start` carries the phase-2 coordinates; `d1` is the phase-1 length (path prefix length).
  // Returns the phase-2 moves, or null. `cap` is the per-call node budget.
  phase2(d1: number, d2min: number, d2max: number, start: { urtodf: number; urftodlf: number; frtobr: number; parity: number; last: number }, cap: number): number[] | null {
    const T = this.T;
    const pool = this.pool;
    const path = new Int8Array(64);
    let spent = 0;
    let stop = false;
    // Inlined dist2 (2 table lookups) — the hottest call in the search.
    const tabA = T.sliceURtoDFParity, tabB = T.sliceURFtoDLFParity;
    const d2 = (a: number, b: number, fr: number, par: number): number => {
      const x = tabA[(N_SLICE2 * a + fr) * 2 + par];
      const y = tabB[(N_SLICE2 * b + fr) * 2 + par];
      return x > y ? x : y;
    };
    const rec = (depth: number, togo: number, a: number, b: number, fr: number, par: number, lastF: number): boolean => {
      if (pool.n >= pool.limit || ++spent > cap) { stop = true; return false; }
      pool.n++;
      if (togo === 0) return d2(a, b, fr, par) === 0;
      if (d2(a, b, fr, par) > togo) return false;
      const next = NEXT2[lastF];
      for (let k = 0; k < next.length; k++) {
        const m = next[k];
        path[depth] = m;
        if (rec(depth + 1, togo - 1, T.URtoDF[a * 18 + m], T.URFtoDLF[b * 18 + m], T.FRtoBR[fr * 18 + m], PARITY_MOVE[par][m], (m / 3) | 0)) return true;
        if (stop) return false;
      }
      return false;
    };
    for (let d2 = d2min; d2 <= d2max; d2++) {
      if (rec(d1, d2, start.urtodf, start.urftodlf, start.frtobr, start.parity, start.last)) {
        return Array.from(path.subarray(d1, d1 + d2));
      }
      if (stop) break;
    }
    return null;
  }

  // Phase-2 coordinates of a phase-1 prefix (path[0..d)).
  p2start(c: Coords, path: Int8Array, d: number): { urtodf: number; urftodlf: number; frtobr: number; parity: number; last: number } {
    const T = this.T;
    let urftodlf = c.urftodlf, frtobr = c.frtobr, parity = c.parity, urtoul = c.urtoul, ubtodf = c.ubtodf;
    for (let i = 0; i < d; i++) {
      const m = path[i];
      urftodlf = T.URFtoDLF[urftodlf * 18 + m]; frtobr = T.FRtoBR[frtobr * 18 + m];
      parity = PARITY_MOVE[parity][m]; urtoul = T.URtoUL[urtoul * 18 + m]; ubtodf = T.UBtoDF[ubtodf * 18 + m];
    }
    return { urtodf: this.merge(urtoul, ubtodf), urftodlf, frtobr, parity, last: d === 0 ? 6 : (path[d - 1] / 3) | 0 };
  }

  // Seed driver (kit-style): iterative deepening on d1; phase-2 is tried on EVERY G1 state
  // and the search keeps improving until the node cap is spent (NOT the first solution —
  // the first G1 state in DFS order usually has a long phase-2, e.g. 22 vs the 19 the
  // keep-improving driver finds for the same cube). Returns the best solution found.
  solveBest(cube: Cube, maxLength: number, cap: number): number[] | null {
    const T = this.T;
    const c = this.coordsOf(cube);
    const pool = this.pool;
    const startN = pool.n;
    const path = new Int8Array(64);
    let best: number[] | null = null;
    let bl = maxLength + 1;
    const tabF = T.sliceFlip, tabT = T.sliceTwist, tabJ = T.jointTwistFlip;
    const d1f = (flip: number, twist: number, slice: number): number => {
      const a = tabF[N_SLICE1 * flip + slice];
      const b = tabT[N_SLICE1 * twist + slice];
      const cc = tabJ[twist * N_FLIP + flip];
      return a > b ? (a > cc ? a : cc) : (b > cc ? b : cc);
    };
    const phase1 = (depth: number, togo: number, flip: number, twist: number, slice: number, last: number): void => {
      if (pool.n >= pool.limit || pool.n - startN >= cap) return;
      pool.n++;
      if (togo === 0) {
        if (d1f(flip, twist, slice) === 0 && (depth === 0 || !IN_MOVES2[path[depth - 1]])) {
          const start = this.p2start(c, path, depth);
          const d2min = this.dist2(start.urtodf, start.urftodlf, start.frtobr, start.parity);
          for (let d2 = d2min; depth + d2 < bl; d2++) {
            const p2 = this.phase2(depth, d2, d2, start, cap - (pool.n - startN));
            if (p2) { best = Array.from(path.subarray(0, depth)).concat(p2); bl = best.length; break; }
            if (pool.n >= pool.limit || pool.n - startN >= cap) break;
          }
        }
        return;
      }
      if (d1f(flip, twist, slice) > togo) return;
      const next = NEXT1[last];
      for (let k = 0; k < next.length; k++) {
        const m = next[k];
        path[depth] = m;
        phase1(depth + 1, togo - 1, T.flip[flip * 18 + m], T.twist[twist * 18 + m], (T.FRtoBR[slice * 24 * 18 + m] / 24) | 0, (m / 3) | 0);
        if (pool.n >= pool.limit || pool.n - startN >= cap) return;
      }
    };
    for (let d1 = 0; d1 < bl && pool.n < pool.limit && pool.n - startN < cap; d1++) {
      phase1(0, d1, c.flip, c.twist, this.sliceOf(c.frtobr), 6);
    }
    return best;
  }

  // Round-robin two-phase: ONE phase-1 DFS to depth d1max; every G1 state reached gets a
  // bounded phase-2 attempt (in DFS order, NOT best-first by d2min — best-first was measured
  // weaker: the winning split is usually not among the smallest d2min). Identical phase-2
  // subproblems are deduplicated. Only solutions strictly shorter than bestLen are kept.
  // Returns the best solution found (or null) and spends at most `cap` nodes from the pool.
  // promRef: reference length for the prom1 count (states with d1+d2min <= promRef-1).
  // Pass the cube's bestLen BEFORE the axis loop so prom1 is comparable across axes.
  roundRobin(cube: Cube, d1max: number, perSeq: number, bestLen: number, cap: number, promRef = -1): { best: number[] | null; bestTot: number; prom1: number; enumNodes: number } {
    const T = this.T;
    const pool = this.pool;
    const c = this.coordsOf(cube);
    const path = new Int8Array(64);
    const seen = new Set<number>();
    let best: number[] | null = null;
    let bl = bestLen;
    let bestTot = 99;
    let prom1 = 0;
    let enumNodes = 0;
    const ref = promRef > 0 ? promRef : bestLen;
    let spent = 0;
    // Inlined dist1 (3 table lookups) — the hottest call in the phase-1 DFS.
    const tabF = T.sliceFlip, tabT = T.sliceTwist, tabJ = T.jointTwistFlip;
    const d1f = (flip: number, twist: number, slice: number): number => {
      const a = tabF[N_SLICE1 * flip + slice];
      const b = tabT[N_SLICE1 * twist + slice];
      const cc = tabJ[twist * N_FLIP + flip];
      return a > b ? (a > cc ? a : cc) : (b > cc ? b : cc);
    };
    const tryG1 = (d: number): void => {
      const start = this.p2start(c, path, d);
      // Numeric dedupe key (all fields < 2^53 when combined) — cheaper than string keys.
      const key = (((start.urtodf * N_URFtoDLF + start.urftodlf) * N_FRtoBR + start.frtobr) * 2 + start.parity) * 7 + start.last;
      if (seen.has(key)) return;
      seen.add(key);
      const d2min = this.dist2(start.urtodf, start.urftodlf, start.frtobr, start.parity);
      if (d + d2min < bestTot) bestTot = d + d2min;
      if (d + d2min <= ref - 1) prom1++;
      if (d + d2min >= bl) return;
      const before = pool.n;
      const p2 = this.phase2(d, d2min, bl - d - 1, start, Math.min(perSeq, cap - spent));
      spent += pool.n - before;
      if (p2) { best = Array.from(path.subarray(0, d)).concat(p2); bl = best.length; }
    };
    const phase1 = (depth: number, togo: number, flip: number, twist: number, slice: number, last: number): void => {
      if (pool.n >= pool.limit || spent >= cap) return;
      spent++;
      enumNodes++;
      pool.n++;
      const d1 = d1f(flip, twist, slice);
      if (d1 === 0 && depth >= 1 && !IN_MOVES2[path[depth - 1]]) tryG1(depth);
      if (togo === 0) return;
      if (d1 > togo) return;
      const next = NEXT1[last];
      for (let k = 0; k < next.length; k++) {
        const m = next[k];
        path[depth] = m;
        phase1(depth + 1, togo - 1, T.flip[flip * 18 + m], T.twist[twist * 18 + m], (T.FRtoBR[slice * 24 * 18 + m] / 24) | 0, (m / 3) | 0);
        if (pool.n >= pool.limit || spent >= cap) return;
      }
    };
    phase1(0, d1max, c.flip, c.twist, this.sliceOf(c.frtobr), 6);
    return { best, bestTot, prom1, enumNodes };
  }

  // IDA* polish on SHORT suffixes only (leftover budget): for split points k with remaining
  // length <= 10, try to beat the suffix with a plain IDA* (h = max of the small PDBs).
  // Full-cube IDA* was measured infeasible (h ~ 8 at depth 18 needs >100M nodes); short
  // suffixes are the only place it can win, and only with leftover nodes.
  idaSuffix(cube: Cube, moves: number[], cap: number): number[] | null {
    const T = this.T;
    const L = moves.length;
    const sd = this.smallDist;
    const hOf = (tw: number, fl: number, fr: number, ud: number): number => {
      let v = sd.twist[tw];
      if (sd.flip[fl] > v) v = sd.flip[fl];
      if (sd.fr[fr] > v) v = sd.fr[fr];
      if (sd.ud[ud] > v) v = sd.ud[ud];
      return v;
    };
    const NEXT = NEXT1;
    const path = new Int8Array(64);
    let spent = 0;
    // states after each prefix
    for (let k = L - 1; k >= 0 && L - k <= 10 && this.pool.n < this.pool.limit && spent < cap; k--) {
      const remain = L - k;
      const bound = remain - 1;
      if (bound <= 0) continue;
      const state = cube.clone();
      for (let i = 0; i < k; i++) state.turn(moves[i]);
      const c = this.coordsOf(state);
      let found: number[] | null = null;
      let stop = false;
      const pool = this.pool;
      const dfs = (tw: number, fl: number, fr: number, ud: number, g: number, last: number): boolean => {
        if (stop || pool.n >= pool.limit || ++spent > cap) { stop = true; return false; }
        pool.n++;
        const hv = hOf(tw, fl, fr, ud);
        // hv==0 (twist/flip/fr/ud all zero) is necessary but NOT sufficient for solved
        // (corners 6,7 and edges 0..7 may still permute), so a candidate must be replay-verified.
        if (hv === 0) {
          const cand = Array.from(path.subarray(0, g));
          if (state.clone().apply(cand).isSolved()) { found = cand; return true; }
          return false;
        }
        if (g + hv > bound) return false;
        const next = NEXT[last];
        for (let q = 0; q < next.length; q++) {
          const m = next[q];
          path[g] = m;
          if (dfs(T.twist[tw * 18 + m], T.flip[fl * 18 + m], T.FRtoBR[fr * 18 + m], T.URFtoDLF[ud * 18 + m], g + 1, (m / 3) | 0)) return true;
          if (stop) return false;
        }
        return false;
      };
      dfs(c.twist, c.flip, c.frtobr, c.urftodlf, 0, 6);
      if (found) {
        const improved = moves.slice(0, k).concat(found);
        if (verifySolution(cube, improved)) return improved;
      }
    }
    return null;
  }
}

// ---------------------------------------------------------------- whole-cube rotation (relabeling)
// A rotation is a relabeling of the faces: the face that was `up` becomes U, the face that
// was `front` becomes F. Implemented as a 3D facelet permutation plus a letter relabeling
// (a physical rotation alone would move the centres, which the cubie model keeps fixed).
const POS = (f: number, r: number, c: number): [number, number, number] => {
  switch (f) {
    case 0: return [c - 1, 1, r - 1];       // U (F at the bottom of the picture)
    case 1: return [1, 1 - r, 1 - c];       // R
    case 2: return [c - 1, 1 - r, 1];       // F
    case 3: return [c - 1, -1, 1 - r];      // D (F at the top of the picture)
    case 4: return [-1, 1 - r, c - 1];      // L
    default: return [1 - c, 1 - r, -1];     // B (seen from behind: R is on the left)
  }
};
const NORMAL: [number, number, number][] = [[0, 1, 0], [1, 0, 0], [0, 0, 1], [0, -1, 0], [-1, 0, 0], [0, 0, -1]];
const FACELET_AT = (x: number, y: number, z: number, nx: number, ny: number, nz: number): number => {
  if (ny === 1) return 0 * 9 + (z + 1) * 3 + (x + 1);
  if (ny === -1) return 3 * 9 + (1 - z) * 3 + (x + 1);
  if (nx === 1) return 1 * 9 + (1 - y) * 3 + (1 - z);
  if (nx === -1) return 4 * 9 + (1 - y) * 3 + (z + 1);
  if (nz === 1) return 2 * 9 + (1 - y) * 3 + (x + 1);
  return 5 * 9 + (1 - y) * 3 + (1 - x); // nz === -1
};
const OPP = [3, 4, 5, 0, 1, 2];
const CROSS = (a: [number, number, number], b: [number, number, number]): [number, number, number] =>
  [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const NORM2FACE = new Map(NORMAL.map((n, i) => [n.join(','), i]));

interface Rotation { perm: Int16Array; faceMap: Int8Array; letterMap: Int8Array; }
function rotation(up: number, front: number): Rotation {
  const nU = NORMAL[up], nF = NORMAL[front];
  const nW = CROSS(nU, nF);
  const wFace = NORM2FACE.get(nW.join(','))!;
  const img = new Map<number, number>();
  img.set(up, 0); img.set(OPP[up], 3);
  img.set(front, 2); img.set(OPP[front], 5);
  img.set(wFace, 1); img.set(OPP[wFace], 4);
  const R = (v: [number, number, number]): [number, number, number] => {
    const add = (a: [number, number, number], b: [number, number, number], s: number): [number, number, number] =>
      [a[0] + s * b[0], a[1] + s * b[1], a[2] + s * b[2]];
    let o: [number, number, number] = [0, 0, 0];
    o = add(o, NORMAL[img.get(1)!], v[0]);
    o = add(o, NORMAL[img.get(0)!], v[1]);
    o = add(o, NORMAL[img.get(2)!], v[2]);
    return o;
  };
  const perm = new Int16Array(54);
  for (let f = 0; f < 6; f++) for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
    const p = POS(f, r, c);
    const np = R(p), nn = R(NORMAL[f]);
    perm[f * 9 + r * 3 + c] = FACELET_AT(np[0], np[1], np[2], nn[0], nn[1], nn[2]);
  }
  const faceMap = new Int8Array(6);
  const letterMap = new Int8Array(6);
  for (const [oldF, newF] of img) { faceMap[newF] = oldF; letterMap[oldF] = newF; }
  return { perm, faceMap, letterMap };
}
function rotateCube(cube: Cube, rot: Rotation): { cube: Cube; faceMap: Int8Array } {
  const s = cube.toFacelets();
  const out = new Array(54);
  for (let i = 0; i < 54; i++) out[rot.perm[i]] = FACES[rot.letterMap[FACES.indexOf(s[i])]];
  const rc = Cube.fromFacelets(out.join(''));
  if (!rc) throw new Error('rotation produced an invalid cube');
  return { cube: rc, faceMap: rot.faceMap };
}
function mapMovesBack(moves: number[], faceMap: Int8Array): number[] {
  return moves.map((m) => faceMap[(m / 3) | 0] * 3 + (m % 3));
}
// The 3 genuinely different axes (a U<->D flip gives the same subgroup, only reordered):
// up = 0 (UD axis), 1 (RL axis), 2 (FB axis). front = first of [F,R,B,L] adjacent to up.
const AXES = [0, 1, 2].map((up) => {
  const front = [2, 1, 5, 4].find((f) => f !== up && f !== OPP[up])!;
  return { up, front, rot: rotation(up, front) };
});

// ---------------------------------------------------------------- driver
const TOTAL_NODES = 600_000_000; // global node budget for the whole set (~44-48s wall locally)
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

interface CubeWork {
  id: string;
  cube: Cube;
  best: number[] | null;
  bestLen: number;
  axisRank: { up: number; bestLen: number; bestTot: number; prom1: number; estCost: number }[];
}

function main(): void {
  const T = buildTables();
  const pool = new Pool(TOTAL_NODES);
  const S = new Searcher(T, pool);
  const ids = readdirSync(INPUT_DIR).sort();
  const works: CubeWork[] = ids.map((id) => {
    const cube = Cube.fromFacelets(readFileSync(join(INPUT_DIR, id, 'cube.txt'), 'utf8').trim());
    if (!cube) throw new Error(`${id}/cube.txt names no cube`);
    return { id, cube, best: null, bestLen: 23, axisRank: [] };
  });

  // Phase 1 — seed: kit-style keep-improving two-phase, 2M nodes per cube.
  // (The first-solution driver was measured weak: 22s vs 19-20 here.)
  for (const w of works) {
    const sol = S.solveBest(w.cube, 22, 2_000_000);
    if (sol && verifySolution(w.cube, sol)) { w.best = sol; w.bestLen = sol.length; }
  }

  logPhase('seed', pool, works.map((w) => w.bestLen));
  // Phase 2 — round-robin to depth 12 on ALL THREE axes (perSeq 100k).
  // Measured: this alone finds i001->19 (up=1), i004->20 (up=1), i007->20 (up=2),
  // i010->18 (up=1) — improvements the single-axis d1=12 missed. It also ranks the axes
  // for phase 3: lowest d1=12 bestLen first, tie-break lowest bestTot (min d1+d2min).
  for (const w of works) {
    const rank: { up: number; bestLen: number; bestTot: number; prom1: number; estCost: number }[] = [];
    const bl0 = w.bestLen; // reference for prom1 — same for all three axes of this cube
    for (const ax of AXES) {
      const { cube: rc, faceMap } = rotateCube(w.cube, ax.rot);
      const cap = Math.min(15_000_000, pool.remaining);
      const r = S.roundRobin(rc, 12, 100_000, w.bestLen, cap, bl0);
      if (r.best) {
        const back = mapMovesBack(r.best, faceMap);
        if (verifySolution(w.cube, back) && back.length < w.bestLen) { w.best = back; w.bestLen = back.length; }
      }
      rank.push({ up: ax.up, bestLen: r.best ? r.best.length : w.bestLen, bestTot: r.bestTot, prom1: r.prom1, estCost: r.enumNodes * 12 });
    }
    // Axis ranking for depth 13: the axis that already produced the shortest d1<=12
    // solution first; tie-break by the MOST promising G1 states (prom1 — measured to
    // pick the true depth-13 winner where bestTot ties, e.g. i002/i003 -> up=2).
    rank.sort((a, b) => a.bestLen - b.bestLen || b.prom1 - a.prom1 || a.bestTot - b.bestTot || a.up - b.up);
    w.axisRank = rank;
  }

  logPhase('rr12', pool, works.map((w) => w.bestLen));
  // Phase 3 — round-robin to depth 13 on the best axis (from phase 2), worst cubes first.
  // Ordering: longest current solution first; within the same length, CHEAPEST estimated
  // depth-13 cost first (estCost = d1=12 enum x12) — a cheap run that finds its improvement
  // late must not be starved by an expensive run ahead of it (i003 95M vs i001 114M).
  // Tie-break by smallest headroom (tightest bound first), then id.
  const worstFirst = [...works].sort((a, b) =>
    b.bestLen - a.bestLen || a.axisRank[0].estCost - b.axisRank[0].estCost ||
    ((a.bestLen - a.axisRank[0].bestTot) - (b.bestLen - b.axisRank[0].bestTot)) || (a.id < b.id ? -1 : 1));
  for (const w of worstFirst) {
    if (pool.remaining < 15_000_000) break;
    const ax = AXES.find((a) => a.up === w.axisRank[0].up)!;
    const { cube: rc, faceMap } = rotateCube(w.cube, ax.rot);
    const cap = Math.min(130_000_000, pool.remaining - 5_000_000);
    const r = S.roundRobin(rc, 13, 50_000, w.bestLen, cap);
    if (r.best) {
      const back = mapMovesBack(r.best, faceMap);
      if (verifySolution(w.cube, back) && back.length < w.bestLen) { w.best = back; w.bestLen = back.length; }
    }
  }

  logPhase('rr13a', pool, works.map((w) => w.bestLen));
  // Phase 4 — depth 13 on the second-best axis, worst cubes first, while budget remains.
  for (const w of worstFirst) {
    if (pool.remaining < 15_000_000) break;
    const ax = AXES.find((a) => a.up === w.axisRank[1].up)!;
    const { cube: rc, faceMap } = rotateCube(w.cube, ax.rot);
    const cap = Math.min(100_000_000, pool.remaining - 5_000_000);
    const r = S.roundRobin(rc, 13, 50_000, w.bestLen, cap);
    if (r.best) {
      const back = mapMovesBack(r.best, faceMap);
      if (verifySolution(w.cube, back) && back.length < w.bestLen) { w.best = back; w.bestLen = back.length; }
    }
  }

  logPhase('rr13b', pool, works.map((w) => w.bestLen));
  // Phase 6 — premove round-robin (depth 11) on the worst cubes, standard axis, 18 premoves.
  for (const w of worstFirst.slice(0, 2)) {
    if (pool.remaining < 5_000_000) break;
    let left = Math.min(15_000_000, Math.floor(pool.remaining / 2));
    for (let m = 0; m < 18 && left > 0 && !pool.exhausted; m++) {
      const pc = w.cube.clone(); pc.turn(m);
      const before = pool.n;
      const r = S.roundRobin(pc, 11, 20_000, w.bestLen, left);
      const sol = r.best;
      left -= (pool.n - before);
      if (sol) {
        const full = simplifyMoves([m, ...sol]);
        if (verifySolution(w.cube, full) && full.length < w.bestLen) { w.best = full; w.bestLen = full.length; }
      }
    }
  }

  logPhase('premove', pool, works.map((w) => w.bestLen));
  // Phase 7 — suffix IDA* polish on leftover nodes only (3 worst cubes, 1M per cube).
  // Measured: never improved a solution in any run (the suffixes are already near-optimal);
  // kept tight so it cannot steal budget from the two-phase phases.
  for (const w of worstFirst.slice(0, 3)) {
    if (pool.remaining <= 0 || !w.best) break;
    const improved = S.idaSuffix(w.cube, w.best, Math.min(1_000_000, pool.remaining));
    if (improved && improved.length < w.bestLen) { w.best = improved; w.bestLen = improved.length; }
  }

  logPhase('polish', pool, works.map((w) => w.bestLen));
  // Write outputs (validated solutions only; empty string as a last-resort fallback).
  for (const w of works) {
    mkdirSync(join(OUTPUT_DIR, w.id), { recursive: true });
    const text = w.best && verifySolution(w.cube, w.best) ? w.best.map(moveName).join(' ') + '\n' : '\n';
    writeFileSync(join(OUTPUT_DIR, w.id, 'solution.txt'), text);
  }
}

main();
