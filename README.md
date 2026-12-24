# code-server SSH Bridge

Remote-SSH 风格的 code-server VSIX 插件：保存主机配置与历史目录、单击直接加载远程目录、内置离线远端 Agent（不要求目标机联网下载）、远程命令行，以及供其他扩展调用远程服务器本地环境的 API。

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `extension/` | VSIX 插件源码（TypeScript + esbuild + vsce） |
| `extension/server/` | 内置远端 Agent（`agent.js` Node 版 + `agent.sh` POSIX Shell 兜底版） |
| `extension/examples/api-consumer/` | 跨插件 API 调用示例扩展 |
| `dist/` | 构建产物（主插件与示例 VSIX） |
| `tools/` | 部署与端到端实测脚本（凭据通过环境变量传入） |

## 为什么不是原版 Remote-SSH

code-server 官方 FAQ 明确：Remote Extensions（SSH / Containers / WSL）为闭源扩展，不能在 code-server 上运行。本插件在 code-server 本机通过 `ssh2` 直连目标服务器，复现 Remote-SSH 的主机管理、历史目录、一键加载、远程终端体验，并把远端 Agent 打包在 VSIX 内经 SFTP 离线安装到 `~/.vscode-server/bridge/<version>/`。

## 快速开始

```bash
cd extension
npm install
npm run compile
npm run package
code-server --install-extension ../dist/hslab.codeserver-ssh-bridge-0.2.0.vsix
```

详细配置与 API 见 [`extension/README.md`](extension/README.md)。

## 实测脚本

`tools/` 下的脚本需通过环境变量提供目标机信息，例如：

```bash
export SSH_HOST=<host-ip> SSH_USER=<user> SSH_PASSWORD=<password>
python tools/deploy.py
```

`tools/smoke_test.js` 与 `tools/consumer_test.js` 在目标机上加载已安装的 VSIX bundle，覆盖离线 Agent 安装、环境探测、历史目录、一键加载、SFTP、交互式 PTY 与跨插件 API 全链路。
