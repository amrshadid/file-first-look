import type { RelPath } from './paths';

/**
 * Paths that are in exactly one of the two sets: rows that appeared or went
 * away. Used to refresh only what changed. In a large repository, telling the
 * editor to redraw every pending path on each event would be wasted work.
 */
export function changedPaths(
  previous: ReadonlySet<RelPath>,
  next: ReadonlySet<RelPath>,
): RelPath[] {
  if (previous === next) {
    return []; // The reducer keeps a set's identity when it didn't change.
  }
  const changed: RelPath[] = [];
  for (const path of previous) {
    if (!next.has(path)) {
      changed.push(path);
    }
  }
  for (const path of next) {
    if (!previous.has(path)) {
      changed.push(path);
    }
  }
  return changed;
}
