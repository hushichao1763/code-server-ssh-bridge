import * as vscode from 'vscode';
import { SshConnection, SshConnectionManager } from './connection';
import { t } from './i18n';
import { SshConnectionConfig } from './types';

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

/**
 * Connection-state-driven terminal mode for code-server:
 * - No active SSH connection (local mode): native code-server terminals are untouched.
 * - Active SSH connection (remote mode): closes local terminals on takeover and
 *   redirects newly opened terminals to NEW remote SSH terminal windows instead of
 *   disposing them and refocusing an old one.
 * - Explicit local terminal command can bypass the redirection once.
 */
export class TerminalTakeover implements vscode.Disposable {
  private primaryRemote: vscode.Terminal | undefined;
  private readonly remoteTerminals = new Set<vscode.Terminal>();
  private readonly disposables: vscode.Disposable[] = [];
  private hostName: string | undefined;
  private hadConnection = false;
  private takeoverPending: Promise<vscode.Terminal> | undefined;
  private allowNextLocal = false;
  private allowLocalTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly openRemoteTerminal: (host?: string, cwd?: string) => Promise<vscode.Terminal>,
    private readonly manager: SshConnectionManager,
  ) {}

  private get autoEnabled(): boolean {
    return vscode.workspace.getConfiguration('sshBridge').get<boolean>('terminal.autoTakeover', true);
  }

  private get takeoverNew(): boolean {
    return vscode.workspace.getConfiguration('sshBridge').get<boolean>('terminal.takeoverNewTerminals', true);
  }

  private get preferredHost(): string | undefined {
    const configs = vscode.workspace.getConfiguration('sshBridge');
    return (
      configs.get<string>('defaultHost', '') ||
      configs.get<SshConnectionConfig[]>('connections', [])[0]?.name
    );
  }

  /** Active SSH connection: preferred default host first, then any connected host. */
  get activeConnection(): SshConnection | undefined {
    const preferred = this.preferredHost;
    if (preferred && this.manager.has(preferred)) {
      const conn = this.manager.get(preferred);
      if (conn.isConnected) {
        return conn;
      }
    }
    return this.manager.list().find((conn) => conn.isConnected);
  }

  get isRemoteMode(): boolean {
    return this.activeConnection !== undefined;
  }

  private isBridgeTerminal(term: vscode.Terminal): boolean {
    return this.remoteTerminals.has(term) || term.name.startsWith('SSH: ');
  }

  private trackRemote(term: vscode.Terminal): void {
    this.remoteTerminals.add(term);
    this.primaryRemote = term;
  }

  installListeners(): void {
    this.disposables.push(
      this.manager.onDidChangeConnections(() => {
        const conn = this.activeConnection;
        if (!conn) {
          this.hadConnection = false;
          this.hostName = undefined;
          return;
        }
        const becameConnected = !this.hadConnection;
        this.hadConnection = true;
        if (becameConnected && this.autoEnabled && !this.primaryRemote && !this.takeoverPending) {
          void this.takeOver(conn.config.name).catch(() => undefined);
        }
      }),
      vscode.window.onDidOpenTerminal((term) => {
        if (!this.takeoverNew || this.isBridgeTerminal(term)) {
          return;
        }
        if (this.allowNextLocal) {
          this.allowNextLocal = false;
          if (this.allowLocalTimer) {
            clearTimeout(this.allowLocalTimer);
            this.allowLocalTimer = undefined;
          }
          return;
        }
        const conn = this.activeConnection;
        if (!conn) {
          return;
        }
        // Remote mode: open a brand-new remote terminal window rather than
        // killing the local terminal and refocusing the previous remote one.
        setTimeout(() => {
          if (!term.exitStatus) {
            term.dispose();
          }
          void this.openRemoteTerminal(conn.config.name)
            .then((remote) => {
              this.trackRemote(remote);
              remote.show();
            })
            .catch(() => {
              this.primaryRemote?.show();
            });
        }, 40);
      }),
      vscode.window.onDidCloseTerminal((term) => {
        this.remoteTerminals.delete(term);
        if (term === this.primaryRemote) {
          this.primaryRemote = undefined;
        }
      }),
    );
  }

  /** Bypass the remote-mode redirection for the next explicitly opened local terminal. */
  allowLocalTerminal(): void {
    this.allowNextLocal = true;
    if (this.allowLocalTimer) {
      clearTimeout(this.allowLocalTimer);
    }
    this.allowLocalTimer = setTimeout(() => {
      this.allowNextLocal = false;
      this.allowLocalTimer = undefined;
    }, 3000);
  }

  async takeOver(host?: string, cwd?: string): Promise<vscode.Terminal> {
    if (this.takeoverPending) {
      return this.takeoverPending;
    }
    const task = this.doTakeOver(host, cwd).finally(() => {
      this.takeoverPending = undefined;
    });
    this.takeoverPending = task;
    return task;
  }

  private async doTakeOver(host?: string, cwd?: string): Promise<vscode.Terminal> {
    const conn = this.activeConnection;
    const targetHost = host ?? conn?.config.name ?? this.preferredHost;
    let term = this.primaryRemote;
    if (!term || term.exitStatus !== undefined) {
      term = await this.openRemoteTerminal(targetHost, cwd);
      this.trackRemote(term);
    } else if (cwd) {
      term.sendText(`cd ${shellQuote(cwd)}`, true);
    }
    this.hostName = targetHost;
    for (const existing of vscode.window.terminals) {
      if (existing !== term && !this.isBridgeTerminal(existing)) {
        existing.dispose();
      }
    }
    term.show();
    return term;
  }

  changeDirectory(cwd: string): void {
    for (const term of this.remoteTerminals) {
      if (term.exitStatus === undefined) {
        term.sendText(`cd ${shellQuote(cwd)}`, true);
      }
    }
  }

  get currentHost(): string | undefined {
    return this.hostName;
  }

  get isActive(): boolean {
    return this.primaryRemote !== undefined && this.primaryRemote.exitStatus === undefined;
  }

  dispose(): void {
    if (this.allowLocalTimer) {
      clearTimeout(this.allowLocalTimer);
    }
    for (const sub of this.disposables) {
      sub.dispose();
    }
    this.remoteTerminals.clear();
    this.primaryRemote = undefined;
  }
}

export function takeoverErrorMessage(err: unknown): string {
  return t('Terminal takeover failed: {0}', err instanceof Error ? err.message : String(err));
}
