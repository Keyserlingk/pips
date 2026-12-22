import type { Cell, Constraint, Difficulty, Domino, ExtraKind, Placement, PuzzleOptions, Region } from '../model/types';
import { assignColors, fromIdx, newId, satisfies, setSize, toIdx } from '../model/cells';
import { type Rng, mulberry32, pickWeighted, randInt, randomSeed, shuffle } from './rng';
import { randomShape } from './shape';
import { type SolveProblem, type SolveResult, solve } from './solver';
import { gradeLogic } from './logic';
import { hasOnePlacement, randomTiling, tileability } from './tiling';

/**
 * auto    – generate regions, constraints and dominoes
 * regions – keep the author's regions, generate constraints and dominoes
 * manual  – keep regions and constraints, search for a domino set that fits
 */
export type GenMode = 'auto' | 'regions' | 'manual';

export interface GenOptions extends PuzzleOptions {
  mode: GenMode;
  /** Upper bound on generation attempts (otherwise: until the time budget runs out). */
  maxAttempts?: number;
  /**
   * Same seed, same puzzle on every device: no time limits, only fixed amounts
   * of work. Used for daily puzzles (slower on slow devices, but identical).
   */
  deterministic?: boolean;
  /**
   * Generator version 2 and older only made sure the numbers were unique, not how
   * the dominoes cover them. Set to get those puzzles back from their seeds.
   */
  anyPlacement?: boolean;
  /**
   * Generator version 3 and older left the limits of "<" and ">" rules right next to
   * the real total. Set to get those puzzles back from their seeds.
   */
  tightLimits?: boolean;
  difficulty: Difficulty;
  seed?: number;
}

export interface Layout {
  width: number;
  height: number;
  cells: Cell[];
  regions: Region[];
}

export interface GenStats {
  /** 0 = none found, 1 = unique, 2 = more than one. */
  solutions: 0 | 1 | 2;
  /** True when the solver hit its node limit, so `solutions` is a lower bound. */
  aborted: boolean;
  nodes: number;
  rating: Difficulty;
  /** Forced moves available at the start (unique puzzles only). */
  entryPoints?: number;
}

export type GenResult =
  | { ok: true; regions: Region[]; dominoes: Domino[]; solution: Placement[]; stats: GenStats }
  | { ok: false; error: string };

const NODE_LIMIT = 1_500_000;
/** Layouts drawn per attempt to find one the dominoes cover in one way (a full 8x7 board needs about 60). */
const LAYOUT_TRIES = 2000;
/** Solver work a single uniqueness check may use; harder proofs mean the puzzle is too hard anyway. */
const UNIQUE_NODE_LIMIT = 400_000;
/** Alternative solutions collected per search in the uniqueness step. */
const ALT_BATCH = 2;
/** Total solver work one uniqueness pass may use before the attempt is dropped. */
const UNIQUIFY_BUDGET = 1_500_000;
/** Wall-clock budget for one generate() call. */
const TIME_BUDGET_MS = 3000;
/** Expert and Rachel puzzles are rare, so the generator gets longer to find one. */
const BUDGET_MS: Partial<Record<Difficulty, number>> = { expert: 10_000, rachel: 15_000 };
const budgetFor = (d: Difficulty) => BUDGET_MS[d] ?? TIME_BUDGET_MS;
export const DIFFICULTIES: Difficulty[] = ['easy', 'medium', 'hard', 'expert', 'rachel'];
/** Levels that search longer and alternate careful and fast uniqueness repairs. */
const isTop = (d: Difficulty) => d === 'expert' || d === 'rachel';

type EReg = { id: string; color: number; cells: number[]; constraint: Constraint };

export function fullSet(maxPip: number): Domino[] {
  const out: Domino[] = [];
  for (let a = 0; a <= maxPip; a++) for (let b = a; b <= maxPip; b++) out.push([a, b]);
  return out;
}

function trayTypes(dominoes: Domino[]) {
  const m = new Map<string, number>();
  const types: [number, number][] = [];
  const counts: number[] = [];
  for (const [x, y] of dominoes) {
    const a = Math.min(x, y);
    const b = Math.max(x, y);
    const k = `${a},${b}`;
    if (!m.has(k)) {
      m.set(k, types.length);
      types.push([a, b]);
      counts.push(0);
    }
    counts[m.get(k)!]++;
  }
  return { types, counts };
}

function problem(
  W: number,
  H: number,
  cells: number[],
  regs: EReg[],
  types: [number, number][],
  counts: number[],
  maxPip: number,
): SolveProblem {
  const regionOf = new Array(W * H).fill(-1);
  regs.forEach((reg, i) => reg.cells.forEach((c) => (regionOf[c] = i)));
  return { width: W, height: H, cells, regionOf, constraints: regs.map((r) => r.constraint), types, counts, maxPip };
}

/** Fallback rating from brute-force search effort, for puzzles without a unique solution. */
export function rate(nodes: number, nCells: number): Difficulty {
  const perCell = nodes / Math.max(1, nCells);
  if (perCell < 12) return 'easy';
  if (perCell < 60) return 'medium';
  return 'hard';
}

/** Stats for a finished puzzle; unique puzzles are graded by the logic solver. */
function statsFrom(
  res: SolveResult,
  W: number,
  H: number,
  cells: number[],
  regs: { cells: number[]; constraint: Constraint }[],
  dominoes: Domino[],
): GenStats {
  const solutions = Math.min(2, res.solutions.length) as 0 | 1 | 2;
  const stats: GenStats = { solutions, aborted: res.aborted, nodes: res.nodes, rating: rate(res.nodes, cells.length) };
  if (solutions === 1 && !res.aborted) {
    const logic = gradeRegions(W, H, cells, regs, dominoes);
    stats.rating = logic.grade;
    stats.entryPoints = logic.entryPoints;
  }
  return stats;
}

