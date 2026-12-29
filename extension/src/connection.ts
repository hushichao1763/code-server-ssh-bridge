import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as ssh2 from 'ssh2';
import * as vscode from 'vscode';
import { ExecOptions, ExecResult, SshConnectionConfig } from './types';

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function expandHome(p: string): string {
  if (p === '~' || p.startsWith('~/')) {
    return path.join(os.homedir(), p.slice(1));
  }
  return p;
}

export class SshConnection implements vscode.Disposable {
  private client: ssh2.Client | null = null;
  private sftpPromise: Promise<ssh2.SFTPWrapper> | null = null;
  private connecting: Promise<void> | null = null;
  private ready = false;
  private readonly statusEmitter = new vscode.EventEmitter<boolean>();

  public readonly onDidChangeStatus = this.statusEmitter.event;

  constructor(
    public readonly config: SshConnectionConfig,
    private readonly onStatusChange?: (conn: SshConnection, connected: boolean) => void,
  ) {}

  get isConnected(): boolean {
    return this.ready;
  }

  get label(): string {
    return this.config.name;
  }

  private setReady(value: boolean): void {
    if (this.ready === value) {
      return;
    }
    this.ready = value;
    this.statusEmitter.fire(value);
    this.onStatusChange?.(this, value);
  }

  async connect(): Promise<void> {
    if (this.ready) {
      return;
    }
    if (this.connecting) {
      return this.connecting;
    }
    const pending = this.openClient();
    this.connecting = pending;
    try {
      await pending;
    } finally {
      if (this.connecting === pending) {
        this.connecting = null;
      }
    }
  }

  private openClient(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const client = new ssh2.Client();
      let settled = false;
      const fail = (err: Error) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      client.on('ready', () => {
        settled = true;
        this.client = client;
        this.setReady(true);
        resolve();
      });
      client.on('error', (err) => {
        this.sftpPromise = null;
        this.setReady(false);
        fail(err);
      });
      client.on('end', () => {
        this.sftpPromise = null;
        this.setReady(false);
      });
      client.on('close', () => {
        this.sftpPromise = null;
        this.setReady(false);
        if (this.client === client) {
          this.client = null;
        }
        fail(new Error(`SSH connection '${this.config.name}' closed`));
      });

      const auth: ssh2.ConnectConfig = {
        host: this.config.host,
        port: this.config.port ?? 22,
        username: this.config.username,
        readyTimeout: this.config.readyTimeout ?? 20000,
        keepaliveInterval: 15000,
        keepaliveCountMax: 3,
      };
      if (this.config.privateKeyPath) {
        auth.privateKey = fs.readFileSync(expandHome(this.config.privateKeyPath));
        if (this.config.passphrase) {
          auth.passphrase = this.config.passphrase;
        }
      }
      if (this.config.password) {
        auth.password = this.config.password;
      }
      if (!auth.password && !auth.privateKey) {
        fail(new Error(`No password or privateKeyPath configured for '${this.config.name}'`));
        return;
      }

      try {
        client.connect(auth);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async ensureConnected(): Promise<ssh2.Client> {
    await this.connect();
    if (!this.client) {
      throw new Error(`SSH connection '${this.config.name}' is not ready`);
    }
    return this.client;
  }

  async sftp(): Promise<ssh2.SFTPWrapper> {
    const client = await this.ensureConnected();
    if (!this.sftpPromise) {
      this.sftpPromise = new Promise<ssh2.SFTPWrapper>((resolve, reject) => {
        client.sftp((err, sftp) => {
          if (err) {
            reject(err);
          } else {
            resolve(sftp);
          }
        });
      }).catch((err) => {
        this.sftpPromise = null;
        throw err;
      });
    }
    return this.sftpPromise;
  }

  async exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    const client = await this.ensureConnected();
    let fullCommand = command;
    if (options.cwd) {
      fullCommand = `cd ${shellQuote(options.cwd)} && ${fullCommand}`;
    }
    if (options.env && Object.keys(options.env).length > 0) {
      const assignments = Object.entries(options.env)
        .map(([k, v]) => `${shellQuote(k)}=${shellQuote(v)}`)
        .join(' ');
      fullCommand = `env ${assignments} ${fullCommand}`;
    }

    return new Promise<ExecResult>((resolve, reject) => {
      client.exec(fullCommand, (err, stream) => {
        if (err) {
          reject(err);
          return;
        }
        let stdout = '';
        let stderr = '';
        let settled = false;
        const finish = (result: ExecResult) => {
          if (!settled) {
            settled = true;
            if (timer) {
              clearTimeout(timer);
            }
            resolve(result);
          }
        };
        const timer = options.timeout
          ? setTimeout(() => {
              stream.destroy();
              if (!settled) {
                settled = true;
                reject(new Error(`Remote command timed out after ${options.timeout}ms`));
              }
            }, options.timeout)
          : undefined;

        stream.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
        });
        stream.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });
        stream.on('error', (streamErr: Error) => {
          if (!settled) {
            settled = true;
            if (timer) {
              clearTimeout(timer);
            }
            reject(streamErr);
          }
        });
        stream.on('close', (code: number | null, signal?: string) => {
          finish({ stdout, stderr, code: code ?? -1, signal });
        });
      });
    });
  }

  async shell(options: {
    term?: string;
    cols?: number;
    rows?: number;
    env?: NodeJS.ProcessEnv;
  } = {}): Promise<ssh2.ClientChannel> {
    const client = await this.ensureConnected();
    return new Promise<ssh2.ClientChannel>((resolve, reject) => {
      client.shell(
        {
          term: options.term ?? 'xterm-256color',
          cols: options.cols ?? 80,
          rows: options.rows ?? 24,
        },
        { env: options.env },
        (err, stream) => {
          if (err) {
            reject(err);
          } else {
            resolve(stream);
          }
        },
      );
    });
  }

  async dispose(): Promise<void> {
    this.sftpPromise = null;
    const client = this.client;
    this.client = null;
    this.setReady(false);
    this.statusEmitter.dispose();
    if (client) {
      client.end();
      client.destroy();
    }
  }
}

