import * as vscode from 'vscode';
import { RemoteAgent, AgentInstallInfo, AgentProbe } from './agent';
import { SshConnection, SshConnectionManager } from './connection';
import { SshFileSystemProvider } from './filesystem';
import { FolderHistoryStore } from './history';
import { ActionItem, HostItem, HostsTreeDataProvider, RecentFolderItem } from './hostsTree';
import { SshPseudoterminal } from './terminal';
import {
  ExecOptions,
  EXTENSION_VERSION,
  RemoteEntry,
  SCHEME,
  SshBridgeApi,
  SshConnectionConfig,
} from './types';

function remotePathOf(input: string): string {
  const value = input.trim() || '/';
  return value.startsWith('/') ? value : '/' + value;
}

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function hostNameOf(arg: unknown): string | undefined {
  if (typeof arg === 'string') {
    return arg;
  }
  if (arg && typeof arg === 'object') {
    const maybe = arg as { connection?: SshConnection; remotePath?: string };
    if (maybe.connection instanceof SshConnection) {
      return maybe.connection.config.name;
    }
  }
  return undefined;
}

function configuredConnections(): SshConnectionConfig[] {
  return vscode.workspace.getConfiguration('sshBridge').get<SshConnectionConfig[]>('connections', []);
}

async function saveConnections(configs: SshConnectionConfig[]): Promise<void> {
  await vscode.workspace
    .getConfiguration('sshBridge')
    .update('connections', configs, vscode.ConfigurationTarget.Global);
}

async function promptLine(prompt: string, value?: string, password = false): Promise<string | undefined> {
  return vscode.window.showInputBox({ prompt, value, password, ignoreFocusOut: true });
}

async function pickConnection(manager: SshConnectionManager, preferred?: string): Promise<SshConnection> {
  if (preferred && manager.has(preferred)) {
    return manager.get(preferred);
  }
  const list = manager.list();
  if (list.length === 0) {
    return addHostFlow(manager);
  }
  const items = list.map((conn) => ({
    label: conn.config.name,
    description: `${conn.config.username}@${conn.config.host}:${conn.config.port ?? 22}`,
    detail: conn.isConnected ? '● connected' : '○ disconnected',
    conn,
  }));
  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: 'Select an SSH host',
    ignoreFocusOut: true,
  });
  if (!picked) {
    throw new Error('No SSH host selected');
  }
  return picked.conn;
}

async function addHostFlow(manager: SshConnectionManager): Promise<SshConnection> {
  const name = await promptLine('Host display name (e.g. dev-server)');
  if (!name) throw new Error('Host name is required');
  const host = await promptLine('IP address or hostname');
  if (!host) throw new Error('Host address is required');
  const portStr = await promptLine('SSH port', '22');
  const port = Number(portStr || '22');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid SSH port');
  }
  const username = await promptLine('SSH username', 'user');
  if (!username) throw new Error('Username is required');
  const auth = await vscode.window.showQuickPick(
    [
      { label: 'Password', description: 'Save password in code-server user settings' },
      { label: 'Private Key', description: 'Use an OpenSSH key path on the code-server host' },
    ],
    { placeHolder: 'Authentication method', ignoreFocusOut: true },
  );
  if (!auth) throw new Error('Authentication method is required');
  const cfg: SshConnectionConfig = { name, host, port, username };
  if (auth.label === 'Password') {
    cfg.password = await promptLine('SSH password', undefined, true);
  } else {
    cfg.privateKeyPath = await promptLine('Private key path', '~/.ssh/id_rsa');
    cfg.passphrase = await promptLine('Key passphrase (optional)', undefined, true);
  }
  const configs = configuredConnections().filter((c) => c.name !== name);
  configs.push(cfg);
  await saveConnections(configs);
  return manager.register(cfg);
}

function apiDocsHtml(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>SSH Bridge API</title>
<style>
body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);padding:20px;line-height:1.6;max-width:920px}
code,pre{font-family:var(--vscode-editor-font-family);background:var(--vscode-textCodeBlock-background)}
pre{padding:12px;border-radius:6px;overflow:auto}
h2{border-bottom:1px solid var(--vscode-panel-border);padding-bottom:6px}
</style></head><body>
<h1>Code-Server SSH Bridge ${EXTENSION_VERSION}</h1>
<p>Extension ID: <code>hslab.codeserver-ssh-bridge</code> · URI scheme: <code>${SCHEME}://&lt;host&gt;/&lt;abs-path&gt;</code></p>
<h2>Offline remote agent</h2>
<p>The Node/Shell agent is bundled inside this VSIX. On first connect it is uploaded over SFTP to <code>~/.vscode-server/bridge/${EXTENSION_VERSION}/</code>; the remote host never downloads anything from the internet.</p>
<h2>Call the remote environment from another extension</h2>
<pre>const ext = vscode.extensions.getExtension('hslab.codeserver-ssh-bridge');
const api = await ext.activate();

