import * as vscode from 'vscode';
import type { SshBridgeApi } from '../../../src/types';

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('SSH Bridge Demo');
  context.subscriptions.push(output);

  context.subscriptions.push(
    vscode.commands.registerCommand('sshBridgeDemo.callRemoteEnv', async () => {
      const ext = vscode.extensions.getExtension<SshBridgeApi>('hslab.codeserver-ssh-bridge');
      if (!ext) {
        void vscode.window.showErrorMessage('SSH Bridge is not installed');
        return;
      }
      const api = await ext.activate();
      const target = api.listConnections()[0]?.name ?? 'local-vm';

      // 1) Run a command using the remote host's own toolchain
      const result = await api.execute(target, 'uname -srm && python3 --version && node -v');
      output.appendLine(`[${target}] exit=${result.code}`);
      output.appendLine(result.stdout.trimEnd());

      // 2) Read a remote file through the bridge API
      const osRelease = Buffer.from(await api.readFile(target, '/etc/os-release')).toString('utf8');
      output.appendLine('--- /etc/os-release ---');
      output.appendLine(osRelease.trimEnd());

      // 3) Read the same remote file through the standard vscode.workspace.fs API
      const uri = api.buildUri(target, '/etc/os-release');
      const viaFs = await vscode.workspace.fs.readFile(uri);
      output.appendLine(`vscode.workspace.fs read ${viaFs.byteLength} bytes via ${uri.toString()}`);

      output.show(true);
      void vscode.window.showInformationMessage(`SSH Bridge Demo: remote env OK (${target})`);
    }),
  );
}

export function deactivate(): void {}
