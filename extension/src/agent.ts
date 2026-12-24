import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ssh2 from 'ssh2';
import * as vscode from 'vscode';
import { SshConnection } from './connection';
import { ensureRemoteDirectory, promisify } from './filesystem';
import { ExecOptions, ExecResult } from './types';

export interface AgentInstallInfo {
  version: string;
  kind: 'node' | 'shell';
  remotePath: string;
  installDir: string;
  uploaded: boolean;
  installedAt: number;
}

export interface AgentHello {
  agent: string;
  version: string;
  pid: number;
  cwd: string;
  platform: string;
  arch: string;
  home: string;
}

export interface AgentProbe {
  agent: string;
  version: string;
  platform: string;
  arch: string;
  hostname?: string;
  cwd: string;
  home?: string;
  path: string;
  tools: Record<string, string | null>;
  pid?: number;
  uptime?: number;
  totalMem?: number;
  freeMem?: number;
}

interface Pending {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
  stdout?: string;
  stderr?: string;
}

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function parseProbeJson(line: string): AgentProbe {
  const idx = line.indexOf(' ');
  return JSON.parse(idx >= 0 ? line.slice(idx + 1) : line);
}

export class RemoteAgent implements vscode.Disposable {
  private channel: ssh2.ClientChannel | null = null;
  private buffer = '';
  private seq = 0;
  private readonly pending = new Map<number, Pending>();
  private disposed = false;
  private listeners = new Map<string, Array<(data: any) => void>>();

  constructor(
    public readonly connection: SshConnection,
    public readonly info: AgentInstallInfo,
  ) {}

  public get isAlive(): boolean {
    return !!this.channel && !this.disposed;
  }

  static async install(
    connection: SshConnection,
    extensionPath: string,
    version: string,
  ): Promise<RemoteAgent> {
    const sftp = await connection.sftp();
    const home = await promisify<string>(sftp, 'realpath', '.');
    const configuredDir = vscode.workspace
      .getConfiguration('sshBridge')
      .get<string>('agent.installDir', '~/.vscode-server/bridge');
    const expanded = configuredDir === '~' || configuredDir.startsWith('~/')
      ? path.posix.join(home, configuredDir.slice(1))
      : configuredDir;
    const installDir = path.posix.join(expanded.replace(/\/$/, ''), version);

    const nodeCheck = await connection.exec('command -v node 2>/dev/null || true');
    const nodePath = nodeCheck.stdout.trim().split('\n')[0] || '';
    const kind: 'node' | 'shell' = nodePath ? 'node' : 'shell';
    const filename = kind === 'node' ? 'agent.js' : 'agent.sh';
    const localFile = path.join(extensionPath, 'dist', 'server', filename);
    if (!fs.existsSync(localFile)) {
      throw new Error(`Bundled agent not found in VSIX: ${localFile}`);
    }
    const localStat = fs.statSync(localFile);
    const remotePath = path.posix.join(installDir, filename);

    let uploaded = false;
    let needsUpload = true;
    try {
      const st = await promisify<ssh2.Stats>(sftp, 'stat', remotePath);
      needsUpload = (st.size ?? -1) !== localStat.size;
    } catch {
      needsUpload = true;
    }

    if (needsUpload) {
      await ensureRemoteDirectory(sftp, installDir);
      await uploadFile(sftp, localFile, remotePath);
      await promisify(sftp, 'chmod', remotePath, 0o755);
      await promisify(
        sftp,
        'writeFile',
        path.posix.join(installDir, 'manifest.json'),
        Buffer.from(JSON.stringify({
          version,
          kind,
          installedAt: Date.now(),
          source: 'vsix-offline',
        }, null, 2)),
      );
      uploaded = true;
    }

    const info: AgentInstallInfo = {
      version,
      kind,
      remotePath,
      installDir,
      uploaded,
      installedAt: Date.now(),
    };
    const agent = new RemoteAgent(connection, info);
    await agent.start(nodePath);
    return agent;
  }

