# Code-Server SSH Bridge

面向 code-server 的 Remote-SSH 风格 VSIX 插件：保存主机配置与历史目录、单击直接加载远程目录、内置离线远端 Agent、提供远程命令行与跨插件 API。

## 设计边界

code-server 官方 FAQ 明确：Remote Extensions（SSH / Containers / WSL）为闭源扩展，无法在 code-server 上运行原版 `ms-vscode-remote.remote-ssh`。本插件不依赖远程扩展宿主协议，而是在 code-server 主机的扩展宿主内通过 `ssh2` 直连目标服务器，并内置与 Remote-SSH 对等的使用体验：

| Remote-SSH 能力 | 本插件实现 |
| --- | --- |
| 保存 IP/端口/账号/密码或私钥 | `SSH Bridge: Add Host...` 写入 `settings.json` 的 `sshBridge.connections` |
| 历史打开目录、点击直接加载 | `globalState` 按主机持久化最近目录；树视图单击历史目录直接加载 `ssh-remote://` 工作区 |
| 首次连接安装 `.vscode-server` | 内置 Node/Shell Agent，首次连接经 SFTP 上传至 `~/.vscode-server/bridge/<version>/`，**目标机不联网下载** |
| 远程命令行 | 交互式 SSH PTY 终端 + 远程命令执行 + Explorer 右键「Open in Remote SSH Terminal」 |
| 其他扩展调用远程环境 | `SshBridgeApi` 暴露 `execute` / `probeEnvironment` / `readFile` / `writeFile` / `buildUri` |

**限制**：依赖本地 `workspaceFolder` 的语言服务（Pylance、rust-analyzer 等）不能直接作用于 `ssh-remote://` 虚拟目录；远程编译/运行请走终端或 API，如需完整 IntelliSense 可在目标服务器另部署 code-server 或使用 SSHFS 挂载。

## 安装

```bash
code-server --install-extension hslab.codeserver-ssh-bridge-0.2.0.vsix
```

## 使用

1. 左侧活动栏 **SSH Bridge → Remote Explorer**。
2. 点击 `+` 或命令 `SSH Bridge: Add Host...`，填写名称、IP、端口、用户名、密码/私钥；配置保存在 `settings.json`。
3. 单击主机节点连接；首次连接自动通过 SFTP 上传内置 Agent 到 `~/.vscode-server/bridge/0.2.0/`（离线，不联网），并写入 `manifest.json`（`source: vsix-offline`）。
4. 主机节点下显示历史目录，单击即直接加载远程目录；`Add Folder...` 可添加新目录；`Open Remote Terminal` 与 `Run Command...` 使用目标服务器本地命令行。
5. 在 Explorer 中右键 `ssh-remote://` 文件或目录，可「Open in Remote SSH Terminal」或「Run Command in Remote Directory」。

## 设置

```json
"sshBridge.connections": [
  {
    "name": "local-vm",
    "host": "<host-ip>",
    "port": 22,
    "username": "user",
    "password": "<your-password>"
  }
],
"sshBridge.agent.enabled": true,
"sshBridge.agent.installDir": "~/.vscode-server/bridge"
```

历史目录存于 code-server 的 `globalState`（不写入 `settings.json`）。密码明文存于用户设置，生产环境建议使用 `privateKeyPath`。

## 供其他扩展调用的 API

```ts
const ext = vscode.extensions.getExtension('hslab.codeserver-ssh-bridge');
const api = await ext.activate();

const res = await api.execute('local-vm', 'python3 /opt/app/train.py', {
  cwd: '/opt/app',
  env: { CUDA_VISIBLE_DEVICES: '0' },
  timeout: 60000,
});
const probe = await api.probeEnvironment('local-vm');
const bytes = await api.readFile('local-vm', '/etc/os-release');
const uri = api.buildUri('local-vm', '/tmp/hello.txt');
const viaFs = await vscode.workspace.fs.readFile(uri);
```

完整接口见 `src/types.ts` 的 `SshBridgeApi`；跨插件调用示例见 `examples/api-consumer/`。

## 构建

```bash
npm install
npm run compile
npm run package
```
