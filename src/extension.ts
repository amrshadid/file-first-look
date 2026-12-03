/**
 * Composition root (ADR 0001). This file only wires adapters to the core and
 * registers commands; all tracking rules live in `src/core`.
 */
import * as vscode from 'vscode';

import {
  createPathFilter,
  serializeScope,
  startupAction,
  Tracker,
  type PathFilter,
  type RelPath,
  type Scope,
  type TrackingState,
} from './core';
import { readSettings, SECTION } from './adapters/configuration';
import { ExplorerMark } from './adapters/explorerMark';
import { FileWatcher } from './adapters/fileWatcher';
import { GitIgnore } from './adapters/gitIgnore';
import { StateStore } from './adapters/stateStore';
import { relPathOf } from './adapters/uris';
import { UnopenedFilesView, OPEN_COMMAND } from './adapters/unopenedFilesView';
import { VisitTracker } from './adapters/visitTracker';
import { createScanner } from './adapters/workspaceScanner';

/**
 * Exposed for integration tests only. Not a supported public API; it may
 * change in any release.
 */
export interface TestApi {
  readonly state: () => TrackingState;
  readonly idle: () => Promise<void>;
  /** Stops tracking without the confirmation dialog. */
  readonly stop: () => Promise<void>;
  /** Headless test windows may never be OS-focused; this lets visits count anyway. */
  readonly setIgnoreWindowFocus: (ignore: boolean) => void;
  /** The Explorer badge for a path, as VS Code would receive it. */
  readonly badgeFor: (path: string) => string | undefined;
}

