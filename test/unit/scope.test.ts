import { describe, expect, it } from 'vitest';

import { serializeScope, startupAction, type Scope } from '../../src/core';

const scope = (overrides: Partial<Scope> = {}): Scope => ({
  exclude: ['**/node_modules/**'],
  respectGitIgnore: true,
  git: true,
  ...overrides,
});

describe('startupAction', () => {
  it('reconciles when nothing changed', () => {
    expect(startupAction(serializeScope(scope()), scope())).toBe('reconcile');
  });

  it('rescopes when there is no stored scope or it is unreadable', () => {
    expect(startupAction(undefined, scope())).toBe('rescope');
    expect(startupAction('not json', scope())).toBe('rescope');
    expect(startupAction('"a string"', scope())).toBe('rescope');
    expect(startupAction('{"exclude":[1],"git":true}', scope())).toBe('rescope');
  });

  it('rescopes when a setting changed', () => {
    const stored = serializeScope(scope());
    expect(startupAction(stored, scope({ exclude: ['dist/**'] }))).toBe('rescope');
    expect(startupAction(stored, scope({ respectGitIgnore: false, git: false }))).toBe('rescope');
  });

  // Regression: opening a previously trusted folder before trusting it again
  // (or with git briefly unavailable) used to rescope, which hid every file
  // written while VS Code was closed.
  it('waits when .gitignore was applied last time but cannot be now', () => {
    expect(startupAction(serializeScope(scope()), scope({ git: false }))).toBe('defer');
  });

  it('reconciles when git becomes available, because the scan only gets stricter', () => {
    expect(startupAction(serializeScope(scope({ git: false })), scope())).toBe('reconcile');
  });

  describe('scopes stored before 1.0 (no respectGitIgnore field)', () => {
    const legacy = (git: boolean): string =>
      JSON.stringify({ exclude: ['**/node_modules/**'], git });

    it('reconciles when nothing changed', () => {
      expect(startupAction(legacy(true), scope())).toBe('reconcile');
      expect(startupAction(legacy(false), scope({ git: false }))).toBe('reconcile');
    });

    it('waits when git is missing but the setting is on', () => {
      expect(startupAction(legacy(true), scope({ git: false }))).toBe('defer');
    });

    it('rescopes when the setting was turned off', () => {
      expect(startupAction(legacy(true), scope({ respectGitIgnore: false, git: false }))).toBe(
        'rescope',
      );
    });
  });
});
