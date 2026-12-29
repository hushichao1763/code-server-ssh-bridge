# code-server SSH Bridge

Remote-SSH 风格的 code-server VSIX 插件：保存主机配置与历史目录、单击直接加载远程目录、启动自动接管远程终端、内置离线 SSHFS 挂载与远端 Agent、后台预热文件树、完整中文本地化，以及供其他扩展调用远程服务器本地环境的 API。

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `extension/` | VSIX 插件源码（TypeScript + esbuild + vsce） |
| `extension/server/` | 内置远端 Agent（`agent.js` Node 版 + `agent.sh` POSIX Shell 兜底版） |
| `extension/bin/` | 内置离线 `sshfs-linux-amd64`（Ubuntu 22.04 jammy sshfs 3.7.1，仅依赖系统 libfuse3） |
| `extension/l10n/` | 运行时中文语言包；`package.nls.*.json` 为界面文案 |
| `extension/examples/api-consumer/` | 跨插件 API 调用示例扩展 |
| `dist/` | 构建产物（主插件与示例 VSIX） |
| `tools/` | 部署与端到端实测脚本（凭据通过环境变量传入） |

## 为什么不是原版 Remote-SSH

code-server 官方 FAQ 明确：Remote Extensions（SSH / Containers / WSL）为闭源扩展，不能在 code-server 上运行。本插件在 code-server 主机通过 `ssh2` 直连目标服务器，复现 Remote-SSH 的主机管理、历史目录、一键加载与终端体验；同时内置远端 Agent 与 sshfs 二进制，**目标机与 code-server 主机均无需联网下载任何组件**。

## v0.3.2 关键能力

1. **连接状态驱动的终端模式**：激活即自动连接默认主机、打开远程 SSH PTY 并关闭本地终端；已连接远程时新建终端会打开**新的远程 SSH 终端窗口**（不再关闭后聚焦旧终端），断开连接后自动恢复本机终端模式；`SSH Bridge: 打开本机终端` 可显式打开本机终端；打开远程目录时同步 `cd`。
2. **离线 SSHFS 挂载**：内置 `sshfs` 二进制经 `SSH_ASKPASS` 完成密码/私钥认证，将远程目录挂载为 `file://` 工作区，彻底消除 `Python Environments` 等扩展的 `This extension doesn't support virtual workspaces` 提示。
3. **实时目录浏览**：`Add Remote Folder...` 的输入框下方随输入实时列出远程目录，点击目录进入下一层，无需手敲路径。
4. **后台文件树预热**：低优先级后台持续递归预热目录树；Explorer 点击未加载目录时前台优先全速加载，写操作自动失效缓存。
5. **中文支持**：`package.nls.zh-cn.json` + `l10n/bundle.l10n.zh-cn.json`，命令、设置、树视图、输入框、提示与 API 文档全中文；`sshBridge.language=zh-cn` 时 `Connect` 显示为「连接」（英文环境自动回退英文）。
6. **树视图管理按钮**：视图顶端 `⚙` 打开用户 `settings.json`；主机与历史目录行内垃圾桶按钮分别删除主机（含断开连接、卸载挂载、清理历史）与单条历史目录。

## 快速开始

```bash
cd extension
npm install
npm run compile
npm run package
code-server --install-extension ../dist/hslab.codeserver-ssh-bridge-0.3.2.vsix
```

详细配置与 API 见 [`extension/README.md`](extension/README.md)。

## 实测脚本

`tools/` 下的脚本需通过环境变量提供目标机信息，例如：

```bash
export SSH_HOST=<host-ip> SSH_USER=<user> SSH_PASSWORD=<password>
python tools/deploy.py
```

`tools/smoke_test.js` 与 `tools/consumer_test.js` 在目标机上加载已安装的 VSIX bundle，覆盖终端自动接管、离线 SSHFS 挂载与中文目录、实时目录浏览器、文件树缓存预热、离线 Agent、历史目录、SFTP、交互式 PTY 与跨插件 API 全链路。