function gradeRegions(W: number, H: number, cells: number[], regs: { cells: number[]; constraint: Constraint }[], dominoes: Domino[]) {
  const regionOf = new Array(W * H).fill(-1);
  regs.forEach((r, i) => r.cells.forEach((c) => (regionOf[c] = i)));
  return gradeLogic({ width: W, height: H, cells, regionOf, constraints: regs.map((r) => r.constraint), dominoes });
}

// ---------------------------------------------------------------- validation

export function validateLayout(layout: Layout, opts: PuzzleOptions): string | null {
  const n = layout.cells.length;
  if (n < 2) return 'Add some cells first.';
  if (n % 2) return `The board has ${n} cells; it needs an even number.`;
  const idx = layout.cells.map((c) => toIdx(c, layout.width));
  if (!tileability(layout.width, layout.height, idx).ok)
    return 'The board cannot be covered by dominoes (see highlighted cells).';
  if (!opts.allowDuplicates && n / 2 > setSize(opts.maxPip))
    return `A 0–${opts.maxPip} set only has ${setSize(opts.maxPip)} dominoes; this board needs ${n / 2}. Allow duplicates or use a bigger set.`;
  return null;
}

// ---------------------------------------------------------- regions & hints

const REGION_SIZES: Record<Difficulty, [number, number][]> = {
  easy: [[1, 3], [2, 4], [3, 3], [4, 1]],
  medium: [[1, 2], [2, 4], [3, 3], [4, 2]],
  hard: [[1, 1], [2, 3], [3, 3], [4, 2], [5, 1]],
  expert: [[1, 1], [2, 2], [3, 3], [4, 3], [5, 2]],
  rachel: [[1, 1], [2, 2], [3, 3], [4, 3], [5, 2]],
};
const KEEP_SINGLE: Record<Difficulty, number> = { easy: 0.45, medium: 0.3, hard: 0.2, expert: 0.1, rachel: 0.1 };
const BLANK_FRACTION: Record<Difficulty, number> = { easy: 0.15, medium: 0.25, hard: 0.3, expert: 0.35, rachel: 0.35 };

const HINT_WEIGHTS: Record<Difficulty, { sum: number; single: number; equal: number; distinct: number; ineq: number; slack: number }> = {
  easy: { sum: 3, single: 4, equal: 3, distinct: 1, ineq: 0.5, slack: 0 },
  medium: { sum: 2, single: 2, equal: 2, distinct: 2, ineq: 1.5, slack: 1 },
  hard: { sum: 1.5, single: 1, equal: 2, distinct: 2, ineq: 2.5, slack: 2 },
  expert: { sum: 1, single: 0.5, equal: 2, distinct: 2.5, ineq: 3, slack: 3 },
  rachel: { sum: 1, single: 0.5, equal: 2, distinct: 2.5, ineq: 3, slack: 3 },
};

function growRegions(W: number, H: number, cells: number[], rng: Rng, diff: Difficulty) {
  const active = new Set(cells);
  const assigned = new Set<number>();
  const groups: { cells: number[]; blank: boolean }[] = [];
  for (const start of shuffle(rng, cells.slice())) {
    if (assigned.has(start)) continue;
    const size = pickWeighted(rng, REGION_SIZES[diff]);
    const group = [start];
    assigned.add(start);
    while (group.length < size) {
      const cand: number[] = [];
      for (const c of group) {
        const r = Math.floor(c / W);
        const col = c % W;
        const ns = [
          col + 1 < W ? c + 1 : -1,
          col > 0 ? c - 1 : -1,
          r + 1 < H ? c + W : -1,
          r > 0 ? c - W : -1,
        ];
        for (const n of ns) if (n >= 0 && active.has(n) && !assigned.has(n)) cand.push(n);
      }
      if (!cand.length) break;
      const pick = cand[Math.floor(rng() * cand.length)];
      group.push(pick);
      assigned.add(pick);
    }
    groups.push({ cells: group, blank: rng() < BLANK_FRACTION[diff] });
  }
  // Leftover single cells mostly join their smallest neighbouring region.
  const owner = new Map<number, (typeof groups)[number]>();
  groups.forEach((g) => g.cells.forEach((c) => owner.set(c, g)));
  for (const g of groups) {
    if (g.cells.length !== 1 || rng() < KEEP_SINGLE[diff]) continue;
    const c = g.cells[0];
    const near = [c % W !== W - 1 ? c + 1 : -1, c % W !== 0 ? c - 1 : -1, c + W, c - W]
      .map((n) => owner.get(n))
      .filter((n): n is (typeof groups)[number] => !!n && n !== g && n.cells.length > 0 && n.cells.length < 5);
    if (!near.length) continue;
    const target = near.reduce((a, b) => (b.cells.length < a.cells.length ? b : a));
    target.cells.push(c);
    owner.set(c, target);
    g.cells = [];
  }
  return groups.filter((g) => g.cells.length);
}