  private async start(nodePath: string): Promise<void> {
    const client = await this.connection.ensureConnected();
    const command = this.info.kind === 'node'
      ? `exec ${shellQuote(nodePath)} ${shellQuote(this.info.remotePath)}`
      : `exec /bin/sh ${shellQuote(this.info.remotePath)}`;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error(`Remote agent did not become ready within 10s (${this.info.remotePath})`));
        }
      }, 10000);

      client.exec(command, (err, stream) => {
        if (err) {
          clearTimeout(timer);
          if (!settled) {
            settled = true;
            reject(err);
          }
          return;
        }
        this.channel = stream;
        stream.on('data', (buf: Buffer) => {
          this.consume(buf.toString('utf8'));
          if (!settled && this.looksReady(buf.toString('utf8'))) {
            settled = true;
            clearTimeout(timer);
            resolve();
          }
        });
        stream.stderr.on('data', (buf: Buffer) => {
          // Agent stderr is diagnostic only.
        });
        const closed = () => {
          clearTimeout(timer);
          this.failAll(new Error('Remote agent process exited'));
          if (!settled) {
            settled = true;
            reject(new Error('Remote agent process exited before ready'));
          }
        };
        stream.on('close', closed);
        stream.on('error', (e: Error) => {
          clearTimeout(timer);
          this.failAll(e);
          if (!settled) {
            settled = true;
            reject(e);
          }
        });
      });
    });
  }

  private looksReady(chunk: string): boolean {
    if (this.info.kind === 'node') {
      return chunk.includes('"event":"ready"');
    }
    return chunk.startsWith('READY ');
  }

  private consume(chunk: string): void {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (line) {
        this.handleLine(line);
      }
    }
  }

  private handleLine(line: string): void {
    if (this.info.kind === 'node') {
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.event === 'ready') {
        return;
      }
      const p = this.pending.get(msg.id);
      if (!p) {
        if (msg.event === 'change') {
          const cbs = this.listeners.get('change') || [];
          cbs.forEach((cb) => cb(msg.data));
        }
        return;
      }
      if (msg.event === 'stdout') {
        p.stdout = (p.stdout || '') + msg.data;
        return;
      }
      if (msg.event === 'stderr') {
        p.stderr = (p.stderr || '') + msg.data;
        return;
      }
      if (p.timer) clearTimeout(p.timer);
      this.pending.delete(msg.id);
      if (msg.ok) {
        p.resolve({ stdout: p.stdout || '', stderr: p.stderr || '', data: msg.data });
      } else {
        p.reject(new Error(msg.error || 'Remote agent error'));
      }
      return;
    }

    // Shell agent protocol
    if (line.startsWith('READY ')) {
      return;
    }
    if (line.startsWith('PONG ')) {
      const cbs = this.listeners.get('__ping') || [];
      this.listeners.delete('__ping');
      cbs.forEach((cb) => cb(line));
      return;
    }
    if (line.startsWith('PROBE_JSON ')) {
      const p = this.pending.get(0);
      if (p) {
        if (p.timer) clearTimeout(p.timer);
        this.pending.delete(0);
        p.resolve(parseProbeJson(line));
      }
      return;
    }
    if (line.startsWith('RESULT ')) {
      const parts = line.split(' ');
      const code = Number(parts[1]);
      const stdout = Buffer.from(parts[2] || '', 'base64').toString('utf8');
      const stderr = Buffer.from(parts[3] || '', 'base64').toString('utf8');
      const p = this.pending.get(0);
      if (p) {
        if (p.timer) clearTimeout(p.timer);
        this.pending.delete(0);
        p.resolve({ stdout, stderr, data: { code } });
      }
    }
  }

  private nextRequest<T>(payload: string | Record<string, unknown>, timeoutMs = 60000): Promise<T> {
    if (!this.channel || this.disposed) {
      return Promise.reject(new Error('Remote agent is not running'));
    }
    return new Promise<T>((resolve, reject) => {
      const id = this.info.kind === 'node' ? ++this.seq : 0;
      const line = typeof payload === 'string'
        ? payload
        : JSON.stringify({ ...payload, id });
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Remote agent request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.channel!.write(line + '\n');
    });
  }

  private failAll(err: Error): void {
    for (const p of this.pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
    this.channel = null;
  }

  async hello(): Promise<AgentHello> {
    if (this.info.kind === 'node') {
      const r = await this.nextRequest<{ data: AgentHello }>({ op: 'hello' }, 8000);
      return r.data;
    }
    return new Promise<AgentHello>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Shell agent PING timed out')), 8000);
      this.listeners.set('__ping', [(data: string) => {
        clearTimeout(timer);
        const parts = data.split(' ');
        resolve({ agent: 'shell', version: parts[1], pid: Number(parts[2]), cwd: '', platform: 'linux', arch: '', home: '' });
      }]);
      this.channel?.write('PING\n');
    });
  }

  async probe(): Promise<AgentProbe> {
    if (this.info.kind === 'node') {
      const r = await this.nextRequest<{ data: AgentProbe }>({ op: 'probe' }, 30000);
      return r.data;
    }
    return this.nextRequest<AgentProbe>('PROBE', 30000);
  }

  async exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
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
    if (this.info.kind === 'node') {
      const r = await this.nextRequest<{ stdout: string; stderr: string; data: { code: number; signal?: string } }>(
        { op: 'exec', command: fullCommand, timeout: options.timeout },
        (options.timeout || 60000) + 10000,
      );
      return { stdout: r.stdout, stderr: r.stderr, code: r.data.code, signal: r.data.signal };
    }
    const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
    const r = await this.nextRequest<{ stdout: string; stderr: string; data: { code: number } }>(
      `RUN ${b64(fullCommand)} ${b64(options.cwd || '')}`,
      (options.timeout || 60000) + 10000,
    );
    return { stdout: r.stdout, stderr: r.stderr, code: r.data.code };
  }

  async watch(remotePath: string, onChange: (data: any) => void, intervalMs = 1500): Promise<number> {
    if (this.info.kind !== 'node') {
      throw new Error('Directory watching requires the Node agent');
    }
    this.listeners.set('change', [...(this.listeners.get('change') || []), onChange]);
    const r = await this.nextRequest<{ data: { watchId: number } }>(
      { op: 'watch', path: remotePath, intervalMs },
      10000,
    );
    return r.data.watchId;
  }

  async stopWatch(watchId: number): Promise<void> {
    if (this.info.kind === 'node') {
      await this.nextRequest({ op: 'stopWatch', watchId }, 10000);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.failAll(new Error('Remote agent disposed'));
    if (this.channel) {
      try {
        if (this.info.kind === 'node') {
          this.channel.write(JSON.stringify({ id: 999999, op: 'quit' }) + '\n');
        } else {
          this.channel.write('QUIT\n');
        }
      } catch {
        // ignore
      }
      this.channel.end();
      this.channel = null;
    }
  }
}

async function uploadFile(sftp: ssh2.SFTPWrapper, localPath: string, remotePath: string): Promise<void> {
  try {
    await promisify(sftp, 'fastPut', localPath, remotePath);
  } catch {
    await new Promise<void>((resolve, reject) => {
      const read = fs.createReadStream(localPath);
      const write = sftp.createWriteStream(remotePath);
      read.on('error', reject);
      write.on('error', reject);
      write.on('close', resolve);
      read.pipe(write);
    });
  }
}
