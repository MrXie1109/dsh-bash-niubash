# Niubash Bash for DeepSeek Harness

[English](README.md) | [简体中文](README.zh-CN.md)

[![CI](https://github.com/MrXie1109/dsh-bash-niubash/actions/workflows/ci.yml/badge.svg)](https://github.com/MrXie1109/dsh-bash-niubash/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Platform: Windows](https://img.shields.io/badge/platform-Windows-0078d4.svg)](#环境要求)

给 DeepSeek Harness 用的独立 Windows Bash 插件：隐藏 `pwsh` 工具，换成一个真正的 `bash` 工具；执行内核是会自动下载准备的 [Niubash](https://github.com/unixwin/niubash) 和 WinuxCmd。

这个 bundle 没有 npm 依赖，不导入 `dsh-ops`，也不注册任何 `ops_*` 工具。模型看到的唯一 shell 工具就叫 `bash`。

## 为什么做这个

让模型写 Bash，再把命令塞给 PowerShell 执行，等于让模型和用户一起跟 shell 层搏斗。这个插件把模型本来就熟悉的方言还给它，同时保留原生 Windows 进程边界：`niu.exe` 直接跑 Bash，中间没有 WSL，也没有 MSYS。

真要碰注册表、服务或 WMI，Bash 里照样可以显式调 Windows PowerShell：

```bash
powershell.exe -NoProfile -NonInteractive -Command 'Get-ItemProperty ...'
```

## 特性

- **原生 Bash 工具。** 注册 `bash`；每次调用启动全新的非交互 `niu.exe -c <command>` 进程。
- **运行时可自动准备。** 本机找不到 Niubash 载荷时，插件从[项目 Release](https://github.com/MrXie1109/dsh-bash-niubash/releases/tag/v0.2.0)下载固定版本的载荷，校验归档的 SHA-256 后解包到 `DSH_HOME/dsh-bash-niubash/`。不需要安装 `dsh-ops`。
- **自带 Unix 工具链。** 把 Niubash 的 `winuxcmd/usr/bin` 和 `winuxcmd/bin` 放到 `PATH` 前面，`ls`、`grep`、`sed`、`awk`、`find`、`xargs`、`rg`、`fd`、`git` 都从这份载荷里解析。
- **真正禁用面向模型的 PowerShell 工具。** 每个 agent 通过 `ctx.tools.restrict()` 隐藏 `pwsh`，执行分派阶段再用 `ctx.tools.guard()` 独立拒绝一次。
- **旧会话、新会话都照顾到。** 插件激活时给已有 agent 加掩码；之后在 `agent/created` 时处理新 agent，在 `agent/disposed` 时清理。
- **实用的执行约定。** 默认使用会话工作区，支持相对路径、`~/`、`/c/...` 形式的 Windows 路径；标准输出和错误输出分开保留；非零退出码会明确报告；支持调用方取消和超时强制终止；截断的流由宿主保存为 spill 文件。
- **界面元数据国际化。** `locale/en.json` 和 `locale/zh.json` 分别提供英文和简体中文。

## 工作方式

```text
模型
  │
  ▼
bash 工具 ──► ctx.subprocess.spawn([niu.exe, "-c", command])
  │                    │
  │                    ├─ NIU_ROOT=<载荷>/winuxcmd
  │                    ├─ WINUXCMD_PATH=<载荷>/winuxcmd/usr/bin/winuxcmd.exe
  │                    └─ PATH=<winuxcmd/usr/bin>;<winuxcmd/bin>;<继承的 PATH>
  │
  ▼
stdout + stderr + 退出码 + 超时/取消标记

每个 agent 的掩码: ctx.tools.restrict({ deny: ["pwsh"] })
执行分派守卫:      ctx.tools.guard(exec => exec.name === "pwsh" ? deny : undefined)
```

守卫是最后一道保险。就算旧声明还是走到了分派阶段，`pwsh` 调用也会在执行前被拒：

```text
pwsh is disabled by dsh-bash-niubash. Use the bash tool for shell commands.
```

## 环境要求

- 带本文所用 Host 插件 API 的 DeepSeek Harness；已在 `0.3.0-rc.4`（Desktop profile）上实测。
- Windows x64。代码里保留了 Windows ARM64 的查找路径，但没有实测。
- Node.js 20 或更高版本，用来跑测试。
- `PATH` 里有 `curl` 和 `tar`，供自动准备运行时使用（支持的 Windows 版本都自带）。

本地载荷是可选的。有的话，至少要在同一目录布局中包含 `niu.exe` 和 `winuxcmd/usr/bin/winuxcmd.exe`。

## 安装

1. 把仓库 clone 或下载到本地目录。
2. 在 DeepSeek Harness 里把这个目录作为本地插件 bundle 加入，例如 **插件 → 添加插件**，或 Host 插件管理器的本地目录安装入口。

bundle 自带的 patch 是：

```yaml
- insert:
    - id: dsh-bash-niubash
      name: dsh-bash-niubash
      config: {}
```

3. 新开一个 agent 或会话，让工具表按最新注册表重新组装。已有 agent 会立刻隐藏 `pwsh`，但如果某个模型步骤的工具声明已经定死，它需要等到下一步或新会话才会看到新的 `bash`。本机没有 Niubash 载荷时，插件会自动开始准备 `v1.5.0`；第一次 `bash` 调用会等待下载和解包完成。

## 运行时查找与自动下载

默认查找顺序：

1. bundle 配置里的 `bashPath`；不是绝对路径时，相对 DSH profile 目录解析。
2. `<DSH_HOME>/dsh-bash-niubash/niubash-v1.5.0-win-x64/niu.exe` —— 插件自己管理的运行时。
3. `<DSH_PROFILE_DIR>/node_modules/dsh-ops/runtime/win32-x64/niubash/niu.exe`
4. `<DSH_PROFILE_DIR>/node_modules/dsh-ops/runtime/win32-arm64/niubash/niu.exe`
5. `<DSH_HOME>/dsh-ops/shells/niubash/niu.exe`，以及已准备好的 `dsh-ops` 载荷缓存。

列出的 `dsh-ops` 位置只是给本机已经通过那个包装了 Niubash 的用户顺手复用，本插件不调用、也不导入任何 `dsh-ops` API。如果本地全都找不到，它会下载：

```text
https://github.com/MrXie1109/dsh-bash-niubash/releases/download/v0.2.0/niubash-win-x64-v1.5.0.tar.gz
SHA-256: a28d6a78c708354e55f9d911bc228d2e967e306e174c18a208745503a57bd10a
```

归档只会解包一次，放在 `<DSH_HOME>/dsh-bash-niubash/niubash-v1.5.0-win-x64/`，以后直接复用。解包前先校验 SHA-256。这个 Release 归档包含 Niubash 1.5.0 x64 载荷、WinuxCmd 工具和上游许可证文件。

想用自定义或离线载荷，把 `bashPath` 指向自己的 `niu.exe` 就行：

```yaml
- id: dsh-bash-niubash
  config:
    bashPath: 'C:/tools/niubash/niu.exe'
```

`niu.exe` 所在目录里还必须有 `winuxcmd/usr/bin/winuxcmd.exe`。

可选配置：

| 键 | 默认值 | 含义 |
| --- | --- | --- |
| `bashPath` | 自动查找 | 显式指定 `niu.exe` 路径。 |
| `autoDownload` | `true` | 设为 `false` 则关闭联网准备，只接受本地载荷。 |
| `downloadUrl` | 固定的项目 Release 资产 | 镜像或测试时可覆盖归档地址。 |
| `sha256` | 上面的固定 SHA-256 | 期望的归档摘要，应和 `downloadUrl` 一起更新。 |

## 工具参考

### `bash`

| 参数 | 类型 | 必填 | 含义 |
| --- | --- | --- | --- |
| `command` | string | 是 | 传给 `niu.exe -c` 的 Bash 命令或管道。 |
| `description` | string | 否 | 简短、可读的命令说明。 |
| `workdir` | string | 否 | 默认是会话工作区；支持相对路径、`~/...`、`C:/...` 和 `/c/...`。 |
| `timeoutMs` | number | 否 | 正整数毫秒超时。默认 `120000`，超过 `600000` 时按 `600000` 处理。 |

不认识的参数会被拒绝，不会悄悄忽略。这个版本没有开放 `run_in_background`。

### 结果格式

- 正常输出先是 stdout；stderr 非空时追加 `[stderr]` 段。
- 非零退出码作为工具结果返回，不会伪装成基础设施异常；文本里显示 `[exit code: N]`。
- 调用被取消时出现 `[cancelled]`；超时出现 `[timed out after Nms]`。
- 当宿主把某个流标记为有丢失时，工具返回保留的尾部内容，并在有 spill 文件时附带路径。

## PowerShell 的边界

本插件隐藏并拒绝的是 DeepSeek Harness 里名为 `pwsh` 的工具。它不会卸载 Windows PowerShell，不会把 `powershell.exe` 从 `PATH` 里删掉，也不会禁止命令显式调用 `powershell.exe`。这是故意留的口子：agent 平时用 Bash，碰到 Windows 专属任务再显式带上 `-NoProfile -NonInteractive` 去调。

## 已知限制

- 只支持前台执行，没有接 `run_in_background` 或 Jobs。
- 本机没有本地载荷时，首次运行需要联网，并要等归档下载和解包；自动准备依赖 `PATH` 中可用的 `curl` 和 `tar`。
- 命令通过 Host 的 subprocess 服务运行，但插件没有额外增加自己的文件系统沙箱约束层；进程仍受宿主权限和策略约束。
- 只有 Windows x64 桌面布局做过端到端验证，ARM64 候选路径没有实测。
- 工具说明和错误文本是英文；插件管理器的标题和描述提供英文、简体中文两种。

## 开发

```bash
node --check index.js
node --test
```

测试用临时假 Niubash 目录和模拟 subprocess 服务，不依赖真实二进制，所以在 Linux 和 Windows 上都能跑；CI 两端都会跑。

## 许可证

[MIT](LICENSE)。Niubash 和 WinuxCmd 遵循各自上游许可证。源码仓库不包含二进制文件；可分发的载荷连同上游许可证文件放在 GitHub Release 资产里。
