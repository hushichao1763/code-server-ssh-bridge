/**
 * Runtime smoke test for Code-Server SSH Bridge v0.2.0 on the code-server host.
 * Injects a minimal `vscode` API stub, activates the bundled extension, and
 * exercises offline agent installation, host/history management, one-click
 * folder loading, SFTP, PTY and cross-extension API.
 */
const Module = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const settingsPath = path.join(os.homedir(), '.local/share/code-server/User/settings.json');
const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
// Force a clean first-install test of the offline agent upload.
fs.rmSync(path.join(os.homedir(), '.vscode-server/bridge/0.2.0'), { recursive: true, force: true });
const memento = {};

class EventEmitter {
  constructor() { this.listeners = []; this.event = (fn) => { this.listeners.push(fn); return { dispose() {} }; }; }
  fire(data) { for (const fn of this.listeners) fn(data); }
  dispose() { this.listeners = []; }
}
class Disposable { constructor(fn) { this._fn = fn; } dispose() { this._fn?.(); } }
class ThemeIcon { constructor(id, color) { this.id = id; this.color = color; } }
class ThemeColor { constructor(id) { this.id = id; } }
class TreeItem {
  constructor(label, collapsibleState) { this.label = label; this.collapsibleState = collapsibleState; }
}
class FileSystemError extends Error {
  constructor(code, msg) { super(msg || code); this.code = code; }
  static FileNotFound(uri) { return new FileSystemError('FileNotFound', String(uri)); }
  static FileExists(uri) { return new FileSystemError('FileExists', String(uri)); }
  static NoPermissions(uri) { return new FileSystemError('NoPermissions', String(uri)); }
  static Unavailable(msg) { return new FileSystemError('Unavailable', msg); }
}
const Uri = {
  from(parts) {
    return {
      scheme: parts.scheme, authority: parts.authority, path: parts.path, name: parts.name,
      toString() { return `${parts.scheme}://${parts.authority}${parts.path}`; },
    };
  },
};

let registeredFsProvider = null;
const registeredCommands = [];
const commandHandlers = {};
const outputLines = [];
const configUpdates = [];
const workspaceFolders = [];
const workspaceChangeEmitter = new EventEmitter();

const vscodeStub = {
  EventEmitter, Disposable, ThemeIcon, ThemeColor, TreeItem, Uri, FileSystemError,
  FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
  FileChangeType: { Changed: 1, Created: 2, Deleted: 3 },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  ConfigurationTarget: { Global: 1, Workspace: 2 },
  ViewColumn: { One: 1 },
  workspace: {
    get workspaceFolders() { return workspaceFolders; },
    getConfiguration(section) {
      return {
        get(key, def) {
          const full = `${section}.${key}`;
          return Object.prototype.hasOwnProperty.call(settings, full) ? settings[full] : def;
        },
        async update(key, value) {
          settings[`${section}.${key}`] = value;
          configUpdates.push(`${section}.${key}`);
          fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
        },
      };
    },
    onDidChangeConfiguration: () => new Disposable(() => {}),
    onDidChangeWorkspaceFolders: workspaceChangeEmitter.event,
    registerFileSystemProvider(scheme, provider) { registeredFsProvider = { scheme, provider }; return new Disposable(() => {}); },
    updateWorkspaceFolders(start, delCount, ...add) {
      workspaceFolders.splice(start, delCount, ...add);
      workspaceChangeEmitter.fire({ added: add, removed: [] });
      return true;
    },
  },
  window: {
    createOutputChannel() { return { appendLine: (s) => outputLines.push(s), show() {}, dispose() {} }; },
    createTerminal(options) { return { options, show() {}, dispose() {} }; },
    registerTreeDataProvider() { return new Disposable(() => {}); },
    showInformationMessage() {}, showErrorMessage() {}, showQuickPick() {}, showInputBox() {},
    createWebviewPanel() { return { webview: {} }; },
  },
  commands: {
    registerCommand(id, fn) { registeredCommands.push(id); commandHandlers[id] = fn; return new Disposable(() => {}); },
    executeCommand() {},
  },
  extensions: { getExtension: () => null },
};

const originalLoad = Module._load;
Module._load = function (request) {
  if (request === 'vscode') return vscodeStub;
  return originalLoad.apply(this, arguments);
};

const extDir = path.join(os.homedir(), '.local/share/code-server/extensions/hslab.codeserver-ssh-bridge-0.2.0');
const ext = require(path.join(extDir, 'dist/extension.js'));
const api = ext.activate({
  subscriptions: [],
  extensionPath: extDir,
  globalState: {
    get: (k, def) => (Object.prototype.hasOwnProperty.call(memento, k) ? memento[k] : def),
    update: async (k, v) => { memento[k] = v; },
  },
});

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg);
  console.log('PASS:', msg);
}