let store: StateStore | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<TestApi | undefined> {
  const log = vscode.window.createOutputChannel('File First Look', { log: true });
  context.subscriptions.push(log);

  const folder = singleLocalFolder();
  await setContext('fileFirstLook.supported', folder !== undefined);

  const view = new UnopenedFilesView(folder);
  context.subscriptions.push(view);
  if (folder === undefined) {
    log.info('Inactive: File First Look supports exactly one local workspace folder.');
    return undefined;
  }

  // --- Settings -----------------------------------------------------------------
  let settings = readSettings(folder);
  let filter: PathFilter = createPathFilter(settings.exclude);
  const getFilter = (): PathFilter => filter;

  // Git is never run in an untrusted workspace: a repository's config can make
  // git execute programs. Until the user trusts the folder, only the exclusion
  // list applies. `respectGitIgnore` decides whether a detected repo is used.
  let detectedGit: GitIgnore | undefined;
  const detectGit = async (): Promise<void> => {
    detectedGit = vscode.workspace.isTrusted
      ? await GitIgnore.detect(folder.uri.fsPath)
      : undefined;
    log.info(
      detectedGit
        ? 'Git repository detected: .gitignore rules apply (fileFirstLook.respectGitIgnore).'
        : vscode.workspace.isTrusted
          ? 'No git repository: using the exclusion list only.'
          : 'Untrusted workspace: git is not used; using the exclusion list only.',
    );
  };
  await detectGit();
  const getGit = (): GitIgnore | undefined => (settings.respectGitIgnore ? detectedGit : undefined);

  // --- Core ---------------------------------------------------------------------
  // `storageUri` is VS Code's private folder for this workspace; it always
  // exists when a folder is open.
  const storageDir = (context.storageUri ?? context.globalStorageUri).fsPath;
  store = new StateStore(storageDir, (error) => {
    log.error(`Could not save state: ${String(error)}`);
  });
  const loaded = await store.load();
  if (loaded.problem !== undefined) {
    log.warn(`Discarded stored state: ${loaded.problem}`);
  }

  const scan = createScanner(folder, getFilter, getGit);
  const tracker = new Tracker(loaded.state, {
    scan: async () => {
      const started = Date.now();
      const paths = await scan();
      log.info(`Scanned ${paths.length} eligible files in ${Date.now() - started} ms.`);
      return paths;
    },
    save: (state) => {
      store?.save(state);
    },
    now: () => Date.now(),
  });
  context.subscriptions.push({ dispose: () => void store?.flush() });

  const reportError = (error: unknown): void => {
    log.error(error instanceof Error ? error : String(error));
  };
  const dispatch = (event: Parameters<Tracker['dispatch']>[0]): void => {
    tracker.dispatch(event).catch(reportError);
  };

  // The scope a baseline was taken with. If the settings change, rescans must
  // use "scope changed" semantics (see `startupAction` in core).
  const currentScope = (): Scope => ({
    exclude: settings.exclude,
    respectGitIgnore: settings.respectGitIgnore,
    git: getGit() !== undefined,
  });
  const rememberScope = (): Promise<void> =>
    store?.writeScope(serializeScope(currentScope())) ?? Promise.resolve();
  // True while the startup catch-up waits for git (see the end of `activate`).
  let catchUpDeferred = false;
  const rescope = (): void => {
    catchUpDeferred = false;
    tracker.rescope().then(rememberScope).catch(reportError);
  };
  const reconcile = (): Promise<void> => {
    catchUpDeferred = false;
    return tracker.reconcile().then(rememberScope);
  };

  // --- Adapters -----------------------------------------------------------------
  // The watcher only runs while tracking, so an idle extension costs nothing.
  let watcher: FileWatcher | undefined;
  const ensureWatcher = (): void => {
    watcher ??= new FileWatcher(folder, getFilter, scan, getGit, {
      dispatch,
      ignoreRulesChanged: () => {
        log.info('Ignore rules changed: rescanning scope.');
        rescope();
      },
      onError: reportError,
    });
  };
  const syncWatcher = (state: TrackingState): void => {
    if (state.tracking) {
      ensureWatcher();
    } else if (watcher !== undefined) {
      watcher.dispose();
      watcher = undefined;
    }
  };
  context.subscriptions.push({ dispose: () => watcher?.dispose() });

  const mark = new ExplorerMark(folder, settings.explorerBadges);
  context.subscriptions.push(mark);

  const render = (state: TrackingState): void => {
    view.update(state);
    mark.update(state);
    syncWatcher(state);
    void setContext('fileFirstLook.tracking', state.tracking);
  };
  context.subscriptions.push(tracker.onDidChange(render));
  render(tracker.state);

  let ignoreWindowFocus = false;
  const visits = new VisitTracker(
    folder,
    getFilter,
    () => settings.minimumViewTime,
    (path) => {
      dispatch({ type: 'visited', path });
    },
    () => ignoreWindowFocus || vscode.window.state.focused,
  );
  context.subscriptions.push(visits);

  // Renames done inside VS Code also surface as watcher delete + create. Moving
  // membership *before* the operation turns those events into no-ops, so an
  // opened file keeps its status when renamed. External moves remain delete + create.
  context.subscriptions.push(
    vscode.workspace.onWillRenameFiles((event) => {
      for (const { oldUri, newUri } of event.files) {
        const from = relPathOf(folder, oldUri);
        const to = relPathOf(folder, newUri);
        if (from === undefined) {
          continue;
        }
        if (to !== undefined && filter.isIncluded(to)) {
          dispatch({ type: 'renamed', from, to });
        } else {
          // Moved out of the folder or onto an excluded path: a row there could
          // never clear, because visits to excluded paths are ignored.
          dispatch({ type: 'deleted', paths: [from] });
        }
      }
    }),
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration(SECTION, folder.uri)) {
        return;
      }
      const previous = settings;
      settings = readSettings(folder);
      const excludeChanged = JSON.stringify(previous.exclude) !== JSON.stringify(settings.exclude);
      if (excludeChanged || previous.respectGitIgnore !== settings.respectGitIgnore) {
        filter = createPathFilter(settings.exclude);
        log.info('Exclusion settings changed: rescanning scope.');
        rescope();
      }
      mark.setEnabled(settings.explorerBadges);
      visits.evaluate();
    }),
  );

  context.subscriptions.push(
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      // Now that git may run, the scan only gets stricter: a reconcile drops
      // rows for ignored files and still lists files added while VS Code was
      // closed (a rescope would hide those).
      detectGit()
        .then(() => (tracker.state.tracking ? reconcile() : undefined))
        .catch(reportError);
    }),
  );

  registerCommands(context, folder, tracker, reportError, {
    // Watch *before* the baseline scan: events during the scan queue behind it,
    // so files created while a large repository is being scanned aren't missed.
    beforeStart: ensureWatcher,
    afterStart: rememberScope,
    onStartFailed: (error) => {
      reportError(error);
      syncWatcher(tracker.state); // Don't leave a watcher running for nothing.
      void vscode.window
        .showErrorMessage('File First Look could not start tracking.', 'Show Log')
        .then((choice) => {
          if (choice !== undefined) {
            log.show();
          }
        });
    },
    refresh: async () => {
      if (catchUpDeferred) {
        await detectGit();
        if (getGit() === undefined) {
          // Asked for explicitly, so accept the looser scope. A reconcile
          // would list every file .gitignore used to hide.
          log.info('Git is still unavailable: rescanning without .gitignore rules.');
          catchUpDeferred = false;
          await tracker.rescope().then(rememberScope);
          return;
        }
      }
      await reconcile();
    },
  });

  // Catch files added while VS Code was closed.
  if (tracker.state.tracking) {
    switch (startupAction(await store.readScope(), currentScope())) {
      case 'reconcile':
        reconcile().catch(reportError);
        break;
      case 'rescope':
        log.info('Exclusion settings changed since last session: rescanning scope.');
        rescope();
        break;
      case 'defer':
        catchUpDeferred = true;
        log.info(
          '.gitignore rules applied last session but cannot be applied now (untrusted workspace or git unavailable). ' +
            'Files added while VS Code was closed will be listed once they can.',
        );
        break;
    }
  }

  const api: TestApi = {
    state: () => tracker.state,
    idle: () => tracker.idle(),
    stop: () => tracker.stop(),
    setIgnoreWindowFocus: (ignore) => {
      ignoreWindowFocus = ignore;
      visits.evaluate();
    },
    badgeFor: (path) => mark.provideFileDecoration(vscode.Uri.joinPath(folder.uri, path))?.badge,
  };
  // Only the test runner gets the hooks; for users they would be a hidden API.
  return context.extensionMode === vscode.ExtensionMode.Test ? api : undefined;
}

