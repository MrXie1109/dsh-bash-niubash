# Niubash Bash for DeepSeek Harness

[English](README.md) | [简体中文](README.zh-CN.md)

[![CI](https://github.com/MrXie1109/dsh-bash-niubash/actions/workflows/ci.yml/badge.svg)](https://github.com/MrXie1109/dsh-bash-niubash/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

This plugin replaces the `pwsh` tool in DeepSeek Harness with a native Bash tool named `bash`, powered by [Niubash](https://github.com/unixwin/niubash).

## Overview

Models generally write Bash commands more reliably than PowerShell commands. On Windows, DeepSeek Harness normally exposes a `pwsh` tool, so the model has to translate commands into another shell language.

This bundle hides the `pwsh` tool and registers a `bash` tool instead. Each call runs `niu.exe -c <command>` directly on Windows.

Main properties:

- The tool name is exactly `bash`, with no prefix or suffix.
- Commands are executed by Bash, not translated into PowerShell.
- The runtime is lightweight: no WSL, no virtual machine, no MSYS layer, no background service, and no npm dependencies.
- If no local Niubash runtime is available, the plugin downloads a pinned release archive, verifies its SHA-256, and extracts it for reuse.

## What the plugin does

- Removes `pwsh` from the tool list for existing and new agents.
- Rejects direct `pwsh` tool calls at dispatch with a clear error message.
- Registers a tool named `bash`.
- Runs `niu.exe -c <command>` through the Host subprocess service.
- Adds `winuxcmd/usr/bin` and `winuxcmd/bin` to `PATH`, so commands such as `ls`, `grep`, `sed`, `awk`, `find`, `xargs`, `rg`, `fd`, and `git` are available.
- Returns stdout, stderr, exit code, timeout status, and cancellation status separately.
- Supports English and Simplified Chinese plugin metadata.

## Requirements

- DeepSeek Harness Desktop with the Host plugin API used here; tested on version `0.3.0-rc.4`.
- Windows x64. An ARM64 lookup path exists in the code, but it has not been tested.
- Node.js 20 or newer, for running the tests.
- `curl` and `tar` on `PATH` for automatic runtime download. Partial downloads resume across retries and slow links are allowed up to 30 minutes. GitHub CLI (`gh`) is used as an optional fallback for the default release.

Niubash does not need to be installed separately. You can still provide your own copy with the `bashPath` option.

## Installation

1. Clone or download this repository.
2. Add the repository directory as a local plugin bundle in DeepSeek Harness. Use **Plugins → Add plugin**, or the local-directory install action in the Host plugin manager.
3. Start a new agent or session so the tool list is rebuilt.

The bundle contains this patch:

```yaml
- insert:
    - id: dsh-bash-niubash
      name: dsh-bash-niubash
      config: {}
```

Existing agents immediately lose access to `pwsh`. A model step that has already started keeps its previous tool declarations until the next step or a new session.

## Runtime lookup and download

The plugin looks for a usable runtime in this order:

1. The `bashPath` option in the bundle configuration.
2. `<DSH_HOME>/dsh-bash-niubash/niubash-v1.5.0-win-x64/niu.exe`.
3. The [v0.2.0 release asset](https://github.com/MrXie1109/dsh-bash-niubash/releases/download/v0.2.0/niubash-win-x64-v1.5.0.tar.gz), if neither local path exists.

The release archive contains Niubash 1.5.0 for Windows x64 (`niu.exe` and `winuxcmd/`) and its upstream license files.

```text
SHA-256: a28d6a78c708354e55f9d911bc228d2e967e306e174c18a208745503a57bd10a
```

When no local runtime exists, download starts in the background during plugin activation. The first `bash` call waits until extraction is complete. Later calls reuse the extracted runtime.

### Configuration

| Option | Default | Description |
| --- | --- | --- |
| `bashPath` | automatic | Path to a custom `niu.exe`. Relative paths are resolved from the DSH profile directory. |
| `autoDownload` | `true` | Set to `false` to disable automatic download and allow only local runtimes. |
| `downloadUrl` | v0.2.0 release asset | Override the archive URL for a mirror or for testing. |
| `sha256` | hash shown above | Expected SHA-256 digest of the archive. Update it together with `downloadUrl`. |

A custom runtime must contain `niu.exe` and `winuxcmd/usr/bin/winuxcmd.exe` in the same layout as the release archive.

## Tool arguments

| Argument | Required | Description |
| --- | --- | --- |
| `command` | yes | Bash command or pipeline to execute. |
| `description` | no | Short description of the command. |
| `workdir` | no | Working directory. Defaults to the session workspace. Supports relative paths, `~/...`, `C:/...`, and `/c/...`. |
| `timeoutMs` | no | Timeout in milliseconds. Default is `120000`; maximum is `600000`. |

Unknown arguments are rejected. Background execution is not supported in this version.

Result text contains:

- stdout first, followed by `[stderr]` when stderr is not empty;
- `[exit code: N]` for a nonzero exit code;
- `[cancelled]` or `[timed out after Nms]` when applicable;
- a spill file path when a large output stream is truncated by the Host.

## Calling PowerShell from Bash

The plugin removes and rejects the DeepSeek Harness tool named `pwsh`. It does not remove Windows PowerShell from the operating system.

When a task needs the registry, services, WMI, or another Windows-specific interface, call Windows PowerShell explicitly from Bash:

```bash
powershell.exe -NoProfile -NonInteractive -Command 'Get-ItemProperty ...'
```

`-NoProfile` skips the user's PowerShell profile. This reduces startup work and avoids behavior changes caused by user profile scripts.

## Limitations

- Foreground execution only. There is no `run_in_background` option or Jobs integration.
- Commands run through the Host subprocess service. This plugin does not add its own filesystem sandbox layer; Host permissions and policy still apply.
- Windows x64 has been tested end to end. The ARM64 path has not been tested.
- Tool descriptions and error messages are in English. Plugin manager metadata is available in English and Simplified Chinese.

## Development

```bash
node --check index.js
node --test
```

The tests use a temporary fake Niubash directory and a mocked subprocess service. They do not require the real binary, so they run on both Linux and Windows. CI tests Node 20 and Node 22 on both systems.

## License

[MIT](LICENSE). Niubash, WinuxCmd, and their bundled utilities remain under their respective upstream licenses. The source repository contains no binaries. The release asset includes the payload and its upstream license files.
