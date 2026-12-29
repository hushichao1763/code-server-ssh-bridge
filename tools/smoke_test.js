/**
 * Runtime smoke test for Code-Server SSH Bridge v0.3.2 on the code-server host.
 * Injects a `vscode` API stub, activates the installed extension, and verifies:
 * offline agent, terminal auto-takeover, offline SSHFS file:// workspace,
 * live QuickPick folder browser, tree cache prewarming, Chinese localization,
 * settings button, inline delete buttons, SFTP/PTY and cross-extension API.
 */
const Module = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const cp = require('node:child_process');

const VERSION = '0.3.2';
const settingsPath = path.join(os.homedir(), '.local/share/code-server/User/settings.json');
const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
fs.rmSync(path.join(os.homedir(), '.vscode-server/bridge', VERSION), { recursive: true, force: true });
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
  file(p) {
    return { scheme: 'file', authority: '', path: p, fsPath: p, toString() { return 'file://' + p; } };
  },
};

let registeredFsProvider = null;
const registeredCommands = [];
const commandHandlers = {};
const outputLines = [];
const workspaceFolders = [];
const terminals = [];
const workspaceChangeEmitter = new EventEmitter();
const terminalOpenEmitter = new EventEmitter();
const terminalCloseEmitter = new EventEmitter();
let quickPickInstance = null;
let executedCommands = [];

function makeTerminal(options) {
  const term = {
    name: options?.name || 'local-bash',
    options,
    exitStatus: undefined,
    sent: [],
    shown: false,
    disposed: false,
    show() { this.shown = true; },
    sendText(text) { this.sent.push(text); },
    dispose() { this.disposed = true; terminalCloseEmitter.fire(this); },
  };
  terminals.push(term);
  terminalOpenEmitter.fire(term);
  return term;
}

function makeQuickPick() {
  const qp = {
    items: [], activeItems: [], selectedItems: [], value: '', busy: false,
    _change: new EventEmitter(), _accept: new EventEmitter(), _hide: new EventEmitter(),
    onDidChangeValue: null, onDidAccept: null, onDidHide: null,
    show() {}, hide() { this._hide.fire(); }, dispose() {},
  };
  qp.onDidChangeValue = qp._change.event;
  qp.onDidAccept = qp._accept.event;
  qp.onDidHide = qp._hide.event;
  quickPickInstance = qp;
  return qp;
}

const vscodeStub = {
  env: { language: 'zh-cn' },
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
    get terminals() { return terminals; },
    onDidOpenTerminal: terminalOpenEmitter.event,
    onDidCloseTerminal: terminalCloseEmitter.event,
    createOutputChannel() { return { appendLine: (s) => outputLines.push(s), show() {}, dispose() {} }; },
    createTerminal(options) { return makeTerminal(options); },
    createQuickPick() { return makeQuickPick(); },
    registerTreeDataProvider() { return new Disposable(() => {}); },
    showInformationMessage() {}, showErrorMessage() {}, showQuickPick() {}, showInputBox() {},
    showWarningMessage: async () => '移除',
    createWebviewPanel() { return { webview: {} }; },
  },
  commands: {
    registerCommand(id, fn) { registeredCommands.push(id); commandHandlers[id] = fn; return new Disposable(() => {}); },
    async executeCommand(id, ...args) {
      executedCommands.push([id, args]);
      if (id === 'workbench.action.terminal.newLocal' || id === 'workbench.action.terminal.new') {
        return makeTerminal({ name: 'explicit-local' });
      }
    },
    async getCommands() { return ['workbench.action.openSettingsJson', 'workbench.action.terminal.newLocal']; },
  },
  extensions: { getExtension: () => null },
};

const originalLoad = Module._load;
Module._load = function (request) {
  if (request === 'vscode') return vscodeStub;
  return originalLoad.apply(this, arguments);
};

// A local terminal that must be closed by automatic takeover.
makeTerminal({ name: 'bash' });