export async function deactivate(): Promise<void> {
  // Make sure the last debounced write lands before the extension host exits.
  await store?.flush();
}

interface CommandHooks {
  readonly beforeStart: () => void;
  readonly afterStart: () => Promise<void>;
  readonly onStartFailed: (error: unknown) => void;
  readonly refresh: () => Promise<void>;
}

function registerCommands(
  context: vscode.ExtensionContext,
  folder: vscode.WorkspaceFolder,
  tracker: Tracker,
  reportError: (error: unknown) => void,
  hooks: CommandHooks,
): void {
  const withProgress = (title: string, task: () => Promise<void>): Thenable<void> =>
    vscode.window.withProgress(
      { location: { viewId: 'fileFirstLook.unopenedFiles' }, title },
      task,
    );

  const register = (id: string, handler: (...args: never[]) => unknown): void => {
    context.subscriptions.push(vscode.commands.registerCommand(id, handler));
  };

  register('fileFirstLook.startTracking', async () => {
    if (
      tracker.state.tracking &&
      !(await confirm('Restart tracking? The current list will be cleared.', 'Restart'))
    ) {
      return;
    }
    hooks.beforeStart();
    await withProgress('Taking baseline…', async () => {
      await tracker.start();
      await hooks.afterStart();
    }).then(undefined, hooks.onStartFailed);
  });

  register('fileFirstLook.stopTracking', async () => {
    if (await confirm('Stop tracking and clear the Unopened Files list?', 'Stop Tracking')) {
      await tracker.stop();
    }
  });

  register('fileFirstLook.refresh', async () => {
    await withProgress('Refreshing…', hooks.refresh).then(undefined, reportError);
  });

  register(OPEN_COMMAND, async (rel: RelPath) => {
    // `vscode.open` picks the right editor for any file type (text, image, notebook).
    await vscode.commands.executeCommand('vscode.open', vscode.Uri.joinPath(folder.uri, rel));
  });

  register('fileFirstLook.markOpened', async (rel: RelPath) => {
    await tracker.dispatch({ type: 'markedOpened', paths: [rel] });
  });

  register('fileFirstLook.markAllOpened', async () => {
    const paths = [...tracker.state.pending];
    if (paths.length === 0) {
      return;
    }
    const noun = paths.length === 1 ? 'file' : 'files';
    if (
      await confirm(`Mark ${paths.length} ${noun} as opened without looking at them?`, 'Mark All')
    ) {
      await tracker.dispatch({ type: 'markedOpened', paths });
    }
  });
}

/** First release: exactly one local folder. Multi-root is planned post-pilot. */
function singleLocalFolder(): vscode.WorkspaceFolder | undefined {
  const folders = vscode.workspace.workspaceFolders;
  const only = folders?.length === 1 ? folders[0] : undefined;
  return only?.uri.scheme === 'file' ? only : undefined;
}

async function confirm(message: string, action: string): Promise<boolean> {
  return (await vscode.window.showWarningMessage(message, { modal: true }, action)) === action;
}

function setContext(key: string, value: boolean): Thenable<unknown> {
  return vscode.commands.executeCommand('setContext', key, value);
}
