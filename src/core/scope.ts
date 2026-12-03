/**
 * What decides which files are eligible, recorded with the baseline so the
 * next session can tell whether the stored state still matches.
 */
export interface Scope {
  /** The `exclude` setting. */
  readonly exclude: readonly string[];
  /** The `respectGitIgnore` setting. */
  readonly respectGitIgnore: boolean;
  /** Whether `.gitignore` rules were actually applied (setting on, trusted, git found). */
  readonly git: boolean;
}

/**
 * What to do with stored tracking state when VS Code starts:
 *
 * - `reconcile`: rescan, and list files that appeared while VS Code was closed.
 * - `rescope`: the settings changed, so rescan without marking anything new.
 * - `defer`: `.gitignore` was applied last time but can't be right now (the
 *   workspace isn't trusted yet, or git isn't available). Wait until it can.
 */
export type StartupAction = 'reconcile' | 'rescope' | 'defer';

/** Encodes a scope for storage. */
export function serializeScope(scope: Scope): string {
  return JSON.stringify({
    exclude: scope.exclude,
    respectGitIgnore: scope.respectGitIgnore,
    git: scope.git,
  });
}

/**
 * Decides how to catch up at startup, given the stored scope (if any) and the
 * current one.
 *
 * Only a *settings* change justifies `rescope`, because a rescope can't tell
 * files written while VS Code was closed from old ones, and would hide them.
 * Git availability is not a setting. When git is newly available the scan
 * only gets stricter, which a reconcile handles (rows for ignored files are
 * dropped). When git is missing the scan gets looser, and a reconcile would
 * flood the list with ignored files, so the catch-up waits instead.
 */
export function startupAction(stored: string | undefined, current: Scope): StartupAction {
  const previous = parseScope(stored);
  if (previous === undefined) {
    return 'rescope';
  }
  if (!sameList(previous.exclude, current.exclude)) {
    return 'rescope';
  }
  // Scopes stored before 1.0 have no `respectGitIgnore`; their `git` flag
  // already covers it (see below).
  if (
    previous.respectGitIgnore !== undefined &&
    previous.respectGitIgnore !== current.respectGitIgnore
  ) {
    return 'rescope';
  }
  if (previous.git && !current.git) {
    // With the setting off, git is missing by choice: that is a settings change.
    return current.respectGitIgnore ? 'defer' : 'rescope';
  }
  return 'reconcile';
}

interface StoredScope {
  readonly exclude: readonly string[];
  readonly respectGitIgnore: boolean | undefined;
  readonly git: boolean;
}

function parseScope(raw: string | undefined): StoredScope | undefined {
  if (raw === undefined) {
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const { exclude, respectGitIgnore, git } = value as Record<string, unknown>;
  if (
    !Array.isArray(exclude) ||
    !exclude.every((glob): glob is string => typeof glob === 'string') ||
    typeof git !== 'boolean' ||
    (respectGitIgnore !== undefined && typeof respectGitIgnore !== 'boolean')
  ) {
    return undefined;
  }
  return { exclude, respectGitIgnore, git };
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, i) => item === b[i]);
}
