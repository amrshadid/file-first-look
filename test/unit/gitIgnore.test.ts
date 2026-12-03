import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { GitIgnore } from '../../src/adapters/gitIgnore';
import { toRelPath, type RelPath } from '../../src/core';

// Real git in a temp folder: the bugs here are about what git itself prints
// and how it fails, which a fake would only restate.

let root: string;
const savedEnv = { ...process.env };

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], {
    cwd,
    stdio: 'ignore',
  });
}

function write(rel: string, content = ''): void {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function rels(...paths: string[]): RelPath[] {
  return paths.map((p) => toRelPath(p));
}

beforeAll(() => {
  // Keep the developer's own git config (global excludes, hooks) out of the test.
  const emptyConfig = path.join(mkdtempSync(path.join(tmpdir(), 'ffl-cfg-')), 'gitconfig');
  writeFileSync(emptyConfig, '');
  process.env.GIT_CONFIG_GLOBAL = emptyConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';

  root = mkdtempSync(path.join(tmpdir(), 'ffl-git-'));
  git(root, 'init', '-q', '-b', 'main');
  write('.gitignore', '*.log\n');
  write('a.ts');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'init');

  // A repository committed inside the folder: git stores it as a gitlink,
  // exactly like a submodule.
  write('sub/inner.ts');
  git(path.join(root, 'sub'), 'init', '-q', '-b', 'main');
  git(path.join(root, 'sub'), 'add', '.');
  git(path.join(root, 'sub'), 'commit', '-q', '-m', 'inner');
  git(root, 'add', 'sub');
  git(root, 'commit', '-q', '-m', 'add sub');

  // An untracked repository inside the folder (a clone, a scratch checkout).
  write('nested/n.ts');
  git(path.join(root, 'nested'), 'init', '-q', '-b', 'main');

  // A linked worktree placed inside the folder.
  git(root, 'worktree', 'add', '-q', 'wt');
});

afterAll(() => {
  process.env = savedEnv;
  rmSync(root, { recursive: true, force: true });
});

describe('GitIgnore.listFiles', () => {
  it('lists only files of this repository, never nested repositories as rows', async () => {
    const gitIgnore = await GitIgnore.detect(root);
    expect(gitIgnore).toBeDefined();
    const listed = await gitIgnore!.listFiles();
    // `sub` is a gitlink and `nested/`, `wt/` are untracked repositories: none
    // of them is a file you could open, so a row for them would never clear.
    expect(listed.sort()).toEqual(['.gitignore', 'a.ts']);
  });

  it('lists files under a subfolder', async () => {
    write('src/b.ts');
    const gitIgnore = await GitIgnore.detect(root);
    expect(await gitIgnore!.listFiles(toRelPath('src'))).toEqual(['src/b.ts']);
  });
});

describe('GitIgnore.withoutIgnored', () => {
  it('drops ignored paths and paths inside nested repositories without failing', async () => {
    write('new.ts');
    write('debug.log');
    write('sub/more.ts');
    write('nested/more.ts');
    write('wt/more.ts');
    const gitIgnore = await GitIgnore.detect(root);
    // Before the fix, `sub/more.ts` made `check-ignore` exit 128 and the whole
    // batch failed, so the caller kept every path, ignored ones included.
    const kept = await gitIgnore!.withoutIgnored(
      rels('new.ts', 'debug.log', 'sub/more.ts', 'nested/more.ts', 'wt/more.ts', 'wt/.git'),
    );
    expect(kept).toEqual(['new.ts']);
  });

  it('returns an empty list for an empty batch', async () => {
    const gitIgnore = await GitIgnore.detect(root);
    expect(await gitIgnore!.withoutIgnored([])).toEqual([]);
  });
});
