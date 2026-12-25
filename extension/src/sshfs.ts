import { spawn, spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { SshConnectionManager } from './connection';
import { t } from './i18n';
import { EXTENSION_VERSION } from './types';

export interface MountInfo {
  hostName: string;
  remotePath: string;
  mountPoint: string;
}

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function expandHome(p: string): string {
  if (p === '~' || p.startsWith('~/')) {
    return path.join(os.homedir(), p.slice(1));
  }
  return p;
}

function safeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 48) || 'host';
}

function readMounts(): string[] {
  try {
    return fs.readFileSync('/proc/mounts', 'utf8').split('\n');
  } catch {
    return [];
  }
}

export class SshfsManager implements vscode.Disposable {
  private readonly mounts = new Map<string, MountInfo>();
  private binaryPath: string | null = null;
  private askpassPath: string | null = null;
  private preparing: Promise<string | null> | null = null;

  constructor(
    private readonly manager: SshConnectionManager,
    private readonly extensionPath: string,
  ) {}

  /** Offline preparation: use system sshfs if present, otherwise unpack the bundled amd64 binary. */
  async prepare(): Promise<string | null> {
    if (this.preparing) {
      return this.preparing;
    }
    this.preparing = this.doPrepare();
    return this.preparing;
  }

  private async doPrepare(): Promise<string | null> {
    if (process.platform !== 'linux') {
      return null;
    }
    const check = (bin: string): boolean => {
      try {
        return fs.statSync(bin).isFile() && (fs.statSync(bin).mode & 0o111) !== 0;
      } catch {
        return false;
      }
    };
    const system = spawnSync('sh', ['-c', 'command -v sshfs'], { encoding: 'utf8' });
    if (system.status === 0 && system.stdout.trim()) {
      this.binaryPath = system.stdout.trim();
    } else {
      const bundled = path.join(this.extensionPath, 'bin', 'sshfs-linux-amd64');
      if (process.arch !== 'x64' || !fs.existsSync(bundled)) {
        return null;
      }
      const targetDir = path.join(os.homedir(), '.vscode-server', 'bridge', EXTENSION_VERSION, 'bin');
      fs.mkdirSync(targetDir, { recursive: true });
      const target = path.join(targetDir, 'sshfs');
      fs.copyFileSync(bundled, target);
      fs.chmodSync(target, 0o755);
      this.binaryPath = target;
    }

    const helperDir = path.join(os.homedir(), '.vscode-server', 'bridge', EXTENSION_VERSION, 'bin');
    fs.mkdirSync(helperDir, { recursive: true });
    const helper = path.join(helperDir, 'askpass.sh');
    fs.writeFileSync(helper, '#!/bin/sh\nprintf \'%s\\n\' "$SSH_BRIDGE_PASSWORD"\n', { mode: 0o700 });
    fs.chmodSync(helper, 0o700);
    this.askpassPath = helper;
    return this.binaryPath;
  }

  private mountPointFor(hostName: string, remotePath: string): string {
    const cfg = this.manager.get(hostName).config;
    const key = `${cfg.host}:${cfg.port ?? 22}:${remotePath}`;
    const hash = crypto.createHash('sha1').update(key).digest('hex').slice(0, 12);
    return path.join(
      os.homedir(),
      '.vscode-server',
      'bridge',
      'mounts',
      safeSegment(hostName),
      hash,
    );
  }

  private isMounted(mountPoint: string): boolean {
    const norm = path.resolve(mountPoint);
    return readMounts().some((line) => {
      const parts = line.split(/\s+/);
      return parts.length >= 3 && path.resolve(parts[1]) === norm && parts[2].startsWith('fuse');
    });
  }

  private mountedSource(mountPoint: string): string | undefined {
    const norm = path.resolve(mountPoint);
    for (const line of readMounts()) {
      const parts = line.split(/\s+/);
      if (parts.length >= 3 && path.resolve(parts[1]) === norm) {
        return parts[0];
      }
    }
    return undefined;
  }

  listMounts(): MountInfo[] {
    for (const [key, info] of Array.from(this.mounts.entries())) {
      if (!this.isMounted(info.mountPoint)) {
        this.mounts.delete(key);
      }
    }
    return Array.from(this.mounts.values());
  }