const EXTRA_WEIGHTS: Record<Difficulty, Record<ExtraKind, number>> = {
  easy: { step: 1, product: 1, extreme: 1, sumParity: 0.3 },
  medium: { step: 1.5, product: 1.5, extreme: 1.5, sumParity: 0.7 },
  hard: { step: 2, product: 1.5, extreme: 2, sumParity: 1.2 },
  expert: { step: 2.5, product: 1.5, extreme: 2.5, sumParity: 1.5 },
  rachel: { step: 2.5, product: 1.5, extreme: 2.5, sumParity: 1.5 },
};

/** Picks a constraint that the solution `values` (per grid index) satisfies on `cells`. */
function deriveConstraint(
  cells: number[],
  values: number[],
  W: number,
  diff: Difficulty,
  rng: Rng,
  maxPip: number,
  extras: ExtraKind[] = [],
): Constraint {
  const w = HINT_WEIGHTS[diff];
  const vals = cells.map((c) => values[c]);
  const n = vals.length;
  const s = vals.reduce((a, b) => a + b, 0);
  const opts: [Constraint, number][] = [[{ kind: 'sum', op: '=', value: s }, n === 1 ? w.single : w.sum]];
  if (n > 1 && vals.every((v) => v === vals[0])) opts.push([{ kind: 'equal' }, w.equal]);
  if (n > 1 && new Set(vals).size === n) opts.push([{ kind: 'distinct' }, w.distinct]);
  const slack = randInt(rng, 0, w.slack);
  if (s + 1 + slack <= n * maxPip) opts.push([{ kind: 'sum', op: '<', value: s + 1 + slack }, w.ineq]);
  if (s - 1 - slack >= 0) opts.push([{ kind: 'sum', op: '>', value: s - 1 - slack }, w.ineq]);

  if (n > 1) {
    const ew = EXTRA_WEIGHTS[diff];
    if (extras.includes('step')) {
      let maxGap = -1;
      for (const a of cells)
        for (const b of cells) {
          const adjacent = (b === a + 1 && a % W !== W - 1) || b === a + W;
          if (adjacent) maxGap = Math.max(maxGap, Math.abs(values[a] - values[b]));
        }
      const max = maxGap + randInt(rng, 0, Math.min(1, w.slack));
      if (maxGap >= 0 && max < maxPip) opts.push([{ kind: 'step', max }, ew.step]);
    }
    if (extras.includes('product')) opts.push([{ kind: 'product', value: vals.reduce((a, b) => a * b, 1) }, ew.product]);
    if (extras.includes('extreme')) {
      const which = rng() < 0.5 ? 'max' : 'min';
      opts.push([{ kind: 'extreme', which, value: which === 'max' ? Math.max(...vals) : Math.min(...vals) }, ew.extreme]);
    }
    if (extras.includes('sumParity')) opts.push([{ kind: 'sumParity', even: s % 2 === 0 }, ew.sumParity]);
  }
  return pickWeighted(rng, opts);
}

function components(W: number, cells: number[]): number[][] {
  const left = new Set(cells);
  const out: number[][] = [];
  for (const s of cells) {
    if (!left.has(s)) continue;
    const comp: number[] = [];
    const stack = [s];
    left.delete(s);
    while (stack.length) {
      const c = stack.pop()!;
      comp.push(c);
      const ns = [c % W !== W - 1 ? c + 1 : -1, c % W !== 0 ? c - 1 : -1, c + W, c - W];
      for (const n of ns)
        if (left.has(n)) {
          left.delete(n);
          stack.push(n);
        }
    }
    out.push(comp);
  }
  return out;
}

/**
 * Exact constraints that hold for `values` on `cells` but not for `alt`, so
 * switching the region to one of them rules the alternative solution out.
 * Enabled extra kinds are preferred, so they survive the uniqueness step.
 */
function distinguishing(cells: number[], values: number[], alt: number[], W: number, extras: ExtraKind[]) {
  const vals = cells.map((c) => values[c]);
  const altVals = cells.map((c) => alt[c]);
  const pos = cells.map((c) => fromIdx(c, W));
  const n = cells.length;
  const out: [Constraint, number][] = [[{ kind: 'sum', op: '=', value: vals.reduce((a, b) => a + b, 0) }, 1]];
  if (n > 1) {
    if (vals.every((v) => v === vals[0])) out.push([{ kind: 'equal' }, 1.5]);
    if (new Set(vals).size === n) out.push([{ kind: 'distinct' }, 1.5]);
    if (extras.includes('step')) {
      let maxGap = -1;
      cells.forEach((a, i) =>
        cells.forEach((b, j) => {
          if ((b === a + 1 && a % W !== W - 1) || b === a + W) maxGap = Math.max(maxGap, Math.abs(vals[i] - vals[j]));
        }),
      );
      if (maxGap >= 0) out.push([{ kind: 'step', max: maxGap }, 2.5]);
    }
    if (extras.includes('product')) out.push([{ kind: 'product', value: vals.reduce((a, b) => a * b, 1) }, 2.5]);
    if (extras.includes('extreme')) {
      out.push([{ kind: 'extreme', which: 'max', value: Math.max(...vals) }, 2.5]);
      out.push([{ kind: 'extreme', which: 'min', value: Math.min(...vals) }, 2.5]);
    }
    if (extras.includes('sumParity')) out.push([{ kind: 'sumParity', even: vals.reduce((a, b) => a + b, 0) % 2 === 0 }, 2.5]);
  }
  return out.filter(([con]) => !satisfies(con, altVals, pos));
}

/**
 * Adds/tightens constraints until the fixed tray has a single solution
 * (by cell values; drawLayout sees to it that they can be covered in one way only).
 * `allowCarve` lets it split regions into smaller ones.
 */