const res = await api.execute('local-vm', 'python3 /opt/app/train.py', { cwd: '/opt/app' });
const probe = await api.probeEnvironment('local-vm');
const uri = api.buildUri('local-vm', '/tmp/hello.txt');
const bytes = await vscode.workspace.fs.readFile(uri);</pre>
<h2>Recent folders</h2>
<pre>api.getRecentFolders('local-vm');
await api.recordRecentFolder('local-vm', '/home/user/project');
await api.openRemoteFolder('local-vm', '/home/user/project');</pre>
</body></html>`;
}

export function activate(context: vscode.ExtensionContext): SshBridgeApi {
  const output = vscode.window.createOutputChannel('SSH Bridge');
  context.subscriptions.push(output);

  const manager = new SshConnectionManager();
  const history = new FolderHistoryStore(context.globalState);
  context.subscriptions.push(manager, history);

  const fsProvider = new SshFileSystemProvider(manager);
  const agents = new Map<string, RemoteAgent>();

  context.subscriptions.push(
    vscode.workspace.registerFileSystemProvider(SCHEME, fsProvider, {
      isCaseSensitive: true,
      isReadonly: false,
    }),
  );

  const treeProvider = new HostsTreeDataProvider(manager, history);
  context.subscriptions.push(
    treeProvider,
    vscode.window.registerTreeDataProvider('sshBridge.hosts', treeProvider),
  );

  const getStartupCommand = (): string | undefined =>
    vscode.workspace.getConfiguration('sshBridge').get<string>('defaultShell') || undefined;

  const agentEnabled = (): boolean =>
    vscode.workspace.getConfiguration('sshBridge').get<boolean>('agent.enabled', true);

  const getAgent = async (conn: SshConnection): Promise<RemoteAgent | null> => {
    if (!agentEnabled()) {
      return null;
    }
    const existing = agents.get(conn.config.name);
    if (existing && existing.isAlive && existing.info.version === EXTENSION_VERSION) {
      return existing;
    }
    if (existing) {
      existing.dispose();
      agents.delete(conn.config.name);
    }
    const agent = await RemoteAgent.install(conn, context.extensionPath, EXTENSION_VERSION);
    agents.set(conn.config.name, agent);
    output.appendLine(
      `[agent] ${conn.config.name}: ${agent.info.kind} agent ${agent.info.version} at ${agent.info.remotePath} (uploaded=${agent.info.uploaded})`,
    );
    return agent;
  };

  const openFolderUri = async (
    hostName: string,
    remotePath: string,
    newWindow = false,
  ): Promise<void> => {
    const conn = await pickConnection(manager, hostName);
    await conn.connect();
    const normalized = remotePathOf(remotePath);
    const uri = vscode.Uri.from({ scheme: SCHEME, authority: conn.config.name, path: normalized });
    const st = await fsProvider.stat(uri);
    if (st.type !== vscode.FileType.Directory) {
      throw new Error(`${normalized} is not a directory`);
    }
    await history.record(conn.config.name, normalized);
    if (newWindow) {
      await vscode.commands.executeCommand('vscode.openFolder', uri, true);
    } else {
      const added = vscode.workspace.updateWorkspaceFolders(
        0,
        vscode.workspace.workspaceFolders?.length ?? 0,
        { uri, name: `${conn.config.name}:${normalized}` },
      );
      if (!added) {
        await vscode.commands.executeCommand('vscode.openFolder', uri, false);
      }
    }
    output.appendLine(`[folder] ${conn.config.name}:${normalized} (newWindow=${newWindow})`);
  };

  const openTerminal = async (
    hostName?: string,
    cwd?: string,
  ): Promise<void> => {
    const conn = await pickConnection(manager, hostName);
    await conn.connect();
    const startup = cwd
      ? `cd ${shellQuote(cwd)}`
      : getStartupCommand();
    const term = vscode.window.createTerminal({
      name: `SSH: ${conn.config.name}${cwd ? ' — ' + cwd : ''}`,
      pty: new SshPseudoterminal(conn, startup),
      iconPath: new vscode.ThemeIcon('remote'),
    });
    term.show();
    output.appendLine(`[terminal] ${conn.config.name}${cwd ? ' cwd=' + cwd : ''}`);
  };

  const runCommand = async (
    hostName?: string,
    command?: string,
    cwd?: string,
  ): Promise<void> => {
    const conn = await pickConnection(manager, hostName);
    await conn.connect();
    const cmd = command ?? (await promptLine(`Command to run on ${conn.config.name}`, 'uname -a && python3 --version'));
    if (!cmd) return;
    const agent = await getAgent(conn).catch(() => null);
    output.show(true);
    output.appendLine(`$ [${conn.config.name}${cwd ? ' @' + cwd : ''}] ${cmd}`);
    const result = agent
      ? await agent.exec(cmd, { cwd })
      : await conn.exec(cmd, { cwd });
    output.appendLine(result.stdout.trimEnd());
    if (result.stderr) output.appendLine(result.stderr.trimEnd());
    output.appendLine(`[exit code: ${result.code}]`);
  };

  const logError = (prefix: string, err: unknown): void => {
    const msg = err instanceof Error ? err.message : String(err);
    output.appendLine(`[${prefix}] ERROR: ${msg}`);
    void vscode.window.showErrorMessage(`SSH Bridge: ${msg}`);
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('sshBridge.connect', async (item?: HostItem) => {
      try {
        const conn = item instanceof HostItem ? item.connection : await pickConnection(manager);
        await conn.connect();
        output.appendLine(`[connect] ${conn.config.name} -> ${conn.config.username}@${conn.config.host}:${conn.config.port ?? 22}`);
        treeProvider.refresh();
      } catch (err) {
        logError('connect', err);
      }
    }),

    vscode.commands.registerCommand('sshBridge.disconnect', async (item?: HostItem) => {
      const conn = item instanceof HostItem ? item.connection : await pickConnection(manager);
      agents.get(conn.config.name)?.dispose();
      agents.delete(conn.config.name);
      await conn.dispose();
      treeProvider.refresh();
    }),

    vscode.commands.registerCommand('sshBridge.addHost', async () => {
      try {
        const conn = await addHostFlow(manager);
        await conn.connect();
        treeProvider.refresh();
        void vscode.window.showInformationMessage(`SSH Bridge: added ${conn.config.name}`);
      } catch (err) {
        logError('addHost', err);
      }
    }),

    vscode.commands.registerCommand('sshBridge.editHost', async (item?: HostItem) => {
      try {
        const name = hostNameOf(item) ?? (await pickConnection(manager)).config.name;
        const configs = configuredConnections();
        const current = configs.find((c) => c.name === name);
        if (!current) throw new Error(`Host '${name}' not found`);
        const newName = await promptLine('Host display name', current.name);
        if (!newName) return;
        const host = await promptLine('IP address or hostname', current.host);
        if (!host) return;
        const port = Number((await promptLine('SSH port', String(current.port ?? 22))) || '22');
        const username = await promptLine('SSH username', current.username);
        if (!username) return;
        const password = await promptLine('Password (leave empty to keep/use key)', undefined, true);
        const privateKeyPath = await promptLine('Private key path (optional)', current.privateKeyPath || '');
        const updated: SshConnectionConfig = {
          name: newName,
          host,
          port,
          username,
          ...(password ? { password } : current.password ? { password: current.password } : {}),
          ...(privateKeyPath ? { privateKeyPath } : {}),
        };
        const next = configs.filter((c) => c.name !== name);
        next.push(updated);
        await saveConnections(next);
        treeProvider.refresh();
        void vscode.window.showInformationMessage(`SSH Bridge: updated ${newName}`);
      } catch (err) {
        logError('editHost', err);
      }
    }),

    vscode.commands.registerCommand('sshBridge.removeHost', async (item?: HostItem) => {
      try {
        const name = hostNameOf(item) ?? (await pickConnection(manager)).config.name;
        const configs = configuredConnections();
        if (!configs.some((c) => c.name === name)) return;
        await saveConnections(configs.filter((c) => c.name !== name));
        await history.clear(name);
        treeProvider.refresh();
      } catch (err) {
        logError('removeHost', err);
      }
    }),

    vscode.commands.registerCommand('sshBridge.openRecentFolder', async (hostName?: string, remotePath?: string) => {
      try {
        const name = hostName ?? (await pickConnection(manager)).config.name;
        const path = remotePath ?? history.get(name)[0];
        if (!path) throw new Error('No recent folder recorded');
        await openFolderUri(name, path);
      } catch (err) {
        logError('openRecentFolder', err);
      }
    }),

    vscode.commands.registerCommand('sshBridge.addFolder', async (item?: HostItem | string) => {
      try {
        const conn = await pickConnection(manager, hostNameOf(item));
        await conn.connect();
        const entered = await promptLine(
          `Remote folder path on ${conn.config.name}`,
          history.get(conn.config.name)[0] || `/home/${conn.config.username}`,
        );
        if (entered) {
          await openFolderUri(conn.config.name, entered);
        }
      } catch (err) {
        logError('addFolder', err);
      }
    }),

    vscode.commands.registerCommand('sshBridge.openRemoteFolder', async () => {
      try {
        await vscode.commands.executeCommand('sshBridge.addFolder');
      } catch (err) {
        logError('openRemoteFolder', err);
      }
    }),

    vscode.commands.registerCommand('sshBridge.openRemoteFolderNewWindow', async (item?: RecentFolderItem) => {
      try {
        if (item instanceof RecentFolderItem) {
          await openFolderUri(item.connection.config.name, item.remotePath, true);
        } else {
          const conn = await pickConnection(manager);
          const entered = await promptLine('Remote folder path', history.get(conn.config.name)[0] || '/');
          if (entered) await openFolderUri(conn.config.name, entered, true);
        }
      } catch (err) {
        logError('openRemoteFolderNewWindow', err);
      }
    }),

    vscode.commands.registerCommand('sshBridge.clearHistory', async (item?: HostItem | RecentFolderItem) => {
      const name = hostNameOf(item);
      if (name) {
        await history.clear(name);
      } else {
        const conn = await pickConnection(manager);
        await history.clear(conn.config.name);
      }
    }),

    vscode.commands.registerCommand('sshBridge.openTerminal', async (item?: HostItem | ActionItem | string) => {
      try {
        await openTerminal(hostNameOf(item));
      } catch (err) {
        logError('openTerminal', err);
      }
    }),

    vscode.commands.registerCommand('sshBridge.openTerminalHere', async (uri?: vscode.Uri) => {
      try {
        if (!uri || uri.scheme !== SCHEME) {
          throw new Error('Select a remote (ssh-remote://) file or folder');
        }
        await openTerminal(uri.authority, uri.path);
      } catch (err) {
        logError('openTerminalHere', err);
      }
    }),

    vscode.commands.registerCommand('sshBridge.runCommand', async (item?: HostItem | ActionItem | string) => {
      try {
        await runCommand(hostNameOf(item));
      } catch (err) {
        logError('runCommand', err);
      }
    }),

    vscode.commands.registerCommand('sshBridge.runCommandHere', async (uri?: vscode.Uri) => {
      try {
        if (!uri || uri.scheme !== SCHEME) {
          throw new Error('Select a remote (ssh-remote://) file or folder');
        }
        await runCommand(uri.authority, undefined, uri.path);
      } catch (err) {
        logError('runCommandHere', err);
      }
    }),

    vscode.commands.registerCommand('sshBridge.probeEnvironment', async (item?: HostItem | ActionItem | string) => {
      try {
        const conn = await pickConnection(manager, hostNameOf(item));
        await conn.connect();
        const agent = await getAgent(conn);
        if (!agent) {
          throw new Error('Remote agent is disabled (sshBridge.agent.enabled = false)');
        }
        const probe = await agent.probe();
        output.show(true);
        output.appendLine(`=== Remote environment: ${conn.config.name} (${agent.info.kind} agent) ===`);
        output.appendLine(`${probe.platform}/${probe.arch}  cwd=${probe.cwd}  PATH=${probe.path}`);
        for (const [tool, version] of Object.entries(probe.tools)) {
          if (version) output.appendLine(`  ${tool}: ${version}`);
        }
        output.appendLine(`Agent installed offline at: ${agent.info.remotePath}`);
      } catch (err) {
        logError('probeEnvironment', err);
      }
    }),

    vscode.commands.registerCommand('sshBridge.refresh', () => treeProvider.refresh()),

    vscode.commands.registerCommand('sshBridge.showApiDocs', () => {
      const panel = vscode.window.createWebviewPanel(
        'sshBridgeApiDocs',
        'SSH Bridge API',
        vscode.ViewColumn.One,
        {},
      );
      panel.webview.html = apiDocsHtml();
    }),

    vscode.workspace.onDidChangeWorkspaceFolders((event) => {
      for (const folder of event.added) {
        if (folder.uri.scheme === SCHEME) {
          void history.record(folder.uri.authority, folder.uri.path);
        }
      }
    }),
  );

  const api: SshBridgeApi = {
    version: EXTENSION_VERSION,
    scheme: SCHEME,
    onDidChangeConnections: manager.onDidChangeConnections,
    onDidChangeHistory: history.onDidChange,
    listConnections: () =>
      manager.list().map((c) => ({
        name: c.config.name,
        host: c.config.host,
        port: c.config.port ?? 22,
        username: c.config.username,
        connected: c.isConnected,
      })),
    connect: async (target) => {
      const conn = resolveConnection(manager, target);
      await conn.connect();
      return { name: conn.config.name, host: conn.config.host, connected: conn.isConnected };
    },
    disconnect: async (name) => {
      if (manager.has(name)) {
        const conn = manager.get(name);
        const cfg = { ...conn.config };
        agents.get(name)?.dispose();
        agents.delete(name);
        await conn.dispose();
        manager.register(cfg);
      }
    },
    execute: async (target: string, command: string, options?: ExecOptions) => {
      const conn = resolveConnection(manager, target);
      await conn.connect();
      const agent = await getAgent(conn).catch(() => null);
      return agent ? agent.exec(command, options) : conn.exec(command, options);
    },
    readFile: async (target: string, remotePath: string) => {
      const conn = await resolveForApi(manager, target);
      const sftp = await conn.sftp();
      return new Promise<Uint8Array>((resolve, reject) => {
        sftp.readFile(remotePath, (err, data) => {
          if (err) reject(err);
          else resolve(new Uint8Array(data));
        });
      });
    },
    writeFile: async (target: string, remotePath: string, content: Uint8Array) => {
      const conn = await resolveForApi(manager, target);
      const sftp = await conn.sftp();
      await fsProvider.ensureParentDirectory(sftp, remotePath);
      return new Promise<void>((resolve, reject) => {
        sftp.writeFile(remotePath, Buffer.from(content), (err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    },
    listDirectory: async (target: string, remotePath: string): Promise<RemoteEntry[]> => {
      const conn = await resolveForApi(manager, target);
      const sftp = await conn.sftp();
      return new Promise<RemoteEntry[]>((resolve, reject) => {
        sftp.readdir(remotePath, (err, entries) => {
          if (err) {
            reject(err);
            return;
          }
          resolve(
            entries
              .filter((e) => e.filename !== '.' && e.filename !== '..')
              .map((e) => {
                const mode = e.attrs.mode ?? 0;
                const kind = mode & 0o170000;
                return {
                  name: String(e.filename),
                  type: kind === 0o040000 ? 'directory' : kind === 0o120000 ? 'symlink' : kind === 0o100000 ? 'file' : 'unknown',
                  size: e.attrs.size ?? 0,
                  mtime: (e.attrs.mtime ?? 0) * 1000,
                  mode,
                };
              }),
          );
        });
      });
    },
    buildUri: (target: string, remotePath: string) =>
      vscode.Uri.from({ scheme: SCHEME, authority: target, path: remotePathOf(remotePath) }),
    getRecentFolders: (target: string) => history.get(target),
    recordRecentFolder: (target: string, remotePath: string) => history.record(target, remotePath),
    openRemoteFolder: (target: string, remotePath: string) => openFolderUri(target, remotePath),
    getAgentInfo: async (target: string): Promise<AgentInstallInfo | null> => {
      const conn = await resolveForApi(manager, target);
      if (!agentEnabled()) return null;
      await conn.connect();
      const agent = await getAgent(conn);
      return agent ? agent.info : null;
    },
    probeEnvironment: async (target: string): Promise<AgentProbe> => {
      const conn = await resolveForApi(manager, target);
      await conn.connect();
      const agent = await getAgent(conn);
      if (!agent) throw new Error('Remote agent is disabled');
      return agent.probe();
    },
  };

  output.appendLine(`SSH Bridge ${EXTENSION_VERSION} activated. URI scheme: ${SCHEME}://`);
  return api;
}

function resolveConnection(
  manager: SshConnectionManager,
  target: string | SshConnectionConfig,
): SshConnection {
  if (typeof target === 'string' && manager.has(target)) {
    return manager.get(target);
  }
  const cfg = SshConnectionManager.resolveConfig(target);
  return manager.has(cfg.name) ? manager.get(cfg.name) : manager.register(cfg);
}

async function resolveForApi(
  manager: SshConnectionManager,
  target: string,
): Promise<SshConnection> {
  const conn = resolveConnection(manager, target);
  await conn.connect();
  return conn;
}

export function deactivate(): void {
  // Disposables registered in ExtensionContext are cleaned up by VS Code.
}