  async unmount(mountPoint: string): Promise<void> {
    if (!this.isMounted(mountPoint)) {
      for (const [key, info] of Array.from(this.mounts.entries())) {
        if (info.mountPoint === mountPoint) {
          this.mounts.delete(key);
        }
      }
      return;
    }
    const result = spawnSync('fusermount3', ['-u', mountPoint], { encoding: 'utf8' });
    if (result.status !== 0) {
      const fallback = spawnSync('fusermount', ['-u', mountPoint], { encoding: 'utf8' });
      if (fallback.status !== 0) {
        throw new Error(t('Failed to unmount {0}: {1}', mountPoint, fallback.stderr || result.stderr || ''));
      }
    }
    for (const [key, info] of Array.from(this.mounts.entries())) {
      if (info.mountPoint === mountPoint) {
        this.mounts.delete(key);
      }
    }
  }

  async unmountAll(): Promise<void> {
    for (const info of this.listMounts()) {
      await this.unmount(info.mountPoint);
    }
  }

  async mount(hostName: string, remotePath: string): Promise<string> {
    const conn = this.manager.get(hostName);
    await conn.connect();
    const cfg = conn.config;
    const binary = await this.prepare();
    if (!binary) {
      throw new Error(t('Offline sshfs is unavailable on this host (requires Linux x64 and FUSE).'));
    }

    const mountPoint = this.mountPointFor(hostName, remotePath);
    const expectedSource = `${cfg.username}@${cfg.host}:${remotePath}`;
    if (this.isMounted(mountPoint)) {
      const source = this.mountedSource(mountPoint) ?? '';
      if (source.includes(`${cfg.host}:`) || source.includes(remotePath)) {
        this.mounts.set(mountPoint, { hostName, remotePath, mountPoint });
        return mountPoint;
      }
      await this.unmount(mountPoint);
    }
    fs.mkdirSync(mountPoint, { recursive: true });

    const sshArgs = [
      '-o', 'StrictHostKeyChecking=no',
      '-o', 'UserKnownHostsFile=/dev/null',
      '-o', 'ConnectTimeout=15',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
    ];
    if (cfg.port && cfg.port !== 22) {
      sshArgs.push('-p', String(cfg.port));
    }
    if (cfg.privateKeyPath) {
      sshArgs.push('-i', shellQuote(expandHome(cfg.privateKeyPath)), '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes');
    }
    const sshCommand = ['ssh', ...sshArgs].join(' ');

    const args = [
      '-o', `ssh_command=${sshCommand}`,
      '-o', 'reconnect',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
      '-o', `uid=${process.getuid?.() ?? 1000}`,
      '-o', `gid=${process.getgid?.() ?? 1000}`,
      '-o', 'cache=yes',
      '-o', 'kernel_cache',
      '-o', 'entry_timeout=30',
      '-o', 'attr_timeout=30',
      expectedSource,
      mountPoint,
    ];

    const env: NodeJS.ProcessEnv = { ...process.env };
    let usePassword = false;
    if (cfg.password) {
      usePassword = true;
      env.SSH_BRIDGE_PASSWORD = cfg.password;
      env.SSH_ASKPASS = this.askpassPath ?? '';
      env.SSH_ASKPASS_REQUIRE = 'force';
      env.DISPLAY = env.DISPLAY || ':0';
    }

    const stderr: string[] = [];
    const child = spawn(binary, args, {
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: true,
    });
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk.toString('utf8')));
    child.unref();

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (this.isMounted(mountPoint)) {
        this.mounts.set(mountPoint, { hostName, remotePath, mountPoint });
        return mountPoint;
      }
      if (child.exitCode !== null && child.exitCode !== 0) {
        throw new Error(t('sshfs mount failed: {0}', stderr.join('').trim() || `exit ${child.exitCode}`));
      }
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    throw new Error(
      t(
        'sshfs mount timed out for {0}: {1}',
        expectedSource,
        stderr.join('').trim() || (usePassword ? 'check password and FUSE availability' : 'check FUSE availability'),
      ),
    );
  }

  dispose(): void {
    // Keep mounts alive so the file:// workspace remains valid across reloads.
  }
}