function uniquify(
  W: number,
  H: number,
  cells: number[],
  regs: EReg[],
  values: number[],
  tray: { types: [number, number][]; counts: number[] },
  maxPip: number,
  allowCarve: boolean,
  rng: Rng,
  extras: ExtraKind[] = [],
  deadline = Infinity,
  /** Switch to giving away single cells once half the budget is used; off for expert puzzles. */
  hurry = true,
): SolveResult {
  const nodeLimit = UNIQUE_NODE_LIMIT;
  const totalBudget = UNIQUIFY_BUDGET;
  const sumOf = (cs: number[], vals: number[]) => cs.reduce((s, c) => s + vals[c], 0);
  const exact = (cs: number[]): Constraint => ({ kind: 'sum', op: '=', value: sumOf(cs, values) });
  const inGrid = new Set(cells);
  const regionIndex = (c: number) => regs.findIndex((r) => r.cells.includes(c));
  const nbrsOf = (c: number) => [c % W !== W - 1 ? c + 1 : -1, c % W !== 0 ? c - 1 : -1, c + W, c - W].filter((n) => inGrid.has(n));
  const blankNbrs = (c: number) => nbrsOf(c).filter((n) => regionIndex(n) < 0);
  const fixFor = (cs: number[], alt: number[]) => {
    const opts = distinguishing(cs, values, alt, W, extras);
    return opts.length ? pickWeighted(rng, opts) : null;
  };

  /** Rules the alternative out while keeping regions larger than one cell. */
  const repairNicely = (diff: number[], alt: number[]): boolean => {
    for (const d of diff) {
      const ri = regionIndex(d);
      if (ri >= 0) {
        const reg = regs[ri];
        const con = fixFor(reg.cells, alt);
        if (con) {
          reg.constraint = con;
          return true;
        }
        if (!allowCarve) continue;
        // Grow the region by one unconstrained neighbour.
        for (const e of shuffle(rng, reg.cells.flatMap(blankNbrs))) {
          const grown = fixFor([...reg.cells, e], alt);
          if (grown) {
            reg.cells = [...reg.cells, e];
            reg.constraint = grown;
            return true;
          }
        }
        const rest = reg.cells.filter((c) => c !== d);
        // Move d into a neighbouring region (values swapped inside a region need a border change).
        if (rest.length && components(W, rest).length === 1) {
          for (const n of shuffle(rng, nbrsOf(d))) {
            const rj = regionIndex(n);
            if (rj < 0 || rj === ri || regs[rj].cells.length >= 5) continue;
            const con = fixFor([...regs[rj].cells, d], alt);
            if (!con) continue;
            regs[rj].cells = [...regs[rj].cells, d];
            regs[rj].constraint = con;
            reg.cells = rest;
            reg.constraint = fixFor(rest, alt) ?? exact(rest);
            return true;
          }
        }
        // Split into two connected parts of at least two cells.
        if (reg.cells.length >= 4) {
          const others = reg.cells.filter((c) => c !== d);
          for (let mask = 0; mask < 1 << others.length; mask++) {
            const a = [d, ...others.filter((_, i) => mask & (1 << i))];
            const b = others.filter((_, i) => !(mask & (1 << i)));
            if (a.length < 2 || b.length < 2 || components(W, a).length > 1 || components(W, b).length > 1) continue;
            const ca = fixFor(a, alt);
            const cb = fixFor(b, alt);
            if (!ca && !cb) continue;
            regs.splice(ri, 1, { ...reg, cells: a, constraint: ca ?? exact(a) }, { id: newId(), color: 0, cells: b, constraint: cb ?? exact(b) });
            return true;
          }
        }
        continue;
      }
      // Unconstrained cell: group it with unconstrained neighbours into a new region.
      const group = [d];
      while (group.length < 3) {
        const next = shuffle(rng, group.flatMap(blankNbrs).filter((n) => !group.includes(n)))[0];
        if (next === undefined) break;
        group.push(next);
        const con = fixFor(group, alt);
        if (con) {
          regs.push({ id: newId(), color: 0, cells: group.slice(), constraint: con });
          return true;
        }
      }
      // Or attach it to a neighbouring region.
      if (allowCarve)
        for (const n of shuffle(rng, nbrsOf(d))) {
          const ri2 = regionIndex(n);
          if (ri2 < 0) continue;
          const con = fixFor([...regs[ri2].cells, d], alt);
          if (con) {
            regs[ri2].cells = [...regs[ri2].cells, d];
            regs[ri2].constraint = con;
            return true;
          }
        }
    }
    return false;
  };

  /** Last resort: give away a single cell's value, splitting its region if needed. */
  const repairBluntly = (diff: number[]): boolean => {
    for (const d of diff) {
      const ri = regionIndex(d);
      if (ri < 0) {
        regs.push({ id: newId(), color: 0, cells: [d], constraint: exact([d]) });
        return true;
      }
      const reg = regs[ri];
      if (allowCarve && reg.cells.length > 1) {
        const rest = components(W, reg.cells.filter((c) => c !== d));
        regs.splice(
          ri,
          1,
          { id: newId(), color: 0, cells: [d], constraint: exact([d]) },
          ...rest.map((cs, i) => ({ id: i === 0 ? reg.id : newId(), color: 0, cells: cs, constraint: exact(cs) })),
        );
        return true;
      }
    }
    return false;
  };

  const search = () =>
    solve(problem(W, H, cells, regs, tray.types, tray.counts, maxPip), {
      limit: ALT_BATCH,
      nodeLimit,
      distinctValues: true,
    });
  /** Does a solution found earlier still satisfy every (possibly changed) region? */
  const stillValid = (vals: number[]) =>
    regs.every((r) =>
      satisfies(
        r.constraint,
        r.cells.map((c) => vals[c]),
        r.cells.map((c) => fromIdx(c, W)),
      ),
    );
  let res = search();
  let spent = res.nodes;
  for (let iter = 0; iter < 80; iter++) {
    if (res.aborted || res.solutions.length <= 1) return res;
    if (spent > totalBudget || Date.now() > deadline) return { ...res, aborted: true };
    // Rule out every alternative from this search before searching again.
    let alts = res.solutions.filter((s) => cells.some((c) => s.values[c] !== values[c]));
    // Only the pairing differs: same numbers on every cell. Accept.
    if (!alts.length) return { ...res, solutions: res.solutions.slice(0, 1) };
    while (alts.length) {
      const alt = alts[0];
      const diff = shuffle(rng, cells.filter((c) => alt.values[c] !== values[c]));
      // Border-preserving repairs keep the puzzle open (and the proof expensive);
      // once half the budget is gone, converge with the blunt ones.
      const progressed =
        !hurry || spent < totalBudget / 2
          ? repairNicely(diff, alt.values) || repairBluntly(diff)
          : repairBluntly(diff) || repairNicely(diff, alt.values);
      if (!progressed) return res;
      alts = alts.filter((a) => stillValid(a.values));
    }
    res = search();
    spent += res.nodes;
  }
  return res;
}

