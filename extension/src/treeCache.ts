import * as path from 'node:path';
import * as ssh2 from 'ssh2';
import * as vscode from 'vscode';
import { SshConnectionManager } from './connection';
import { promisify } from './filesystem';
import { SCHEME } from './types';

type CachedEntry = [string, vscode.FileType];

interface CacheRecord {
  entries: CachedEntry[];
  at: number;
}

interface PrefetchTask {
  uri: vscode.Uri;
  depth: number;
}

function fileTypeOf(attrs: { mode?: number }): vscode.FileType {
  const mode = attrs.mode ?? 0;
  const kind = mode & 0o170000;
  if (kind === 0o040000) {
    return vscode.FileType.Directory;
  }
  if (kind === 0o120000) {
    return vscode.FileType.SymbolicLink;
  }
  if (kind === 0o100000) {
    return vscode.FileType.File;
  }
  return vscode.FileType.Unknown;
}

function keyOf(uri: vscode.Uri): string {
  return `${uri.authority}:${path.posix.normalize(uri.path)}`;
}

/**
 * Two-tier directory cache:
 * - Foreground click: cache hit returns immediately; miss fetches at full speed
 *   and pushes direct children into the background warm-up queue.
 * - Background warm-up: low-concurrency BFS that yields whenever the foreground
 *   is active, so Explorer navigation is never starved by prefetch traffic.
 */
export class RemoteTreeCache implements vscode.Disposable {
  private readonly cache = new Map<string, CacheRecord>();
  private readonly inflight = new Map<string, Promise<CachedEntry[]>>();
  private readonly queue: PrefetchTask[] = [];
  private readonly queued = new Set<string>();
  private backgroundRunning = false;
  private disposed = false;
  private lastForegroundAt = 0;
  private warmed = 0;

  constructor(private readonly manager: SshConnectionManager) {}

  private get ttl(): number {
    return vscode.workspace.getConfiguration('sshBridge').get<number>('treePrefetch.ttl', 90) * 1000;
  }

  private get maxDirectories(): number {
    return vscode.workspace.getConfiguration('sshBridge').get<number>('treePrefetch.maxDirectories', 600);
  }

  private get maxDepth(): number {
    return vscode.workspace.getConfiguration('sshBridge').get<number>('treePrefetch.maxDepth', 8);
  }

  private get enabled(): boolean {
    return vscode.workspace.getConfiguration('sshBridge').get<boolean>('treePrefetch.enabled', true);
  }

  private async fetch(uri: vscode.Uri): Promise<CachedEntry[]> {
    const sftp = await this.manager.get(uri.authority).sftp();
    const entries = await promisify<ssh2.FileEntry[]>(sftp, 'readdir', uri.path);
    return entries
      .filter((e) => e.filename !== '.' && e.filename !== '..')
      .map((e) => [String(e.filename), fileTypeOf(e.attrs)] as CachedEntry);
  }

  private load(uri: vscode.Uri): Promise<CachedEntry[]> {
    const key = keyOf(uri);
    const hit = this.inflight.get(key);
    if (hit) {
      return hit;
    }
    const promise = this.fetch(uri).finally(() => {
      this.inflight.delete(key);
    });
    this.inflight.set(key, promise);
    return promise;
  }

  /** Explorer entry point: foreground priority. */
  async readDirectory(uri: vscode.Uri): Promise<CachedEntry[]> {
    this.lastForegroundAt = Date.now();
    const key = keyOf(uri);
    const cached = this.cache.get(key);
    if (cached && Date.now() - cached.at < this.ttl) {
      return cached.entries;
    }
    const entries = await this.load(uri);
    this.cache.set(key, { entries, at: Date.now() });
    if (this.enabled) {
      // Warm the immediate children asynchronously so the next click is instant.
      for (const [name, type] of entries) {
        if (type === vscode.FileType.Directory) {
          this.enqueue(vscode.Uri.from({ scheme: SCHEME, authority: uri.authority, path: path.posix.join(uri.path, name) }), 1);
        }
      }
    }
    return entries;
  }

  invalidate(uri: vscode.Uri): void {
    let current = path.posix.normalize(uri.path);
    while (true) {
      this.cache.delete(`${uri.authority}:${current}`);
      const parent = path.posix.dirname(current);
      if (parent === current || parent === '/') {
        this.cache.delete(`${uri.authority}:/`);
        break;
      }
      current = parent;
    }
    this.enqueue(uri, 0);
  }

  prefetchRoots(uris: vscode.Uri[]): void {
    if (!this.enabled) {
      return;
    }
    for (const uri of uris) {
      if (uri.scheme === SCHEME) {
        this.enqueue(uri, 0);
      }
    }
  }

  private enqueue(uri: vscode.Uri, depth: number): void {
    if (!this.enabled || this.disposed || depth > this.maxDepth) {
      return;
    }
    const key = keyOf(uri);
    if (this.queued.has(key)) {
      return;
    }
    const cached = this.cache.get(key);
    if (cached && Date.now() - cached.at < this.ttl) {
      return;
    }
    this.queued.add(key);
    this.queue.push({ uri, depth });
    this.kick();
  }

  private kick(): void {
    if (this.backgroundRunning || this.disposed) {
      return;
    }
    this.backgroundRunning = true;
    void this.loop();
  }

  private async loop(): Promise<void> {
    try {
      let processed = 0;
      while (!this.disposed && this.queue.length > 0 && this.warmed < this.maxDirectories) {
        // Yield to foreground navigation: a clicked directory gets the full SFTP channel.
        const idle = Date.now() - this.lastForegroundAt;
        if (idle < 250) {
          await new Promise((resolve) => setTimeout(resolve, 250 - idle));
          continue;
        }
        const task = this.queue.shift()!;
        this.queued.delete(keyOf(task.uri));
        try {
          const entries = await this.load(task.uri);
          this.cache.set(keyOf(task.uri), { entries, at: Date.now() });
          this.warmed++;
          for (const [name, type] of entries) {
            if (type === vscode.FileType.Directory && task.depth + 1 <= this.maxDepth) {
              const child = vscode.Uri.from({
                scheme: SCHEME,
                authority: task.uri.authority,
                path: path.posix.join(task.uri.path, name),
              });
              const childKey = keyOf(child);
              if (!this.queued.has(childKey) && !this.cache.has(childKey)) {
                this.queued.add(childKey);
                this.queue.push({ uri: child, depth: task.depth + 1 });
              }
            }
          }
        } catch {
          // Unreadable directory during warm-up: skip without disturbing Explorer.
        }
        processed++;
        if (processed % 4 === 0) {
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
      }
    } finally {
      this.backgroundRunning = false;
      if (this.queue.length > 0 && this.warmed < this.maxDirectories && !this.disposed) {
        this.kick();
      }
    }
  }

  stats(): { cached: number; queued: number; warmed: number } {
    return { cached: this.cache.size, queued: this.queue.length, warmed: this.warmed };
  }

  dispose(): void {
    this.disposed = true;
    this.cache.clear();
    this.queue.length = 0;
    this.queued.clear();
  }
}
