import * as vscode from 'vscode';

export const SCHEME = 'ssh-remote';
export const EXTENSION_VERSION = '0.3.1';

export interface SshConnectionConfig {
  name: string;
  host: string;
  port?: number;
  username: string;
  password?: string;
  privateKeyPath?: string;
  passphrase?: string;
  readyTimeout?: number;
}

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeout?: number;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number;
  signal?: string;
}

export interface RemoteEntry {
  name: string;
  type: 'file' | 'directory' | 'symlink' | 'unknown';
  size: number;
  mtime: number;
  mode: number;
}

export interface AgentInstallInfo {
  version: string;
  kind: 'node' | 'shell';
  remotePath: string;
  installDir: string;
  uploaded: boolean;
  installedAt: number;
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
}

export interface SshBridgeApi {
  readonly version: string;
  readonly scheme: string;
  listConnections(): Array<{ name: string; host: string; port: number; username: string; connected: boolean }>;
  connect(target: string | SshConnectionConfig): Promise<{ name: string; host: string; connected: boolean }>;
  disconnect(name: string): Promise<void>;
  execute(target: string, command: string, options?: ExecOptions): Promise<ExecResult>;
  readFile(target: string, remotePath: string): Promise<Uint8Array>;
  writeFile(target: string, remotePath: string, content: Uint8Array): Promise<void>;
  listDirectory(target: string, remotePath: string): Promise<RemoteEntry[]>;
  buildUri(target: string, remotePath: string): vscode.Uri;
  getRecentFolders(target: string): string[];
  recordRecentFolder(target: string, remotePath: string): Promise<void>;
  openRemoteFolder(target: string, remotePath: string): Promise<void>;
  mountRemoteFolder(target: string, remotePath: string): Promise<string>;
  unmountRemoteFolder(mountPoint: string): Promise<void>;
  getTreeCacheStats(): { cached: number; queued: number; warmed: number };
  getAgentInfo(target: string): Promise<AgentInstallInfo | null>;
  probeEnvironment(target: string): Promise<AgentProbe>;
  onDidChangeConnections: vscode.Event<void>;
  onDidChangeHistory: vscode.Event<void>;
}