/**
 * Makes a unique puzzle easier until the logic solver grades it at `target` or
 * below, by turning regions it couldn't work out into exact sums or giving
 * single unconstrained cells their number. The logic solver only makes sound
 * deductions, so a puzzle it finishes is unique; a change after which it can't
 * finish is undone (replacing a rule can loosen it). Returns the final grade.
 */
function ease(
  W: number,
  H: number,
  cells: number[],
  regs: EReg[],
  values: number[],
  dominoes: Domino[],
  target: Difficulty,
  deadline = Infinity,
) {
  const exact = (cs: number[]): Constraint => ({ kind: 'sum', op: '=', value: cs.reduce((t, c) => t + values[c], 0) });
  const grade = () => gradeRegions(W, H, cells, regs, dominoes);
  // Deduction level the target grade allows (easy 1, medium 2, hard 3).
  const allowed = Math.min(3, DIFFICULTIES.indexOf(target) + 1);
  let res = grade();
  const original = regs.map((r) => ({ ...r }));
  for (let step = 0; step < 12 && DIFFICULTIES.indexOf(res.grade) > DIFFICULTIES.indexOf(target); step++) {
    if (Date.now() > deadline) break;
    // Cells that needed harder reasoning than the target allows. If there are none,
    // the puzzle is too hard because of how much lookahead it needs: target the
    // cells that needed lookahead.
    let unknown = cells.filter((_, i) => res.knownAt[i] > allowed);
    if (!unknown.length) unknown = cells.filter((_, i) => res.knownAt[i] === allowed);
    // Prefer making an existing region exact; otherwise give a free cell its number.
    const reg = regs.find(
      (r) => !(r.constraint.kind === 'sum' && r.constraint.op === '=') && r.cells.some((c) => unknown.includes(c)),
    );
    if (reg) reg.constraint = exact(reg.cells);
    else {
      const free = unknown.find((c) => !regs.some((r) => r.cells.includes(c)));
      if (free === undefined) break;
      regs.push({ id: newId(), color: 0, cells: [free], constraint: exact([free]) });
    }
    res = grade();
  }
  if (!res.solved) {
    // Not provably unique any more: keep the puzzle as it was.
    regs.splice(0, regs.length, ...original);
    return grade();
  }
  return res;
}

/**
 * The tray. Rachel prefers look-alike pieces: doubles and 0s/max pips
 * are easy to place, so they are picked less often.
 */
function pickTray(rng: Rng, n: number, opts: GenOptions): Domino[] {
  const strength = opts.difficulty === 'rachel' ? 1 : 0;
  const valueWeight = (v: number) => (v === 0 || v === opts.maxPip ? 1 - 0.5 * strength : 1);
  if (opts.allowDuplicates) {
    const values: [number, number][] = Array.from({ length: opts.maxPip + 1 }, (_, v) => [v, valueWeight(v)]);
    return Array.from({ length: n }, () => [pickWeighted(rng, values), pickWeighted(rng, values)] as Domino);
  }
  const pool: [Domino, number][] = fullSet(opts.maxPip).map((d) => [
    d,
    valueWeight(d[0]) * valueWeight(d[1]) * (d[0] === d[1] ? 1 - 0.75 * strength : 1),
  ]);
  const out: Domino[] = [];
  while (out.length < n && pool.length) {
    const pick = pickWeighted(rng, pool.map((x, i) => [i, x[1]] as [number, number]));
    out.push(pool[pick][0]);
    pool.splice(pick, 1);
  }
  return out;
}

/**
 * Makes a unique puzzle harder by loosening rules one region at a time
 * (random order): drop the region's rule entirely if possible, otherwise turn
 * an exact sum into a looser "<" or ">". A change is kept only if the puzzle
 * still has a unique solution.
 */
