import { describe, expect, it } from 'vitest';
import { quickPuzzle } from '../engine/generator';
import { GENERATOR_VERSION } from '../engine/version';
import { canShareSeed, decodeSeed, encodeSeed, fingerprint, randomPuzzle, seedOptions } from './seedLink';
import type { SeedOrigin } from './types';

const recipe = { v: GENERATOR_VERSION, level: 'hard' as const, seed: 3_000_000_123, extras: true };

describe('seed links', () => {
  it('round-trip, and stay short', () => {
    const o: SeedOrigin = { ...recipe, fp: 'abc12' };
    const code = encodeSeed(o);
    expect(code).toBe('4.hc.1dm4ewr.abc12');
    expect(decodeSeed(code)).toEqual(o);
  });

  it('reject broken codes', () => {
    for (const bad of ['', '1.h.zz', '1.q.abc.def', 'x.h.abc.def', '1.h.zzzzzzz.abc', '1.h.abc.def.ghi']) expect(decodeSeed(bad)).toBeNull();
  });

  it('regenerate into the same puzzle', () => {
    const make = () => {
      const q = quickPuzzle(seedOptions(recipe));
      if (!q.ok) throw new Error(q.error);
      return randomPuzzle(q, recipe);
    };
    const sent = make();
    const link = decodeSeed(encodeSeed(sent.origin!))!;
    const received = make();
    expect(received.origin!.fp).toBe(link.fp);
    expect(received.id).toBe(sent.id);
  }, 60_000);

  it('are only offered while the puzzle is unchanged', () => {
    const q = quickPuzzle(seedOptions({ ...recipe, level: 'easy' }));
    if (!q.ok) throw new Error(q.error);
    const p = randomPuzzle(q, { ...recipe, level: 'easy' });
    expect(canShareSeed(p, GENERATOR_VERSION)).toBe(true);
    expect(canShareSeed(p, GENERATOR_VERSION + 1)).toBe(false);
    expect(canShareSeed({ ...p, dominoes: p.dominoes.slice(1) }, GENERATOR_VERSION)).toBe(false);
    expect(canShareSeed({ ...p, origin: undefined }, GENERATOR_VERSION)).toBe(false);
  });

  it.each([
    ['easy', false, '1dhj6pm'],
    ['medium', false, '1yf7lde'],
    ['hard', false, '5k6cj4'],
    ['expert', false, 'tx2867'],
    ['medium', true, '1extq1v'],
  ] as const)('version 2 links still open: %s (extras %s)', (level, extras, fp) => {
    const q = quickPuzzle(seedOptions({ v: 2, level, seed: 42, extras }));
    expect(q.ok && fingerprint(q)).toBe(fp);
  }, 60_000);

  it.each([
    ['easy', 42, false, '1yw4bpv'],
    ['medium', 22, false, '4a4og3'],
    ['medium', 42, false, 'iq0byc'],
    ['hard', 42, false, '170lxme'],
    ['medium', 42, true, '18ic24g'],
  ] as const)('version 3 links still open: %s from seed %i (extras %s)', (level, seed, extras, fp) => {
    const q = quickPuzzle(seedOptions({ v: 3, level, seed, extras }));
    expect(q.ok && fingerprint(q)).toBe(fp);
  }, 60_000);

  // Old seed links must keep opening the same puzzle. If this fails, the generator now makes
  // different puzzles from the same seed: bump GENERATOR_VERSION (src/engine/version.ts) and
  // update these values.
  it.each([
    ['easy', 42, false, '1p7r5y2'],
    ['medium', 22, false, 'bshw0z'], // has a "<" or ">" rule
    ['medium', 42, false, 'iq0byc'],
    ['hard', 42, false, '170lxme'],
    ['expert', 42, false, 'm5hfg2'],
    ['medium', 42, true, '18ic24g'],
  ] as const)(`version ${GENERATOR_VERSION}: %s from seed %i (extras %s) is unchanged`, (level, seed, extras, fp) => {
    expect(GENERATOR_VERSION).toBe(4);
    const q = quickPuzzle(seedOptions({ v: GENERATOR_VERSION, level, seed, extras }));
    expect(q.ok && fingerprint(q)).toBe(fp);
  }, 60_000);
});
