import { describe, expect, it } from 'vitest';

import { changedPaths } from '../../src/core';

describe('changedPaths', () => {
  it('returns nothing for the same set', () => {
    const set = new Set(['a.ts']);
    expect(changedPaths(set, set)).toEqual([]);
  });

  it('returns added and removed paths, not unchanged ones', () => {
    const before = new Set(['keep.ts', 'gone.ts']);
    const after = new Set(['keep.ts', 'new.ts']);
    expect(changedPaths(before, after).sort()).toEqual(['gone.ts', 'new.ts']);
  });

  it('handles empty sets', () => {
    expect(changedPaths(new Set(), new Set(['a.ts']))).toEqual(['a.ts']);
    expect(changedPaths(new Set(['a.ts']), new Set())).toEqual(['a.ts']);
  });
});
