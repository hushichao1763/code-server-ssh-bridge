import * as path from 'node:path';
import * as vscode from 'vscode';
import { SshConnection, SshConnectionManager } from './connection';
import { FolderHistoryStore } from './history';
import { t } from './i18n';

export class RecentFolderItem extends vscode.TreeItem {
  constructor(
    public readonly connection: SshConnection,
    public readonly remotePath: string,
  ) {
    super(path.posix.basename(remotePath) || remotePath, vscode.TreeItemCollapsibleState.None);
    this.description = remotePath;
    this.tooltip = `${connection.config.name}: ${remotePath}\n${t('Click to open directly')}`;
    this.contextValue = 'sshBridge.recentFolder';
    this.iconPath = new vscode.ThemeIcon('folder');
    this.command = {
      command: 'sshBridge.openRecentFolder',
      title: t('Open Remote Folder'),
      arguments: [connection.config.name, remotePath],
    };
  }
}

export class ActionItem extends vscode.TreeItem {
  constructor(
    public readonly connection: SshConnection,
    public readonly action: 'addFolder' | 'terminal' | 'runCommand' | 'probe',
  ) {
    super(
      action === 'addFolder'
        ? t('Add Folder...')
        : action === 'terminal'
          ? t('Open Remote Terminal')
          : action === 'runCommand'
            ? t('Run Command...')
            : t('Inspect Remote Environment'),
      vscode.TreeItemCollapsibleState.None,
    );
    this.contextValue = 'sshBridge.action';
    this.iconPath = new vscode.ThemeIcon(
      action === 'addFolder'
        ? 'folder-add'
        : action === 'runCommand'
          ? 'terminal'
          : action === 'probe'
            ? 'info'
            : 'split-horizontal',
    );
    const commandMap = {
      addFolder: 'sshBridge.addFolder',
      terminal: 'sshBridge.openTerminal',
      runCommand: 'sshBridge.runCommand',
      probe: 'sshBridge.probeEnvironment',
    };
    this.command = {
      command: commandMap[action],
      title: this.label as string,
      arguments: [connection.config.name],
    };
  }
}

export type BridgeTreeItem = HostItem | RecentFolderItem | ActionItem;

export class HostItem extends vscode.TreeItem {
  constructor(
    public readonly connection: SshConnection,
    private readonly history: FolderHistoryStore,
  ) {
    super(connection.config.name, vscode.TreeItemCollapsibleState.Expanded);
    const cfg = connection.config;
    this.description = `${cfg.username}@${cfg.host}:${cfg.port ?? 22}`;
    this.tooltip = `${cfg.name} — ${cfg.username}@${cfg.host}:${cfg.port ?? 22} (${connection.isConnected ? t('connected') : t('disconnected')})`;
    this.contextValue = 'sshBridge.host';
    this.iconPath = new vscode.ThemeIcon(
      connection.isConnected ? 'vm-connect' : 'server',
      new vscode.ThemeColor(connection.isConnected ? 'testing.iconPassed' : 'foreground'),
    );
    this.command = {
      command: 'sshBridge.connect',
      title: t('Connect'),
      arguments: [this],
    };
  }

  getChildren(): BridgeTreeItem[] {
    const recent = this.history
      .get(this.connection.config.name)
      .map((p) => new RecentFolderItem(this.connection, p));
    return [
      ...recent,
      new ActionItem(this.connection, 'addFolder'),
      new ActionItem(this.connection, 'terminal'),
      new ActionItem(this.connection, 'runCommand'),
      new ActionItem(this.connection, 'probe'),
    ];
  }
}

export class HostsTreeDataProvider implements vscode.TreeDataProvider<BridgeTreeItem>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<BridgeTreeItem | undefined>();
  public readonly onDidChangeTreeData = this.emitter.event;
  private readonly subscriptions: vscode.Disposable[] = [];

  constructor(
    private readonly manager: SshConnectionManager,
    private readonly history: FolderHistoryStore,
  ) {
    this.subscriptions.push(
      manager.onDidChangeConnections(() => this.refresh()),
      history.onDidChange(() => this.refresh()),
    );
  }

  refresh(): void {
    this.emitter.fire(undefined);
  }

  getTreeItem(element: BridgeTreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: BridgeTreeItem): BridgeTreeItem[] {
    if (!element) {
      return this.manager.list().map((conn) => new HostItem(conn, this.history));
    }
    return element instanceof HostItem ? element.getChildren() : [];
  }

  dispose(): void {
    this.emitter.dispose();
    for (const sub of this.subscriptions) {
      sub.dispose();
    }
  }
}