function loosen(
  W: number,
  H: number,
  cells: number[],
  regs: EReg[],
  tray: { types: [number, number][]; counts: number[] },
  maxPip: number,
  rng: Rng,
  deadline: number,
) {
  // A small search budget per check: changes that are hard to verify are skipped.
  const unique = () => {
    const res = solve(problem(W, H, cells, regs, tray.types, tray.counts, maxPip), {
      limit: 2,
      nodeLimit: UNIQUE_NODE_LIMIT / 4,
      distinctValues: true,
    });
    return !res.aborted && res.solutions.length === 1;
  };
  for (const reg of shuffle(rng, regs.slice())) {
    if (Date.now() > deadline) return;
    const i = regs.indexOf(reg);
    regs.splice(i, 1);
    if (unique()) continue;
    regs.splice(i, 0, reg);
    const con = reg.constraint;
    if (con.kind !== 'sum' || con.op !== '=') continue;
    const s = con.value;
    const looser: Constraint[] = [
      { kind: 'sum', op: '<', value: s + 2 },
      { kind: 'sum', op: '>', value: s - 2 },
      { kind: 'sum', op: '<', value: s + 1 },
      { kind: 'sum', op: '>', value: s - 1 },
    ];
    for (const next of looser) {
      if (next.kind === 'sum' && next.value < 0) continue;
      reg.constraint = next;
      if (unique()) break;
      reg.constraint = con;
    }
  }
}

/**
 * Moves the limits of "<" and ">" rules away from the real total, so they don't give it
 * away. The logic solver only makes sound deductions, so a puzzle it still finishes has
 * one solution; `hardest` is the highest grade allowed. Each rule gets a random limit from
 * the farther half of those that work: always taking the farthest would be a clue as well.
 */
function widenLimits(
  W: number,
  H: number,
  cells: number[],
  regs: EReg[],
  dominoes: Domino[],
  maxPip: number,
  hardest: number,
  rng: Rng,
) {
  for (const reg of shuffle(rng, regs.slice())) {
    const con = reg.constraint;
    if (con.kind !== 'sum' || con.op === '=') continue;
    const away = con.op === '<' ? 1 : -1;
    const works: Constraint[] = [con];
    // Past these totals the rule would allow everything.
    for (let value = con.value + away; value >= 0 && value <= reg.cells.length * maxPip; value += away) {
      reg.constraint = { ...con, value };
      const res = gradeRegions(W, H, cells, regs, dominoes);
      if (!res.solved || DIFFICULTIES.indexOf(res.grade) > hardest) break;
      works.push(reg.constraint);
    }
    reg.constraint = works[randInt(rng, Math.floor(works.length / 2), works.length - 1)];
  }
}

// ------------------------------------------------------------- conversions

function toRegions(W: number, regs: EReg[]): Region[] {
  return assignColors(
    regs.map((r) => ({ id: r.id, color: r.color, constraint: r.constraint, cells: r.cells.map((c) => fromIdx(c, W)) })),
  );
}

function placementsFrom(W: number, cells: number[], values: number[], partner: number[]): Placement[] {
  const out: Placement[] = [];
  for (const c of cells) {
    const p = partner[c];
    if (p > c) out.push({ a: fromIdx(c, W), b: fromIdx(p, W), pips: [values[c], values[p]] });
  }
  return out;
}

function trayFrom(placements: Placement[], rng: Rng): Domino[] {
  return shuffle(
    rng,
    placements.map((p) => (rng() < 0.5 ? [p.pips[0], p.pips[1]] : [p.pips[1], p.pips[0]]) as Domino),
  );
}

// -------------------------------------------------------------- generation

/** Dominoes at random on the board; for a unique puzzle, so that their numbers can't be covered in another way. */
function drawLayout(W: number, H: number, cells: number[], rng: Rng, opts: GenOptions) {
  const onePlacement = opts.requireUnique && !opts.anyPlacement;
  for (let i = 0; i < (onePlacement ? LAYOUT_TRIES : 1); i++) {
    const tiles = randomTiling(W, H, cells, rng);
    if (!tiles) return null;
    const doms = pickTray(rng, tiles.length, opts);
    const values: number[] = new Array(W * H).fill(-1);
    const partner: number[] = new Array(W * H).fill(-1);
    tiles.forEach(([x, y], i) => {
      const [a, b] = rng() < 0.5 ? doms[i] : [doms[i][1], doms[i][0]];
      values[x] = a;
      values[y] = b;
      partner[x] = y;
      partner[y] = x;
    });
    if (!onePlacement || hasOnePlacement(W, H, cells, values, doms)) return { doms, values, partner };
  }
  return null;
}