(async () => {
  console.log('=== activation ===');
  assert(api.version === '0.2.0', 'api version 0.2.0');
  assert(api.scheme === 'ssh-remote', 'uri scheme');
  assert(registeredFsProvider && registeredFsProvider.scheme === 'ssh-remote', 'FileSystemProvider registered');
  assert(registeredCommands.includes('sshBridge.addHost') && registeredCommands.includes('sshBridge.openRecentFolder'), 'Remote-SSH style commands registered (' + registeredCommands.length + ')');

  console.log('=== offline remote agent ===');
  const conn = await api.connect('local-vm');
  assert(conn.connected === true, 'connect configured host local-vm');
  const info = await api.getAgentInfo('local-vm');
  assert(info && info.kind === 'node' && info.version === '0.2.0', 'Node agent installed offline from VSIX');
  assert(info.remotePath === '/home/user/.vscode-server/bridge/0.2.0/agent.js', 'agent installed at ~/.vscode-server/bridge/0.2.0/agent.js');
  assert(fs.existsSync(info.remotePath), 'agent file exists on remote host');
  assert(info.uploaded === true, 'agent uploaded via SFTP on first connect');
  const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(info.remotePath), 'manifest.json'), 'utf8'));
  assert(manifest.source === 'vsix-offline', 'manifest confirms offline VSIX source (no remote download)');

  const probe = await api.probeEnvironment('local-vm');
  assert(probe.tools.python3 && probe.tools.python3.includes('Python 3.'), 'agent probes remote python3');
  assert(probe.tools.node && probe.tools.node.startsWith('v'), 'agent probes remote node');
  assert(probe.tools.gcc && probe.tools.gcc.includes('gcc'), 'agent probes remote gcc');
  console.log('PROBE:', probe.platform, probe.arch, 'node=' + probe.tools.node, 'python3=' + probe.tools.python3, 'gcc=' + probe.tools.gcc);

  console.log('=== remote environment via agent ===');
  const env = await api.execute('local-vm', 'uname -srm && python3 --version && id -un');
  assert(env.code === 0 && env.stdout.includes('Linux') && env.stdout.includes('Python 3.') && env.stdout.includes('user'), 'api.execute via remote agent returns real host toolchain');

  console.log('=== history persistence & one-click folder ===');
  assert(api.getRecentFolders('local-vm').length === 0, 'no history initially');
  await api.recordRecentFolder('local-vm', '/home/user');
  await api.recordRecentFolder('local-vm', '/tmp');
  let recent = api.getRecentFolders('local-vm');
  assert(recent.length === 2 && recent[0] === '/tmp' && recent[1] === '/home/user', 'recent folders LRU order');
  await api.recordRecentFolder('local-vm', '/tmp');
  recent = api.getRecentFolders('local-vm');
  assert(recent.length === 2 && recent[0] === '/tmp', 'recent folders dedup');
  assert(memento['sshBridge.recentFolders'] && memento['sshBridge.recentFolders']['local-vm'], 'history stored in globalState');

  await commandHandlers['sshBridge.openRecentFolder']('local-vm', '/home/user');
  assert(workspaceFolders.length === 1 && workspaceFolders[0].uri.toString() === 'ssh-remote://local-vm/home/user', 'single click loads remote folder directly');
  assert(api.getRecentFolders('local-vm')[0] === '/home/user', 'opening a folder refreshes history order');

  console.log('=== SFTP & FileSystemProvider ===');
  const testFile = '/tmp/ssb-smoke/marker.txt';
  await api.writeFile('local-vm', testFile, Buffer.from('hello-from-ssh-bridge\n'));
  assert(Buffer.from(await api.readFile('local-vm', testFile)).toString('utf8') === 'hello-from-ssh-bridge\n', 'api writeFile/readFile roundtrip');
  const entries = await api.listDirectory('local-vm', '/tmp/ssb-smoke');
  assert(entries.some((e) => e.name === 'marker.txt' && e.type === 'file'), 'api listDirectory');
  const p = registeredFsProvider.provider;
  const uri = api.buildUri('local-vm', testFile);
  assert((await p.stat(uri)).type === 1, 'fs.stat');
  assert(Buffer.from(await p.readFile(uri)).toString('utf8') === 'hello-from-ssh-bridge\n', 'fs.readFile');
  await p.writeFile(api.buildUri('local-vm', '/tmp/ssb-smoke/vfs.txt'), Buffer.from('vfs-ok'), { create: true, overwrite: true });
  assert(Buffer.from(await p.readFile(api.buildUri('local-vm', '/tmp/ssb-smoke/vfs.txt'))).toString() === 'vfs-ok', 'fs.writeFile');

  console.log('=== terminal ===');
  let terminalCreated = null;
  vscodeStub.window.createTerminal = (opts) => { terminalCreated = opts; return { show() {}, dispose() {} }; };
  vscodeStub.window.showQuickPick = async (items) => items[0];
  await commandHandlers['sshBridge.openTerminal']();
  const pty = terminalCreated?.pty;
  assert(!!pty && typeof pty.handleInput === 'function', 'createTerminal received SshPseudoterminal');
  let termBuffer = '';
  pty.onDidWrite((chunk) => { termBuffer += chunk; });
  await pty.open({ columns: 100, rows: 30 });
  await new Promise((r) => setTimeout(r, 500));
  pty.handleInput('echo SSB_PTY_OK\r');
  const deadline = Date.now() + 5000;
  while (!termBuffer.includes('SSB_PTY_OK') && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert(termBuffer.includes('SSB_PTY_OK'), 'interactive PTY executes remote command');
  pty.setDimensions({ columns: 120, rows: 40 });
  pty.close();

  console.log('=== cleanup ===');
  await p.delete(api.buildUri('local-vm', '/tmp/ssb-smoke'), { recursive: true });
  await api.disconnect('local-vm');
  assert(api.listConnections()[0].connected === false, 'disconnect');
  console.log('\nALL V0.2.0 SMOKE TESTS PASSED');
  process.exit(0);
})().catch((err) => {
  console.error('SMOKE TEST FAILED:', err);
  console.error('OUTPUT LOG:', outputLines.join('\n'));
  process.exit(1);
});
