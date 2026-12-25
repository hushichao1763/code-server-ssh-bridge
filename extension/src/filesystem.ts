import * as path from 'node:path';
import * as ssh2 from 'ssh2';
import * as vscode from 'vscode';
import { SshConnectionManager } from './connection';
import { RemoteTreeCache } from './treeCache';
import { SCHEME } from './types';

type FileAttrs = {
  mode?: number;
  isDirectory?: () => boolean;
  isFile?: () => boolean;
  isSymbolicLink?: () => boolean;
};

function fileTypeOf(attrs: FileAttrs): vscode.FileType {
  const mode = attrs.mode ?? 0;
  const kind = mode & 0o170000;
  if (kind === 0o040000 || attrs.isDirectory?.()) {
    return vscode.FileType.Directory;
  }
  if (kind === 0o120000 || attrs.isSymbolicLink?.()) {
    return vscode.FileType.SymbolicLink;
  }
  if (kind === 0o100000 || attrs.isFile?.()) {
    return vscode.FileType.File;
  }
  return vscode.FileType.Unknown;
}

/**
 * ssh2 SFTP errors expose numeric SSH_FX_* status codes rather than POSIX
 * errno strings. Normalize them so status checks work against OpenSSH's
 * sftp-server (which reports EEXIST on mkdir as SSH_FX_FAILURE = 4).
 */
function errno(err: unknown): string | undefined {
  const e = err as { code?: string | number; message?: string } | null;
  if (typeof e?.code === 'number') {
    switch (e.code) {
      case 2: // SSH_FX_NO_SUCH_FILE
      case 10: // SSH_FX_NO_SUCH_PATH
        return 'ENOENT';
      case 3: // SSH_FX_PERMISSION_DENIED
      case 12: // SSH_FX_WRITE_PROTECT
        return 'EACCES';
      case 11: // SSH_FX_FILE_ALREADY_EXISTS
        return 'EEXIST';
      default:
        return /already exists/i.test(e.message ?? '') ? 'EEXIST' : 'EIO';
    }
  }
  return typeof e?.code === 'string' ? e.code : undefined;
}

export async function ensureRemoteDirectory(
  sftp: ssh2.SFTPWrapper,
  remotePath: string,
): Promise<void> {
  const normalized = path.posix.normalize(remotePath);
  if (normalized === '/' || normalized === '.') {
    return;
  }
  try {
    await promisify(sftp, 'mkdir', normalized);
  } catch (err) {
    // OpenSSH reports mkdir EEXIST as SSH_FX_FAILURE (4), so verify via stat.
    try {
      const st = await promisify<ssh2.Stats>(sftp, 'stat', normalized);
      if (fileTypeOf(st) === vscode.FileType.Directory) {
        return;
      }
      throw err;
    } catch (statErr) {
      if (errno(statErr) !== 'ENOENT') {
        throw statErr;
      }
    }
    if (errno(err) === 'ENOENT') {
      const parent = path.posix.dirname(normalized);
      if (parent === normalized) {
        throw err;
      }
      await ensureRemoteDirectory(sftp, parent);
      await promisify(sftp, 'mkdir', normalized);
      return;
    }
    throw err;
  }
}

export function promisify<T>(sftp: ssh2.SFTPWrapper, method: string, ...args: unknown[]): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const fn = (sftp as unknown as Record<string, (...a: unknown[]) => void>)[method];
    fn.call(sftp, ...args, (err: Error | null, result: T) => {
      if (err) {
        reject(err);
      } else {
        resolve(result);
      }
    });
  });
}

