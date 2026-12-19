# Niubash Bash for DeepSeek Harness

[English](README.md) | [简体中文](README.zh-CN.md)

[![CI](https://github.com/MrXie1109/dsh-bash-niubash/actions/workflows/ci.yml/badge.svg)](https://github.com/MrXie1109/dsh-bash-niubash/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

这个插件把 DeepSeek Harness 中的 `pwsh` 工具替换成名为 `bash` 的原生 Bash 工具，底层使用 [Niubash](https://github.com/unixwin/niubash)。

## 简介

模型写 Bash 命令通常比写 PowerShell 命令更稳定。Windows 上的 DeepSeek Harness 默认提供 `pwsh` 工具，模型需要把命令翻译成另一种 shell 语言。

这个插件隐藏 `pwsh` 工具，改为注册 `bash` 工具。每次调用直接在 Windows 上运行 `niu.exe -c <command>`。

主要特点：

- 工具名就是 `bash`，没有前缀或后缀。
- 命令由 Bash 执行，不需要翻译成 PowerShell。
- 运行时比较轻：不需要 WSL、虚拟机、MSYS 兼容层、后台服务或 npm 依赖。
- 本机没有 Niubash 运行时时，插件会下载固定版本的 Release 归档，校验 SHA-256，然后解压并复用。

## 功能

- 对已有和新建的 agent 隐藏 `pwsh`。
- 在调用分派阶段再次拒绝 `pwsh`，并返回明确的错误信息。
- 注册名为 `bash` 的工具。
- 通过 Host 的 subprocess 服务运行 `niu.exe -c <command>`。
- 把 `winuxcmd/usr/bin` 和 `winuxcmd/bin` 加入 `PATH`，可以使用 `ls`、`grep`、`sed`、`awk`、`find`、`xargs`、`rg`、`fd`、`git` 等命令。
- 分别返回 stdout、stderr、退出码、超时状态和取消状态。
- 插件元数据提供英文和简体中文。

## 环境要求

- 带本文所用 Host 插件 API 的 DeepSeek Harness Desktop；已在 `0.3.0-rc.4` 上测试。
- Windows x64。代码中有 ARM64 查找路径，但尚未测试。
- Node.js 20 或更高版本，用于运行测试。
- `PATH` 中有 `curl` 和 `tar`，用于自动下载运行时。下载中断后再次尝试会断点续传，慢速网络最多允许 30 分钟。默认 Release 还把 GitHub CLI（`gh`）作为备用下载方式。

不需要单独安装 Niubash。如果想使用自己的副本，可以通过 `bashPath` 指定。

## 安装

1. clone 或下载这个仓库。
2. 在 DeepSeek Harness 中把这个仓库目录添加为本地插件 bundle。可以使用 **插件 → 添加插件**，或 Host 插件管理器中的本地目录安装功能。
3. 新建 agent 或会话，让工具列表重新生成。

bundle 中包含以下 patch：

```yaml
- insert:
    - id: dsh-bash-niubash
      name: dsh-bash-niubash
      config: {}
```

已有 agent 会立即失去 `pwsh`。已经开始执行的模型步骤会保留原来的工具声明，直到下一步或新会话才会看到 `bash`。

## 运行时查找和下载

插件按以下顺序查找可用运行时：

1. bundle 配置中的 `bashPath`。
2. `<DSH_HOME>/dsh-bash-niubash/niubash-v1.5.0-win-x64/niu.exe`。
3. 如果两个本地位置都不存在，则下载 [v0.2.0 Release 资产](https://github.com/MrXie1109/dsh-bash-niubash/releases/download/v0.2.0/niubash-win-x64-v1.5.0.tar.gz)。

Release 归档包含 Windows x64 版 Niubash 1.5.0（`niu.exe` 和 `winuxcmd/`）以及上游许可证文件。

```text
SHA-256: a28d6a78c708354e55f9d911bc228d2e967e306e174c18a208745503a57bd10a
```

本机没有运行时时，插件激活后会在后台开始下载。第一次调用 `bash` 会等待解压完成，之后直接复用已解压的运行时。

### 配置

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `bashPath` | 自动查找 | 自定义 `niu.exe` 的路径。相对路径按 DSH profile 目录解析。 |
| `autoDownload` | `true` | 设为 `false` 时关闭自动下载，只允许使用本地运行时。 |
| `downloadUrl` | v0.2.0 Release 资产 | 使用镜像或测试时可以覆盖归档地址。 |
| `sha256` | 上面的哈希 | 归档的预期 SHA-256。修改 `downloadUrl` 时应同时修改此项。 |

自定义运行时的目录结构要与 Release 归档一致，包含 `niu.exe` 和 `winuxcmd/usr/bin/winuxcmd.exe`。

## 工具参数

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `command` | 是 | 要执行的 Bash 命令或管道。 |
| `description` | 否 | 对命令的简短说明。 |
| `workdir` | 否 | 工作目录。默认使用会话工作区，支持相对路径、`~/...`、`C:/...` 和 `/c/...`。 |
| `timeoutMs` | 否 | 超时时间，单位毫秒。默认 `120000`，最大 `600000`。 |

不认识的参数会被拒绝。当前版本不支持后台执行。

返回文本包含：

- 首先是 stdout；stderr 非空时，后面会有 `[stderr]` 段。
- 非零退出码显示为 `[exit code: N]`。
- 取消或超时时，分别显示 `[cancelled]` 或 `[timed out after Nms]`。
- 大输出被 Host 截断时，会附带 spill 文件路径。

## 在 Bash 中调用 PowerShell

插件移除并拒绝的是 DeepSeek Harness 中名为 `pwsh` 的工具，不会删除操作系统里的 Windows PowerShell。

需要查询注册表、服务、WMI 或其他 Windows 专属接口时，可以在 Bash 中显式调用 Windows PowerShell：

```bash
powershell.exe -NoProfile -NonInteractive -Command 'Get-ItemProperty ...'
```

`-NoProfile` 会跳过用户的 PowerShell profile，减少启动开销，也避免用户 profile 脚本改变命令行为。

## 限制

- 只支持前台执行，没有 `run_in_background` 选项或 Jobs 集成。
- 命令通过 Host 的 subprocess 服务运行。本插件没有额外添加文件系统沙箱层，仍然受 Host 权限和策略约束。
- 已对 Windows x64 做过端到端测试，尚未测试 ARM64 路径。
- 工具说明和错误信息为英文。插件管理器元数据提供英文和简体中文。

## 开发

```bash
node --check index.js
node --test
```

测试使用临时假 Niubash 目录和模拟的 subprocess 服务，不依赖真实二进制，因此可以在 Linux 和 Windows 上运行。CI 在两个系统上分别测试 Node 20 和 Node 22。

## 许可证

[MIT](LICENSE)。Niubash、WinuxCmd 及其附带的工具遵循各自的上游许可证。源码仓库不包含二进制文件；Release 资产中包含运行时载荷和对应的上游许可证文件。
