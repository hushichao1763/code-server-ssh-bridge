# Code-Server SSH Bridge

面向 code-server 的 Remote-SSH 风格 VSIX 插件：主机配置与历史目录、启动自动接管远程终端、离线 SSHFS 挂载、实时目录浏览、后台文件树预热、中文支持，以及跨插件 API。

## 设计边界

code-server 官方 FAQ 明确：Remote Extensions（SSH / Containers / WSL）为闭源扩展，无法在 code-server 上运行原版 `ms-vscode-remote.remote-ssh`。本插件不依赖远程扩展宿主协议，而是在 code-server 主机的扩展宿主内通过 `ssh2` 直连目标服务器：

| Remote-SSH 能力 | 本插件实现 |
| --- | --- |
| 保存 IP/端口/账号/密码或私钥 | `SSH Bridge: 添加主机...` 写入 `settings.json` 的 `sshBridge.connections` |
| 历史打开目录、点击直接加载 | `globalState` 按主机持久化最近目录；树视图单击历史目录立即通过 SSHFS 挂载为本地 `file://` 工作区 |
| 终端接管 | 按 SSH 连接状态切换：已连接远程时自动打开远程 SSH PTY 并接管，新建终端打开新的远程终端窗口；断开后恢复本机终端；`SSH Bridge: 打开本机终端` 可显式打开本机终端 |
| 首次连接安装 `.vscode-server` | 内置 Node/Shell Agent 经 SFTP 上传至 `~/.vscode-server/bridge/<version>/`，**目标机不联网下载** |
| 虚拟工作区扩展兼容 | 内置离线 `sshfs` 二进制把远程目录挂载为 `file://` 本地路径，`Python Environments` / Pylance 等扩展原生可用 |
| 远程命令行 | 交互式 SSH PTY 终端 + 远程命令执行 + Explorer 右键入口 |
| 其他扩展调用远程环境 | `SshBridgeApi` 暴露 `execute` / `probeEnvironment` / `readFile` / `writeFile` / `listDirectory` / `mountRemoteFolder` / `buildUri` |

## 安装

```bash
code-server --install-extension hslab.codeserver-ssh-bridge-0.3.2.vsix
```

要求 code-server 主机为 Linux x64 且具备 `/dev/fuse`（Ubuntu 22.04 已实测）。若无 FUSE 或架构非 x64，插件自动降级到 `ssh-remote://` 虚拟文件系统。

## 使用

1. 左侧活动栏 **SSH 桥接 → 远程资源管理器**；启动后自动连接 `sshBridge.defaultHost`（或首个主机）并接管终端，无需点击。
2. 视图顶端 `+` 添加主机，`⚙` 设置按钮直接打开用户 `settings.json` 编辑全部配置；命令 `SSH Bridge: 添加主机...` 填写名称、IP、端口、用户名、密码/私钥。
3. 主机节点右侧的「连接」按钮（中文模式）或 `Connect`（英文模式）可直接连接；垃圾桶按钮删除主机（含确认、断开连接、卸载挂载与清理历史）。
4. 主机节点下显示历史目录，**单击直接挂载并加载**，右侧垃圾桶按钮删除该条历史目录；`添加文件夹...` 的输入框下方随输入实时列出远程目录，单击子目录进入下一层。
5. `打开远程终端` / `在远程主机执行命令` / `探测远程环境` 使用目标服务器本地命令行与工具链；远程模式下新建终端会新建远程 SSH 终端窗口，`SSH Bridge: 打开本机终端` 可显式创建 code-server 本机终端，断开远程连接后自动恢复本机终端模式。
6. `SSH Bridge: 卸载远程文件夹` 可卸载已挂载目录；`打开远程文件夹（虚拟文件系统）` 保留 `ssh-remote://` 模式供跨插件 API 使用。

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
"sshBridge.defaultHost": "local-vm",
"sshBridge.language": "zh-cn",
"sshBridge.terminal.autoTakeover": true,
"sshBridge.terminal.takeoverNewTerminals": true,
"sshBridge.sshfs.enabled": true,
"sshBridge.treePrefetch.enabled": true,
"sshBridge.treePrefetch.maxDirectories": 600,
"sshBridge.treePrefetch.maxDepth": 8,
"sshBridge.treePrefetch.ttl": 90,
"sshBridge.agent.enabled": true,
"sshBridge.agent.installDir": "~/.vscode-server/bridge"
```

历史目录存于 code-server 的 `globalState`（不写入 `settings.json`）。密码明文存于用户设置，生产环境建议改用 `privateKeyPath`。

## 中文支持

- 界面文案：`package.nls.json` / `package.nls.zh-cn.json`
- 运行时消息：`l10n/bundle.l10n.zh-cn.json`
- 插件运行时文案可通过 `sshBridge.language`（`auto` / `zh-cn` / `en`）独立设置，即使 code-server 界面为英文也可强制中文提示
- `sshBridge.language=zh-cn` 时，主机行内按钮与命令面板中的 `Connect` 均显示为「连接」（通过 `sshBridge.zh` 上下文切换，不依赖 code-server 显示语言）；其余命令与设置项标题在 code-server 显示语言为 `zh-cn` 时自动切换中文（安装 `ms-ceintl.vscode-language-pack-zh-hans`，通过命令面板 `Configure Display Language` 选择）

英文环境自动回退英文文案。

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
const mountPoint = await api.mountRemoteFolder('local-vm', '/home/user/project');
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