export class SshConnectionManager implements vscode.Disposable {
  private readonly connections = new Map<string, SshConnection>();
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeConnections = this.changeEmitter.event;

  constructor() {
    this.reload();
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('sshBridge.connections')) {
        this.reload();
      }
    });
  }

  private reload(): void {
    const configured = vscode.workspace
      .getConfiguration('sshBridge')
      .get<SshConnectionConfig[]>('connections', []);
    const names = new Set<string>();
    for (const cfg of configured) {
      if (!cfg.name || !cfg.host || !cfg.username) {
        continue;
      }
      names.add(cfg.name);
      const existing = this.connections.get(cfg.name);
      if (existing) {
        // Recreate when auth/target changed so settings edits take effect.
        if (JSON.stringify(existing.config) !== JSON.stringify(cfg)) {
          void existing.dispose();
          this.connections.set(cfg.name, this.create(cfg));
        }
      } else {
        this.connections.set(cfg.name, this.create(cfg));
      }
    }
    for (const [name, conn] of Array.from(this.connections.entries())) {
      if (!names.has(name)) {
        void conn.dispose();
        this.connections.delete(name);
      }
    }
    this.changeEmitter.fire();
  }

  private create(cfg: SshConnectionConfig): SshConnection {
    return new SshConnection(cfg, () => this.changeEmitter.fire());
  }

  list(): SshConnection[] {
    return Array.from(this.connections.values());
  }

  get(name: string): SshConnection {
    const conn = this.connections.get(name);
    if (!conn) {
      throw new Error(`Unknown SSH host '${name}'. Configure sshBridge.connections or call connect(config).`);
    }
    return conn;
  }

  has(name: string): boolean {
    return this.connections.has(name);
  }

  register(cfg: SshConnectionConfig): SshConnection {
    const existing = this.connections.get(cfg.name);
    if (existing) {
      return existing;
    }
    const conn = this.create(cfg);
    this.connections.set(cfg.name, conn);
    this.changeEmitter.fire();
    return conn;
  }

  /** Disconnect and drop a host from the manager without waiting for config reload. */
  async remove(name: string): Promise<void> {
    const conn = this.connections.get(name);
    if (!conn) {
      return;
    }
    this.connections.delete(name);
    await conn.dispose();
    this.changeEmitter.fire();
  }

  /** Parse a shorthand like user@host:port or return a provided config object. */
  static resolveConfig(input: string | SshConnectionConfig): SshConnectionConfig {
    if (typeof input !== 'string') {
      if (!input.name || !input.host || !input.username) {
        throw new Error('SSH connection config requires name, host and username');
      }
      return input;
    }
    let rest = input.trim();
    let port = 22;
    const portMatch = rest.match(/:(\d+)$/);
    if (portMatch) {
      port = Number(portMatch[1]);
      rest = rest.slice(0, portMatch.index);
    }
    const at = rest.lastIndexOf('@');
    const username = at >= 0 ? rest.slice(0, at) : 'user';
    const host = at >= 0 ? rest.slice(at + 1) : rest;
    if (!host) {
      throw new Error(`Invalid SSH target '${input}'`);
    }
    return {
      name: `${username}@${host}:${port}`,
      host,
      port,
      username,
    };
  }

  dispose(): void {
    for (const conn of this.connections.values()) {
      void conn.dispose();
    }
    this.connections.clear();
    this.changeEmitter.dispose();
  }
}
