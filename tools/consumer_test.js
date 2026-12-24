/** Verifies cross-extension API invocation on the code-server host. */
const Module = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const settings = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.local/share/code-server/User/settings.json'), 'utf8'));
class EventEmitter { constructor() { this.l = []; this.event = (fn) => { this.l.push(fn); return { dispose() {} }; }; } fire(d) { this.l.forEach((f) => f(d)); } dispose() {} }
class Disposable { constructor(fn) { this._fn = fn; } dispose() { this._fn?.(); } }
class ThemeIcon { constructor(id) { this.id = id; } }
class ThemeColor { constructor(id) { this.id = id; } }
class TreeItem { constructor(label, state) { this.label = label; this.collapsibleState = state; } }
class FileSystemError extends Error {
  constructor(code, msg) { super(msg || code); this.code = code; }
  static FileNotFound(u) { return new FileSystemError('FileNotFound', String(u)); }
  static FileExists(u) { return new FileSystemError('FileExists', String(u)); }
  static NoPermissions(u) { return new FileSystemError('NoPermissions', String(u)); }
  static Unavailable(m) { return new FileSystemError('Unavailable', m); }
}
const Uri = { from: (p) => ({ ...p, toString: () => `${p.scheme}://${p.authority}${p.path}` }) };
const handlers = {};
const lines = [];
const vscodeStub = {
  EventEmitter, Disposable, ThemeIcon, ThemeColor, TreeItem, Uri, FileSystemError,
  FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
  FileChangeType: { Changed: 1, Created: 2, Deleted: 3 },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  ViewColumn: { One: 1 },
  workspace: {
    getConfiguration: (s) => ({ get: (k, d) => (settings[`${s}.${k}`] !== undefined ? settings[`${s}.${k}`] : d) }),
    onDidChangeConfiguration: () => new Disposable(() => {}),
    registerFileSystemProvider: (scheme, p) => { provider = p; return new Disposable(() => {}); },
    updateWorkspaceFolders: () => true,
    workspaceFolders: [],
    fs: {
      readFile: async (uri) => {
        if (!provider) throw new Error('No FileSystemProvider');
        return provider.readFile(uri);
      },
    },
  },
  window: {
    createOutputChannel: () => ({ appendLine: (s) => lines.push(s), show() {}, dispose() {} }),
    registerTreeDataProvider: () => new Disposable(() => {}),
    showInformationMessage: () => {}, showErrorMessage: () => {},
  },
  commands: { registerCommand: (id, fn) => { handlers[id] = fn; return new Disposable(() => {}); }, executeCommand: () => {} },
  extensions: { getExtension: () => null },
};
let provider = null;
const orig = Module._load;
Module._load = function (req) {
  if (req === 'vscode') return vscodeStub;
  return orig.apply(this, arguments);
};

const extRoot = path.join(os.homedir(), '.local/share/code-server/extensions');
const bridge = require(path.join(extRoot, 'hslab.codeserver-ssh-bridge-0.1.0/dist/extension.js'));
const api = bridge.activate({ subscriptions: [] });
vscodeStub.extensions.getExtension = (id) => (id === 'hslab.codeserver-ssh-bridge' ? { activate: async () => api } : null);
const demo = require(path.join(extRoot, 'hslab.ssh-bridge-api-demo-0.1.0/dist/extension.js'));
demo.activate({ subscriptions: [] });

(async () => {
  await handlers['sshBridgeDemo.callRemoteEnv']();
  console.log(lines.join('\n'));
  const ok = lines.some((l) => l.includes('Linux')) && lines.some((l) => l.includes('Python 3.')) && lines.some((l) => l.includes('vscode.workspace.fs read'));
  if (!ok) {
    console.error('CONSUMER TEST FAILED');
    process.exit(1);
  }
  console.log('\nCONSUMER CROSS-EXTENSION API TEST PASSED');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