export function generate(layout: Layout, opts: GenOptions, deadline = Date.now() + budgetFor(opts.difficulty)): GenResult {
  const err = validateLayout(layout, opts);
  if (err) return { ok: false, error: err };
  if (opts.mode === 'manual') return findDominoes(layout, opts);

  const rng = mulberry32(opts.seed ?? randomSeed());
  const { width: W, height: H } = layout;
  const cells = layout.cells.map((c) => toIdx(c, W));
  const target = DIFFICULTIES.indexOf(opts.difficulty);
  // Keep trying until the deadline when aiming for a grade; harder grades are rarer.
  const maxAttempts = opts.maxAttempts ?? (opts.mode === 'auto' ? 200 : 6);
  let best: { result: GenResult & { ok: true }; score: number } | null = null;
  // Past this point with nothing usable, expert generation stops being picky.
  const late = Date.now() + (deadline - Date.now()) * 0.6;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (Date.now() > deadline && attempt > 0) break;
    const drawn = drawLayout(W, H, cells, rng, opts);
    if (!drawn) continue;
    const { doms, values, partner } = drawn;

    const groups =
      opts.mode === 'auto'
        ? growRegions(W, H, cells, rng, opts.difficulty).filter((g) => !g.blank)
        : layout.regions.map((r) => ({ cells: r.cells.map((c) => toIdx(c, W)), id: r.id, color: r.color }));
    const regs: EReg[] = groups.map((g) => ({
      id: 'id' in g ? g.id : newId(),
      color: 'color' in g ? g.color : 0,
      cells: g.cells,
      constraint: deriveConstraint(g.cells, values, W, opts.difficulty, rng, opts.maxPip, opts.extras),
    }));

    const tray = trayTypes(doms);
    const res = opts.requireUnique
      ? uniquify(W, H, cells, regs, values, tray, opts.maxPip, opts.mode === 'auto', rng, opts.extras, deadline, opts.difficulty !== 'expert' || attempt % 2 === 1 || (!best && Date.now() > late))
      : solve(problem(W, H, cells, regs, tray.types, tray.counts, opts.maxPip), { limit: 2, nodeLimit: NODE_LIMIT });
    if (opts.requireUnique && (res.aborted || res.solutions.length !== 1)) continue;
    // Rachel: loosen every rule the puzzle doesn't strictly need.
    if (opts.mode === 'auto' && opts.difficulty === 'rachel') loosen(W, H, cells, regs, tray, opts.maxPip, rng, deadline);
    let stats = statsFrom(res, W, H, cells, regs, doms);
    // Too hard for the target: add clues where the logic solver got stuck.
    if (stats.solutions === 1 && DIFFICULTIES.indexOf(stats.rating) > target)
    {
      const eased = ease(W, H, cells, regs, values, doms, opts.difficulty, deadline);
      stats = { ...stats, rating: eased.grade, entryPoints: eased.entryPoints };
    }
    if (stats.solutions === 1 && !opts.tightLimits && regs.some((r) => r.constraint.kind === 'sum' && r.constraint.op !== '=')) {
      widenLimits(W, H, cells, regs, doms, opts.maxPip, Math.max(target, DIFFICULTIES.indexOf(stats.rating)), rng);
      const graded = gradeRegions(W, H, cells, regs, doms);
      stats = { ...stats, rating: graded.grade, entryPoints: graded.entryPoints };
    }

    const solution = placementsFrom(W, cells, values, partner);
    const result = {
      ok: true as const,
      regions: opts.mode === 'auto' ? toRegions(W, regs) : toRegionsKeepColors(W, regs, layout.regions),
      dominoes: trayFrom(solution, rng),
      solution,
      stats,
    };
    // Distance to the target grade; when equally far, a harder puzzle wins.
    const got = DIFFICULTIES.indexOf(stats.rating);
    // Expert/Rachel: among equally hard puzzles, prefer fewer single-cell regions
    // (free answers); Rachel also prefers fewer places to start.
    const singles = regs.filter((r) => r.cells.length === 1).length / Math.max(1, regs.length);
    const entries = stats.entryPoints ?? 0;
    const rachel = opts.difficulty === 'rachel';
    const penalty = isTop(opts.difficulty) ? 0.4 * singles + (rachel ? 0.05 * Math.min(8, Math.max(0, entries - 2)) : 0) : 0;
    const score = Math.abs(got - target) + (got < target ? 0.5 : 0) + (stats.aborted ? 1 : 0) + penalty;
    if (!best || score < best.score) best = { result, score };
    const goodEnough = isTop(opts.difficulty) && got === target && singles <= 0.3 && (!rachel || entries <= 3);
    // Without a deadline (deterministic mode) there's no time to fill: take the first match.
    if (opts.mode !== 'auto' || score === 0 || goodEnough || (opts.deterministic && got === target)) break;
  }

  if (best) return best.result;
  return {
    ok: false,
    error: opts.requireUnique
      ? 'Could not make a puzzle with a unique solution for these regions. Try smaller regions, or turn off "unique solution".'
      : 'Could not generate a puzzle for this board.',
  };
}

function toRegionsKeepColors(W: number, regs: EReg[], original: Region[]): Region[] {
  const known = new Set(original.map((r) => r.id));
  const out = regs.map((r) => ({
    id: r.id,
    color: r.color,
    constraint: r.constraint,
    cells: r.cells.map((c) => fromIdx(c, W)),
  }));
  // Regions the uniqueness step added get colours; the author's keep theirs.
  if (out.every((r) => known.has(r.id))) return out;
  const recoloured = assignColors(out);
  return out.map((r, i) => (known.has(r.id) ? r : recoloured[i]));
}

