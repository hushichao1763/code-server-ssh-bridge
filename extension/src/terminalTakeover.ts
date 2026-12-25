import * as vscode from 'vscode';
import { t } from './i18n';

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

/**
 * Takes over code-server's integrated terminal with a remote SSH PTY:
 * auto-connects on startup, closes pre-existing local terminals, and keeps
 * newly opened local terminals from replacing the remote shell.
 */
export class TerminalTakeover implements vscode.Disposable {
  private remoteTerminal: vscode.Terminal | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private hostName: string | undefined;

  constructor(
    private readonly openRemoteTerminal: (host?: string, cwd?: string) => Promise<vscode.Terminal>,
  ) {}

  private get autoEnabled(): boolean {
    return vscode.workspace.getConfiguration('sshBridge').get<boolean>('terminal.autoTakeover', true);
  }

  private get takeoverNew(): boolean {
    return vscode.workspace.getConfiguration('sshBridge').get<boolean>('terminal.takeoverNewTerminals', true);
  }

  private isBridgeTerminal(term: vscode.Terminal): boolean {
    return term === this.remoteTerminal || term.name.startsWith('SSH: ');
  }

  installListeners(): void {
    this.disposables.push(
      vscode.window.onDidOpenTerminal((term) => {
        if (!this.autoEnabled || !this.takeoverNew || this.isBridgeTerminal(term)) {
          return;
        }
        setTimeout(() => {
          if (!term.exitStatus) {
            term.dispose();
          }
          this.remoteTerminal?.show();
        }, 40);
      }),
      vscode.window.onDidCloseTerminal((term) => {
        if (term === this.remoteTerminal) {
          this.remoteTerminal = undefined;
        }
      }),
    );
  }

  async takeOver(host?: string, cwd?: string): Promise<vscode.Terminal> {
    const term = await this.openRemoteTerminal(host, cwd);
    this.remoteTerminal = term;
    this.hostName = host;
    for (const existing of vscode.window.terminals) {
      if (existing !== term && !this.isBridgeTerminal(existing)) {
        existing.dispose();
      }
    }
    term.show();
    return term;
  }

  changeDirectory(cwd: string): void {
    if (this.remoteTerminal && this.remoteTerminal.exitStatus === undefined) {
      this.remoteTerminal.sendText(`cd ${shellQuote(cwd)}`, true);
    }
  }

  get currentHost(): string | undefined {
    return this.hostName;
  }

  get isActive(): boolean {
    return this.remoteTerminal !== undefined && this.remoteTerminal.exitStatus === undefined;
  }

  dispose(): void {
    for (const sub of this.disposables) {
      sub.dispose();
    }
  }
}

export function takeoverErrorMessage(err: unknown): string {
  return t('Terminal takeover failed: {0}', err instanceof Error ? err.message : String(err));
}
