# Niubash Bash for DeepSeek Harness

[English](README.md) | [简体中文](README.zh-CN.md)

[![CI](https://github.com/MrXie1109/dsh-bash-niubash/actions/workflows/ci.yml/badge.svg)](https://github.com/MrXie1109/dsh-bash-niubash/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Platform: Windows](https://img.shields.io/badge/platform-Windows-0078d4.svg)](#requirements)

A standalone DeepSeek Harness bundle that hides the `pwsh` tool and replaces it with a real `bash` tool for Windows, powered by a self-provisioning [Niubash](https://github.com/unixwin/niubash) and WinuxCmd runtime.

The bundle has no npm dependencies, does not import `dsh-ops`, and registers no `ops_*` tools. Its only model-facing tool is named `bash`.

## Why this exists

Prompting a model to write Bash and then routing it through PowerShell makes the shell layer fight both the model and the user. This bundle gives the model the shell dialect it already knows, while keeping a native Windows process boundary: `niu.exe` runs Bash directly, with no WSL or MSYS layer in between.

If a task genuinely needs the Windows registry, services, or WMI, Bash can still invoke Windows PowerShell explicitly:

```bash
powershell.exe -NoProfile -NonInteractive -Command 'Get-ItemProperty ...'
```

## Features

- **Native Bash tool.** Registers `bash`; each call starts a fresh non-interactive `niu.exe -c <command>` process.
- **Self-provisioning runtime.** If no Niubash payload is installed, the bundle downloads its pinned payload from the [project release](https://github.com/MrXie1109/dsh-bash-niubash/releases/tag/v0.2.0), verifies the archive SHA-256, and unpacks it under `DSH_HOME/dsh-bash-niubash/`. No `dsh-ops` installation is required.
- **Built-in Unix toolchain.** Prepends the Niubash `winuxcmd/usr/bin` and `winuxcmd/bin` directories to `PATH`, so `ls`, `grep`, `sed`, `awk`, `find`, `xargs`, `rg`, `fd`, and `git` resolve from the payload.
- **Actually disables the model-facing PowerShell tool.** `pwsh` is removed per agent with `ctx.tools.restrict()` and independently denied at dispatch by `ctx.tools.guard()`.
- **Works for old and new agents.** Existing agents are masked at activation; future agents are masked on `agent/created` and cleaned up on `agent/disposed`.
- **Practical execution contract.** Session-aware working directory, relative and `~/` paths, `/c/...` Windows paths, bounded output with spill paths, separate stdout/stderr, nonzero exit reporting, caller cancellation, and a timeout with a hard abort.
- **Localized plugin metadata.** English and Simplified Chinese strings ship in `locale/en.json` and `locale/zh.json`.

## How it works

```text
model
  │
  ▼
bash tool ──► ctx.subprocess.spawn([niu.exe, "-c", command])
  │                    │
  │                    ├─ NIU_ROOT=<payload>/winuxcmd
  │                    ├─ WINUXCMD_PATH=<payload>/winuxcmd/usr/bin/winuxcmd.exe
  │                    └─ PATH=<winuxcmd/usr/bin>;<winuxcmd/bin>;<inherited PATH>
  │
  ▼
stdout + stderr + exit status + timeout/cancellation markers

per-agent mask:  ctx.tools.restrict({ deny: ["pwsh"] })
dispatch guard:  ctx.tools.guard(exec => exec.name === "pwsh" ? deny : undefined)
```

The Guard is the backstop. Even if an old tool declaration reaches dispatch, a `pwsh` call is rejected before execution with:

```text
pwsh is disabled by dsh-bash-niubash. Use the bash tool for shell commands.
```

## Requirements

- DeepSeek Harness with the Host plugin API used here; verified on `0.3.0-rc.4` (Desktop profile).
- Windows x64. Windows ARM64 lookup exists in the code but has not been tested.
- Node.js 20 or newer for the test suite.
- `curl` and `tar` on `PATH` for automatic runtime provisioning (both ship with supported Windows versions).

A local payload is optional. When present, it must contain `niu.exe` and `winuxcmd/usr/bin/winuxcmd.exe` in the same directory layout.

## Install

1. Clone or download this repository to a local directory.
2. Add that directory as a local DeepSeek Harness plugin bundle, for example through **Plugins → Add plugin** or the Host plugin manager's local-directory installation.

The bundle patch is:

```yaml
- insert:
    - id: dsh-bash-niubash
      name: dsh-bash-niubash
      config: {}
```

3. Start a new agent or session so its tool table is rebuilt from the live registry. Existing agents are masked immediately, but a model step whose tool declarations were already fixed keeps those declarations until the next step or session. On a machine with no local Niubash payload, the plugin starts provisioning `v1.5.0` automatically; the first `bash` call waits for that download and extraction to finish.

## Runtime discovery and automatic download

The default search order is:

1. `bashPath` from the bundle config, resolved relative to the DSH profile directory when not absolute.
2. `<DSH_HOME>/dsh-bash-niubash/niubash-v1.5.0-win-x64/niu.exe` — the bundle-managed runtime.
3. `<DSH_PROFILE_DIR>/node_modules/dsh-ops/runtime/win32-x64/niubash/niu.exe`
4. `<DSH_PROFILE_DIR>/node_modules/dsh-ops/runtime/win32-arm64/niubash/niu.exe`
5. `<DSH_HOME>/dsh-ops/shells/niubash/niu.exe` and prepared `dsh-ops` payload caches.

The `dsh-ops` locations are only optional reuse paths for machines that already have Niubash through that package. This bundle does not call or import any `dsh-ops` API. If no local payload is found, it downloads:

```text
https://github.com/MrXie1109/dsh-bash-niubash/releases/download/v0.2.0/niubash-win-x64-v1.5.0.tar.gz
SHA-256: a28d6a78c708354e55f9d911bc228d2e967e306e174c18a208745503a57bd10a
```

The archive is unpacked once to `<DSH_HOME>/dsh-bash-niubash/niubash-v1.5.0-win-x64/` and reused afterwards. SHA-256 is checked before extraction. The release archive contains the Niubash 1.5.0 x64 payload, its WinuxCmd utilities, and upstream license files.

For a custom or offline payload, point `bashPath` at its `niu.exe`:

```yaml
- id: dsh-bash-niubash
  config:
    bashPath: 'C:/tools/niubash/niu.exe'
```

The directory containing `niu.exe` must also contain `winuxcmd/usr/bin/winuxcmd.exe`.

Optional configuration:

| Key | Default | Meaning |
| --- | --- | --- |
| `bashPath` | auto | Explicit `niu.exe` path. |
| `autoDownload` | `true` | Set `false` to disable network provisioning and require a local payload. |
| `downloadUrl` | pinned project release asset | Override the archive URL for mirrors or testing. |
| `sha256` | pinned SHA-256 above | Expected archive digest; update together with `downloadUrl`. |

## Tool reference

### `bash`

| Argument | Type | Required | Meaning |
| --- | --- | --- | --- |
| `command` | string | yes | Bash command or pipeline passed to `niu.exe -c`. |
| `description` | string | no | Short human-readable description. |
| `workdir` | string | no | Defaults to the session workspace. Accepts relative paths, `~/...`, `C:/...`, and `/c/...`. |
| `timeoutMs` | number | no | Positive timeout in milliseconds. Default `120000`; values above `600000` are capped at `600000`. |

Unknown arguments are rejected instead of being silently ignored. Background jobs (`run_in_background`) are not advertised by this version.

### Result rendering

- Normal output is stdout, followed by `[stderr]` and the captured error stream when nonempty.
- A nonzero exit is reported as a result, not thrown as an infrastructure crash, and rendered as `[exit code: N]`.
- Cancellation produces `[cancelled]`; expiry produces `[timed out after Nms]`.
- When the host marks a stream as lossy, the tool returns the retained tail plus a spill file path if one exists.

## PowerShell boundary

This bundle hides and denies the DeepSeek Harness tool named `pwsh`. It does not uninstall Windows PowerShell, remove `powershell.exe` from `PATH`, or prevent a command from explicitly invoking `powershell.exe`. That is intentional: Bash remains the agent's shell, while Windows-specific automation can still be reached deliberately with `-NoProfile -NonInteractive`.

## Limitations

- Foreground execution only; there is no `run_in_background` or Jobs integration.
- The first run without a local payload needs network access and waits for the archive download and extraction. Automatic provisioning relies on `curl` and `tar` being available on `PATH`.
- The tool runs through the Host subprocess service but does not add its own filesystem sandbox confinement layer. Host permissions and policy still apply to the process.
- Only the Windows x64 desktop layout has been exercised end to end. The ARM64 candidate path is untested.
- Tool descriptions and errors are English; plugin manager titles/descriptions are localized in English and Simplified Chinese.

## Development

```bash
node --check index.js
node --test
```

The test suite uses a temporary fake Niubash tree and a mocked subprocess service, so it runs on Linux and Windows without the real binary. CI runs on both.

## License

[MIT](LICENSE). Niubash and WinuxCmd remain under their respective upstream licenses. The source repository contains no bundled binaries; the redistributable payload is attached to the GitHub release together with its upstream license files.