export class SshFileSystemProvider implements vscode.FileSystemProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  public readonly onDidChangeFile = this.emitter.event;

  constructor(
    private readonly manager: SshConnectionManager,
    private readonly cache: RemoteTreeCache,
  ) {}

  private sftpFor(uri: vscode.Uri): Promise<ssh2.SFTPWrapper> {
    return this.manager.get(uri.authority).sftp();
  }

  private toError(err: unknown, uri: vscode.Uri): Error {
    const code = errno(err);
    const message = err instanceof Error ? err.message : String(err);
    if (code === 'ENOENT' || /No such file/i.test(message)) {
      return vscode.FileSystemError.FileNotFound(uri);
    }
    if (code === 'EEXIST' || /already exists/i.test(message)) {
      return vscode.FileSystemError.FileExists(uri);
    }
    if (code === 'EACCES' || code === 'EPERM' || /Permission denied/i.test(message)) {
      return vscode.FileSystemError.NoPermissions(uri);
    }
    return vscode.FileSystemError.Unavailable(`${uri.toString()}: ${message}`);
  }

  private call<T>(sftp: ssh2.SFTPWrapper, method: string, ...args: unknown[]): Promise<T> {
    return promisify<T>(sftp, method, ...args);
  }

  public async ensureParentDirectory(sftp: ssh2.SFTPWrapper, remotePath: string): Promise<void> {
    await ensureRemoteDirectory(sftp, path.posix.dirname(path.posix.normalize(remotePath)));
  }

  private async removeRecursive(sftp: ssh2.SFTPWrapper, remotePath: string): Promise<void> {
    const st = await this.call<ssh2.Stats>(sftp, 'stat', remotePath);
    if (fileTypeOf(st) === vscode.FileType.Directory) {
      const entries = await this.call<ssh2.FileEntry[]>(sftp, 'readdir', remotePath);
      for (const entry of entries) {
        const child = path.posix.join(remotePath, String(entry.filename));
        if (entry.filename === '.' || entry.filename === '..') {
          continue;
        }
        await this.removeRecursive(sftp, child);
      }
      await this.call(sftp, 'rmdir', remotePath);
    } else {
      await this.call(sftp, 'unlink', remotePath);
    }
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const sftp = await this.sftpFor(uri);
    try {
      const st = await this.call<ssh2.Stats>(sftp, 'stat', uri.path);
      return {
        type: fileTypeOf(st),
        ctime: (st.atime ?? 0) * 1000,
        mtime: (st.mtime ?? 0) * 1000,
        size: st.size ?? 0,
      };
    } catch (err) {
      throw this.toError(err, uri);
    }
  }

  async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    try {
      return await this.cache.readDirectory(uri);
    } catch (err) {
      throw this.toError(err, uri);
    }
  }

  async createDirectory(uri: vscode.Uri): Promise<void> {
    const sftp = await this.sftpFor(uri);
    try {
      await ensureRemoteDirectory(sftp, uri.path);
      this.cache.invalidate(uri);
      this.emitter.fire([{ type: vscode.FileChangeType.Created, uri }]);
    } catch (err) {
      throw this.toError(err, uri);
    }
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const sftp = await this.sftpFor(uri);
    try {
      const data = await this.call<Buffer>(sftp, 'readFile', uri.path);
      return new Uint8Array(data);
    } catch (err) {
      throw this.toError(err, uri);
    }
  }

  async writeFile(
    uri: vscode.Uri,
    content: Uint8Array,
    options: { create: boolean; overwrite: boolean },
  ): Promise<void> {
    const sftp = await this.sftpFor(uri);
    try {
      let exists = true;
      try {
        await this.call<ssh2.Stats>(sftp, 'stat', uri.path);
      } catch (err) {
        if (errno(err) !== 'ENOENT') {
          throw err;
        }
        exists = false;
      }
      if (exists && !options.overwrite) {
        throw vscode.FileSystemError.FileExists(uri);
      }
      if (!exists && !options.create) {
        throw vscode.FileSystemError.FileNotFound(uri);
      }
      await ensureRemoteDirectory(sftp, path.posix.dirname(uri.path));
      await this.call(sftp, 'writeFile', uri.path, Buffer.from(content));
      this.cache.invalidate(uri);
      this.emitter.fire([{ type: vscode.FileChangeType.Changed, uri }]);
    } catch (err) {
      if (err instanceof vscode.FileSystemError) {
        throw err;
      }
      throw this.toError(err, uri);
    }
  }

  async delete(uri: vscode.Uri, options: { recursive: boolean }): Promise<void> {
    const sftp = await this.sftpFor(uri);
    try {
      const st = await this.call<ssh2.Stats>(sftp, 'stat', uri.path);
      const isDir = fileTypeOf(st) === vscode.FileType.Directory;
      if (isDir && !options.recursive) {
        throw vscode.FileSystemError.NoPermissions(uri);
      }
      await this.removeRecursive(sftp, uri.path);
      this.cache.invalidate(uri);
      this.emitter.fire([{ type: vscode.FileChangeType.Deleted, uri }]);
    } catch (err) {
      if (err instanceof vscode.FileSystemError) {
        throw err;
      }
      throw this.toError(err, uri);
    }
  }

  async rename(
    oldUri: vscode.Uri,
    newUri: vscode.Uri,
    options: { overwrite: boolean },
  ): Promise<void> {
    if (oldUri.authority !== newUri.authority) {
      throw vscode.FileSystemError.NoPermissions(newUri);
    }
    const sftp = await this.sftpFor(oldUri);
    try {
      if (options.overwrite) {
        try {
          await this.call<ssh2.Stats>(sftp, 'stat', newUri.path);
          await this.removeRecursive(sftp, newUri.path);
        } catch (err) {
          if (errno(err) !== 'ENOENT') {
            throw err;
          }
        }
      }
      await this.call(sftp, 'rename', oldUri.path, newUri.path);
      this.cache.invalidate(oldUri);
      this.cache.invalidate(newUri);
      this.emitter.fire([
        { type: vscode.FileChangeType.Deleted, uri: oldUri },
        { type: vscode.FileChangeType.Created, uri: newUri },
      ]);
    } catch (err) {
      throw this.toError(err, newUri);
    }
  }

  watch(_uri: vscode.Uri): vscode.Disposable {
    // SFTP v3 does not provide native watch events; changes made through this
    // provider are emitted on onDidChangeFile.
    return new vscode.Disposable(() => undefined);
  }
}

export function isSshRemoteUri(uri: vscode.Uri): boolean {
  return uri.scheme === SCHEME;
}