const extDir = path.join(os.homedir(), `.local/share/code-server/extensions/hslab.codeserver-ssh-bridge-${VERSION}`);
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  console.log('=== activation & localization ===');
  assert(api.version === VERSION, `api version ${VERSION}`);
  assert(api.scheme === 'ssh-remote', 'uri scheme');
  assert(registeredFsProvider && registeredFsProvider.scheme === 'ssh-remote', 'FileSystemProvider registered');
  assert(registeredCommands.length >= 20, 'commands registered (' + registeredCommands.length + ')');
  const nlsPkg = JSON.parse(fs.readFileSync(path.join(extDir, 'package.nls.zh-cn.json'), 'utf8'));
  const langBundle = JSON.parse(fs.readFileSync(path.join(extDir, 'l10n/bundle.l10n.zh-cn.json'), 'utf8'));
  assert(nlsPkg['command.addFolder'] === '添加远程文件夹...', 'Chinese package.nls loaded');
  assert(langBundle['Enter a remote path or select a folder below (updates as you type)'].includes('实时更新'), 'Chinese runtime bundle loaded');
  assert(fs.existsSync(path.join(extDir, 'bin/sshfs-linux-amd64')), 'bundled offline sshfs binary in VSIX');

  console.log('=== UI title bar, inline delete buttons & Chinese Connect ===');
  const pkg = JSON.parse(fs.readFileSync(path.join(extDir, 'package.json'), 'utf8'));
  const menuItems = pkg.contributes.menus['view/item/context'];
  const cmdOf = (id) => pkg.contributes.commands.find((c) => c.command === id);
  assert(executedCommands.some(([id, args]) => id === 'setContext' && args[0] === 'sshBridge.zh' && args[1] === true), 'Chinese mode context sshBridge.zh set');
  assert(pkg.contributes.menus['view/title'].some((m) => m.command === 'sshBridge.openSettings' && m.group === 'navigation@3'), 'settings button in view title');
  assert(cmdOf('sshBridge.openSettings').icon === '$(gear)', 'settings button uses gear icon');
  assert(menuItems.some((m) => m.command === 'sshBridge.removeHost' && m.group === 'inline@2'), 'remove host inline button');
  assert(cmdOf('sshBridge.removeHost').icon === '$(trash)', 'remove host uses trash icon');
  assert(menuItems.some((m) => m.command === 'sshBridge.removeRecentFolder' && m.group === 'inline@1'), 'remove recent folder inline button');
  assert(cmdOf('sshBridge.removeRecentFolder').icon === '$(trash)', 'remove folder uses trash icon');
  assert(menuItems.some((m) => m.command === 'sshBridge.connectZh' && m.group === 'inline@1' && m.when.includes('sshBridge.zh')), 'Chinese inline Connect button');
  assert(cmdOf('sshBridge.connectZh').title === '%command.connectZh%' && nlsPkg['command.connectZh'] === '连接', 'Chinese Connect title is 连接');
  assert(pkg.contributes.menus.commandPalette.some((m) => m.command === 'sshBridge.connectZh' && m.when === 'sshBridge.zh'), 'commandPalette switches to 连接 in Chinese mode');
  assert(registeredCommands.includes('sshBridge.connectZh') && registeredCommands.includes('sshBridge.removeRecentFolder') && registeredCommands.includes('sshBridge.openSettings'), 'new commands registered');
  await commandHandlers['sshBridge.openSettings']();
  assert(executedCommands.some(([id]) => id === 'workbench.action.openSettingsJson'), 'settings button opens user settings.json');

  console.log('=== terminal auto-takeover ===');
  const takeoverDeadline = Date.now() + 15000;
  while (!terminals.some((t) => t.name.startsWith('SSH: local-vm')) && Date.now() < takeoverDeadline) {
    await sleep(150);
  }
  const remoteTerm = terminals.find((t) => t.name.startsWith('SSH: local-vm'));
  assert(!!remoteTerm, 'remote SSH terminal opened automatically on activation');
  assert(remoteTerm.shown && remoteTerm.disposed === false, 'remote terminal focused');
  assert(terminals.find((t) => t.name === 'bash').disposed === true, 'pre-existing local terminal closed by takeover');
  assert(!!remoteTerm.options.pty && typeof remoteTerm.options.pty.handleInput === 'function', 'takeover terminal uses SshPseudoterminal');
  const pty = remoteTerm.options.pty;
  let termBuffer = '';
  pty.onDidWrite((chunk) => { termBuffer += chunk; });
  await pty.open({ columns: 100, rows: 30 });
  await sleep(400);
  pty.handleInput('echo SSB_PTY_OK\r');
  const ptyDeadline = Date.now() + 5000;
  while (!termBuffer.includes('SSB_PTY_OK') && Date.now() < ptyDeadline) {
    await sleep(100);
  }
  assert(termBuffer.includes('SSB_PTY_OK'), 'interactive PTY executes remote command');
  pty.setDimensions({ columns: 120, rows: 40 });
  pty.close();

  console.log('=== connection-state-driven terminal mode ===');
  assert(registeredCommands.includes('sshBridge.openLocalTerminal'), 'explicit local terminal command registered');
  assert(nlsPkg['command.openLocalTerminal'] === '打开本机终端', 'Chinese local terminal command title');
  const remoteCountBefore = terminals.filter((t) => t.name.startsWith('SSH: ')).length;
  const autoRedirected = makeTerminal({ name: 'new-local-1' });
  await sleep(250);
  const remoteTerms = terminals.filter((t) => t.name.startsWith('SSH: '));
  assert(autoRedirected.disposed === true, 'new local terminal disposed in remote mode');
  assert(remoteTerms.length === remoteCountBefore + 1, 'new remote terminal window opened instead of refocusing old one');
  assert(remoteTerms[remoteTerms.length - 1].shown === true, 'new remote terminal focused');
  await commandHandlers['sshBridge.openLocalTerminal']();
  await sleep(250);
  const explicitLocal = terminals.find((t) => t.name === 'explicit-local');
  assert(!!explicitLocal && explicitLocal.disposed === false, 'explicit local terminal bypasses remote redirection');
  assert(executedCommands.some(([id]) => id === 'workbench.action.terminal.newLocal'), 'openLocalTerminal invokes native local terminal command');

  console.log('=== offline remote agent ===');
  const conn = await api.connect('local-vm');
  assert(conn.connected === true, 'connect configured host local-vm');
  const info = await api.getAgentInfo('local-vm');
  assert(info && info.kind === 'node' && info.version === VERSION, 'Node agent installed offline from VSIX');
  assert(info.remotePath === `/home/user/.vscode-server/bridge/${VERSION}/agent.js`, 'agent installed at ~/.vscode-server/bridge/' + VERSION + '/agent.js');
  assert(fs.existsSync(info.remotePath), 'agent file exists on remote host');
  assert(info.uploaded === true, 'agent uploaded via SFTP on first connect');
  const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(info.remotePath), 'manifest.json'), 'utf8'));
  assert(manifest.source === 'vsix-offline', 'manifest confirms offline VSIX source (no remote download)');
  const probe = await api.probeEnvironment('local-vm');
  assert(probe.tools.python3 && probe.tools.python3.includes('Python 3.'), 'agent probes remote python3');
  assert(probe.tools.node && probe.tools.node.startsWith('v'), 'agent probes remote node');
  const env = await api.execute('local-vm', 'uname -srm && python3 --version && id -un');
  assert(env.code === 0 && env.stdout.includes('Linux') && env.stdout.includes('Python 3.'), 'api.execute via remote agent');

  console.log('=== offline SSHFS file:// workspace & Chinese folder ===');
  const zhDir = '/home/user/中文目录测试';
  fs.mkdirSync(path.join(zhDir, '子目录'), { recursive: true });
  fs.writeFileSync(path.join(zhDir, '中文文件.txt'), '中文内容', 'utf8');
  const mountPoint = await api.mountRemoteFolder('local-vm', zhDir);
  assert(!!mountPoint && fs.existsSync(mountPoint), 'offline sshfs mounted remote folder');
  const mounts = fs.readFileSync('/proc/mounts', 'utf8');
  assert(mounts.includes(mountPoint) && mounts.includes('fuse.sshfs'), '/proc/mounts shows fuse.sshfs mount');
  assert(fs.readFileSync(path.join(mountPoint, '中文文件.txt'), 'utf8') === '中文内容', 'Chinese filename and content readable via file:// mount');
  assert(workspaceFolders.some((f) => f.uri.scheme === 'file' && f.uri.path === mountPoint), 'file:// workspace folder added (no virtual workspace warning)');
  assert(remoteTerm.sent.some((s) => s.includes('cd ') && s.includes('中文目录测试')), 'remote terminal cwd switched to opened folder');
  await api.unmountRemoteFolder(mountPoint);
  assert(!fs.readFileSync('/proc/mounts', 'utf8').includes(mountPoint), 'unmount succeeded');

  console.log('=== live QuickPick folder browser ===');
  void commandHandlers['sshBridge.addFolder']('local-vm');
  const qpDeadline = Date.now() + 5000;
  while (!quickPickInstance && Date.now() < qpDeadline) {
    await sleep(100);
  }
  assert(!!quickPickInstance, 'QuickPick created for Add Remote Folder');
  quickPickInstance._change.fire('/home/user/中文目');
  await sleep(350);
  assert(quickPickInstance.items.some((i) => i.label === '中文目录测试/' && i.itemKind === 'directory'), 'typing updates folder list in real time (Chinese directory)');
  const dirItem = quickPickInstance.items.find((i) => i.label === '中文目录测试/');
  quickPickInstance.activeItems = [dirItem];
  quickPickInstance._accept.fire();
  await sleep(350);
  assert(quickPickInstance.value === '/home/user/中文目录测试/', 'selecting a directory drills into it');
  assert(quickPickInstance.items.some((i) => i.label === '子目录/'), 'children of selected directory listed');
  quickPickInstance._hide.fire();

  console.log('=== history persistence & one-click folder ===');
  assert(api.getRecentFolders('local-vm')[0] === '/home/user/中文目录测试', 'mounted folder recorded in history');
  await commandHandlers['sshBridge.clearHistory']('local-vm');
  assert(api.getRecentFolders('local-vm').length === 0, 'history cleared');
  await api.recordRecentFolder('local-vm', '/home/user');
  await api.recordRecentFolder('local-vm', '/tmp');
  let recent = api.getRecentFolders('local-vm');
  assert(recent.length === 2 && recent[0] === '/tmp' && recent[1] === '/home/user', 'recent folders LRU order');
  await api.recordRecentFolder('local-vm', '/tmp');
  recent = api.getRecentFolders('local-vm');
  assert(recent.length === 2 && recent[0] === '/tmp', 'recent folders dedup');
  assert(memento['sshBridge.recentFolders'] && memento['sshBridge.recentFolders']['local-vm'], 'history stored in globalState');
  await commandHandlers['sshBridge.removeRecentFolder']({
    connection: { config: { name: 'local-vm' } },
    remotePath: '/tmp',
  });
  assert(api.getRecentFolders('local-vm').join(',') === '/home/user', 'inline delete removes single recent folder');
  await commandHandlers['sshBridge.openRecentFolder']('local-vm', '/home/user');
  assert(workspaceFolders.some((f) => f.uri.scheme === 'file' && f.uri.path.includes('/mounts/local-vm/')), 'single click loads remote folder as local file:// workspace via SSHFS');

  console.log('=== tree cache prewarming & fast click ===');
  const p = registeredFsProvider.provider;
  const rootUri = api.buildUri('local-vm', '/home/user/中文目录测试');
  workspaceFolders.push({ uri: rootUri, name: 'local-vm:/home/user/中文目录测试' });
  workspaceChangeEmitter.fire({ added: [{ uri: rootUri }], removed: [] });
  const warmDeadline = Date.now() + 10000;
  while (api.getTreeCacheStats().warmed === 0 && Date.now() < warmDeadline) {
    await sleep(150);
  }
  const cacheStats = api.getTreeCacheStats();
  assert(cacheStats.warmed > 0, 'background tree prewarm active (warmed=' + cacheStats.warmed + ', queued=' + cacheStats.queued + ')');
  const t0 = Date.now();
  const entries1 = await p.readDirectory(rootUri);
  const t1 = Date.now();
  const entries2 = await p.readDirectory(rootUri);
  const t2 = Date.now();
  assert(entries1.some(([name]) => name === '中文文件.txt'), 'readDirectory returns Chinese file');
  assert(t2 - t1 <= t1 - t0 + 20, 'cached click is instant (first=' + (t1 - t0) + 'ms, cached=' + (t2 - t1) + 'ms)');

  console.log('=== SFTP API & FileSystemProvider ===');
  const testFile = '/tmp/ssb-smoke/marker.txt';
  await api.writeFile('local-vm', testFile, Buffer.from('hello-from-ssh-bridge\n'));
  assert(Buffer.from(await api.readFile('local-vm', testFile)).toString('utf8') === 'hello-from-ssh-bridge\n', 'api writeFile/readFile roundtrip');
  const listed = await api.listDirectory('local-vm', '/tmp/ssb-smoke');
  assert(listed.some((e) => e.name === 'marker.txt' && e.type === 'file'), 'api listDirectory');
  const uri = api.buildUri('local-vm', testFile);
  assert((await p.stat(uri)).type === 1, 'fs.stat');
  await p.writeFile(api.buildUri('local-vm', '/tmp/ssb-smoke/vfs.txt'), Buffer.from('vfs-ok'), { create: true, overwrite: true });
  assert(Buffer.from(await p.readFile(api.buildUri('local-vm', '/tmp/ssb-smoke/vfs.txt'))).toString() === 'vfs-ok', 'fs.writeFile');

  console.log('=== inline delete host ===');
  const originalConnections = JSON.parse(JSON.stringify(settings['sshBridge.connections']));
  settings['sshBridge.connections'] = [
    ...originalConnections,
    { name: 'temp-host', host: '127.0.0.1', port: 22, username: 'user', password: originalConnections[0].password },
  ];
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
  await api.connect({ name: 'temp-host', host: '127.0.0.1', port: 22, username: 'user', password: originalConnections[0].password });
  await api.recordRecentFolder('temp-host', '/tmp');
  assert(api.listConnections().some((c) => c.name === 'temp-host' && c.connected), 'temporary host connected before removal');
  await commandHandlers['sshBridge.removeHost']({ connection: { config: { name: 'temp-host' } } });
  assert(!settings['sshBridge.connections'].some((c) => c.name === 'temp-host'), 'inline delete removes host from settings.json');
  assert(!memento['sshBridge.recentFolders'] || !memento['sshBridge.recentFolders']['temp-host'], 'host removal clears its folder history');
  settings['sshBridge.connections'] = originalConnections;
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));

  console.log('=== local mode after disconnect & cleanup ===');
  await p.delete(api.buildUri('local-vm', '/tmp/ssb-smoke'), { recursive: true });
  fs.rmSync(zhDir, { recursive: true, force: true });
  await api.disconnect('local-vm');
  assert(api.listConnections()[0].connected === false, 'disconnect');
  await sleep(100);
  const remoteCountAtDisconnect = terminals.filter((t) => t.name.startsWith('SSH: ')).length;
  const localAfterDisconnect = makeTerminal({ name: 'local-after-disconnect' });
  await sleep(250);
  assert(localAfterDisconnect.disposed === false, 'local terminal untouched when SSH disconnected');
  assert(terminals.filter((t) => t.name.startsWith('SSH: ')).length === remoteCountAtDisconnect, 'no new remote terminal when disconnected');
  console.log('\nALL V0.3.2 SMOKE TESTS PASSED');
  process.exit(0);
})().catch((err) => {
  console.error('SMOKE TEST FAILED:', err);
  console.error('OUTPUT LOG:', outputLines.join('\n'));
  process.exit(1);
});