/** Manual mode: regions and constraints are fixed, search for a fitting domino set. */
export function findDominoes(layout: Layout, opts: GenOptions): GenResult {
  const rng = mulberry32(opts.seed ?? randomSeed());
  const { width: W, height: H } = layout;
  const cells = layout.cells.map((c) => toIdx(c, W));
  const regs: EReg[] = layout.regions.map((r) => ({
    id: r.id,
    color: r.color,
    constraint: r.constraint,
    cells: r.cells.map((c) => toIdx(c, W)),
  }));
  const types = fullSet(opts.maxPip) as [number, number][];
  const counts = types.map(() => (opts.allowDuplicates ? cells.length / 2 : 1));

  let fallback: GenResult | null = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const found = solve(problem(W, H, cells, regs, types, counts, opts.maxPip), { limit: 1, rng, nodeLimit: 3_000_000 });
    if (!found.solutions.length) {
      return {
        ok: false,
        error: found.aborted
          ? 'The search timed out. The constraints may be too tight or contradictory; try loosening some.'
          : 'No set of dominoes satisfies these constraints.',
      };
    }
    const sol = found.solutions[0];
    const solution = placementsFrom(W, cells, sol.values, sol.partner);
    const dominoes = trayFrom(solution, rng);
    const tray = trayTypes(dominoes);
    const check = solve(problem(W, H, cells, regs, tray.types, tray.counts, opts.maxPip), { limit: 2, nodeLimit: NODE_LIMIT });
    const result: GenResult = { ok: true, regions: layout.regions, dominoes, solution, stats: statsFrom(check, W, H, cells, regs, dominoes) };
    if (!opts.requireUnique || check.solutions.length === 1) return result;
    fallback ??= result;
  }
  return fallback!;
}

/** Counts solutions for an existing puzzle (used by the editor's Verify button). */
export function verify(layout: Layout, dominoes: Domino[], maxPip: number): GenResult {
  const W = layout.width;
  const cells = layout.cells.map((c) => toIdx(c, W));
  const regs: EReg[] = layout.regions.map((r) => ({ ...r, cells: r.cells.map((c) => toIdx(c, W)) }));
  const tray = trayTypes(dominoes);
  const res = solve(problem(W, layout.height, cells, regs, tray.types, tray.counts, maxPip), { limit: 2, nodeLimit: NODE_LIMIT });
  const first = res.solutions[0];
  return {
    ok: true,
    regions: layout.regions,
    dominoes,
    solution: first ? placementsFrom(W, cells, first.values, first.partner) : [],
    stats: statsFrom(res, W, layout.height, cells, regs, dominoes),
  };
}

/** Attempts per board in deterministic mode (instead of a time budget). */
const FIXED_ATTEMPTS: Record<Difficulty, number> = { easy: 12, medium: 16, hard: 30, expert: 40, rachel: 40 };

const QUICK_SIZE: Record<Difficulty, [number, number]> = {
  easy: [8, 12],
  medium: [12, 18],
  hard: [16, 24],
  expert: [22, 30],
  rachel: [24, 32],
};

/** A random board shape plus a fully generated puzzle. */
export function quickPuzzle(opts: Omit<GenOptions, 'mode'>) {
  const rng = mulberry32(opts.seed ?? randomSeed());
  const start = Date.now();
  const budget = budgetFor(opts.difficulty) * (isTop(opts.difficulty) ? 1 : 1.5);
  // Top levels are rare on big boards: if time runs short, fall back to easier settings on
  // smaller boards so the button always returns a puzzle (labelled with its real grade).
  // Each step gets its own slice of the budget: a step that starts out of time can't succeed.
  const plan: [Difficulty, number][] =
    opts.difficulty === 'rachel'
      ? [['rachel', 0.85], ['hard', 0.97], ['medium', 1]]
      : opts.difficulty === 'expert'
        ? [['expert', 0.7], ['hard', 0.9], ['medium', 1]]
        : [[opts.difficulty, 0.8], ['medium', 1]];
  // Deterministic mode never looks at the clock: no deadline, a fixed number of attempts.
  const fixed = !!opts.deterministic;
  // generate() hands back its closest attempt even when it misses the grade (a "Rachel"
  // that grades medium). Only take a puzzle at the step's level or above; keep the
  // closest miss in case no step gets there.
  const want = DIFFICULTIES.indexOf(opts.difficulty);
  let fallback: (ReturnType<typeof randomShape> & GenResult & { ok: true }) | null = null;
  const gap = (r: { stats: { rating: Difficulty } }) => Math.abs(DIFFICULTIES.indexOf(r.stats.rating) - want);
  for (const [difficulty, share] of plan) {
    const [lo, hi] = QUICK_SIZE[difficulty];
    const n = randInt(rng, lo / 2, hi / 2) * 2;
    const deadline = fixed ? Infinity : start + budget * share;
    const maxAttempts = fixed ? FIXED_ATTEMPTS[difficulty] : undefined;
    for (let i = 0; i < 5 && (i === 0 || Date.now() < deadline); i++) {
      const shape = randomShape(8, 8, n, rng);
      const res = generate(
        { ...shape, regions: [] },
        { ...opts, difficulty, mode: 'auto', maxAttempts, seed: (rng() * 2 ** 32) >>> 0 },
        deadline,
      );
      if (!res.ok) continue;
      if (DIFFICULTIES.indexOf(res.stats.rating) >= DIFFICULTIES.indexOf(difficulty)) return { ...shape, ...res };
      if (!fallback || gap(res) < gap(fallback)) fallback = { ...shape, ...res };
    }
  }
  if (fallback) return fallback;
  // Last resort (a slow device, or a busy one): a small easy board without a time limit,
  // which takes milliseconds, so the button never comes back empty.
  for (let i = 0; i < 5; i++) {
    const shape = randomShape(8, 8, 10, rng);
    const res = generate(
      { ...shape, regions: [] },
      { ...opts, difficulty: 'easy', mode: 'auto', maxAttempts: fixed ? FIXED_ATTEMPTS.easy : undefined, seed: (rng() * 2 ** 32) >>> 0 },
      Infinity,
    );
    if (res.ok) return { ...shape, ...res };
  }
  return { ok: false as const, error: 'Could not generate a puzzle, please try again.' };
}
