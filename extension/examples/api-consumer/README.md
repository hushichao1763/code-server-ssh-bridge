# SSH Bridge API Demo

演示其他扩展如何通过 `hslab.codeserver-ssh-bridge` 暴露的 API 调用目标服务器本地环境：

- `api.execute(target, command)` 执行远程命令
- `api.readFile(target, path)` 读取远程文件
- `api.buildUri(target, path)` + `vscode.workspace.fs.readFile` 使用标准文件系统 API 读取远程文件

安装命令（依赖 `hslab.codeserver-ssh-bridge`）：

```bash
code-server --install-extension hslab.ssh-bridge-api-demo-0.1.0.vsix
```
