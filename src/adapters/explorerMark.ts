import * as vscode from 'vscode';

import { changedPaths, type RelPath, type TrackingState } from '../core';
import { relPathOf } from './uris';

const NO_PATHS: ReadonlySet<RelPath> = new Set();

/**
 * Marks unopened files with a `●` badge wherever VS Code shows file
 * decorations: the Explorer, editor tabs and the Unopened Files view itself.
 * It answers "have I looked at this?" in place, without opening the view.
 *
 * Badge only, no color. A decoration color recolors the file name and could
 * hide git's own status colors, which people rely on more.
 *
 * @see https://code.visualstudio.com/api/references/vscode-api#FileDecorationProvider
 */
export class ExplorerMark implements vscode.FileDecorationProvider, vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<vscode.Uri[]>();
  readonly onDidChangeFileDecorations = this.changeEmitter.event;

  private pending: ReadonlySet<RelPath> = NO_PATHS;
  private readonly registration: vscode.Disposable;

  constructor(
    private readonly folder: vscode.WorkspaceFolder,
    private enabled: boolean,
  ) {
    this.registration = vscode.window.registerFileDecorationProvider(this);
  }

  /** Re-renders only the paths whose status changed. */
  update(state: TrackingState): void {
    const previous = this.pending;
    this.pending = state.pending;
    if (this.enabled) {
      this.fire(changedPaths(previous, this.pending));
    }
  }

  /** Follows the `fileFirstLook.explorerBadges` setting. */
  setEnabled(enabled: boolean): void {
    if (enabled !== this.enabled) {
      this.enabled = enabled;
      this.fire([...this.pending]);
    }
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (!this.enabled) {
      return undefined;
    }
    const rel = relPathOf(this.folder, uri);
    if (rel === undefined || !this.pending.has(rel)) {
      return undefined;
    }
    // `propagate` stays off: a badge on every parent folder would be noise.
    return new vscode.FileDecoration('●', 'Not opened yet');
  }

  dispose(): void {
    this.registration.dispose();
    this.changeEmitter.dispose();
  }

  private fire(paths: readonly RelPath[]): void {
    if (paths.length > 0) {
      this.changeEmitter.fire(paths.map((rel) => vscode.Uri.joinPath(this.folder.uri, rel)));
    }
  }
}
