import * as path from 'node:path';
import * as vscode from 'vscode';

const STORAGE_KEY = 'sshBridge.recentFolders';
const MAX_PER_HOST = 20;

export class FolderHistoryStore {
  private readonly emitter = new vscode.EventEmitter<void>();
  public readonly onDidChange = this.emitter.event;

  constructor(private readonly state: vscode.Memento) {}

  private all(): Record<string, string[]> {
    return this.state.get<Record<string, string[]>>(STORAGE_KEY, {});
  }

  get(host: string): string[] {
    return this.all()[host] || [];
  }

  async record(host: string, remotePath: string): Promise<void> {
    const normalized = path.posix.normalize(remotePath || '/');
    const data = this.all();
    const current = (data[host] || []).filter((p) => p !== normalized);
    current.unshift(normalized);
    data[host] = current.slice(0, MAX_PER_HOST);
    await this.state.update(STORAGE_KEY, data);
    this.emitter.fire();
  }

  async remove(host: string, remotePath: string): Promise<void> {
    const data = this.all();
    data[host] = (data[host] || []).filter((p) => p !== remotePath);
    await this.state.update(STORAGE_KEY, data);
    this.emitter.fire();
  }

  async clear(host: string): Promise<void> {
    const data = this.all();
    delete data[host];
    await this.state.update(STORAGE_KEY, data);
    this.emitter.fire();
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
