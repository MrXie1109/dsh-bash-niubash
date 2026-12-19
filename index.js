import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

export const name = 'dsh-bash-niubash';
export const inject = ['tools'];

const execFileAsync = promisify(execFile);
const TOOL_NAME = 'bash';
const BLOCKED_TOOL = 'pwsh';
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const GRACE_MS = 3_000;
const MAX_OUTPUT_BYTES = 64_000;
const MAX_SPILL_BYTES = 64 * 1024 * 1024;
const PLUGIN_VERSION = '0.2.0';
const RELEASE_TAG = `v${PLUGIN_VERSION}`;
const REPOSITORY = 'MrXie1109/dsh-bash-niubash';
const NIUBASH_VERSION = '1.5.0';
const NIUBASH_ARCHIVE = `niubash-win-x64-v${NIUBASH_VERSION}.tar.gz`;
const NIUBASH_SHA256 = 'a28d6a78c708354e55f9d911bc228d2e967e306e174c18a208745503a57bd10a';
const DEFAULT_DOWNLOAD_URL = `https://github.com/${REPOSITORY}/releases/download/${RELEASE_TAG}/${NIUBASH_ARCHIVE}`;
const DOWNLOAD_TIMEOUT_MS = 1_800_000;
const EXTRACT_TIMEOUT_MS = 300_000;
const provisioning = new Map();

const errorMessage = (error) => error instanceof Error ? error.message : String(error);

function profileDirectory() {
  const explicit = process.env.DSH_PROFILE_DIR;
  if (typeof explicit === 'string' && explicit.trim() !== '') return path.resolve(explicit);
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, 'profiles', process.env.DSH_PROFILE || 'desktop');
}

function dshHomeDirectory() {
  return path.resolve(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'));
}

function runtimeAt(file) {
  if (typeof file !== 'string' || file === '') return undefined;
  const absolute = path.resolve(file);
  if (!fs.statSync(absolute, { throwIfNoEntry: false })?.isFile()) return undefined;
  const root = path.dirname(absolute);
  const command = path.join(root, 'winuxcmd', 'usr', 'bin', 'winuxcmd.exe');
  if (!fs.statSync(command, { throwIfNoEntry: false })?.isFile()) return undefined;
  return { file: absolute, root, command };
}

function managedRuntimeTarget() {
  return path.join(dshHomeDirectory(), 'dsh-bash-niubash', `niubash-v${NIUBASH_VERSION}-win-x64`);
}

function findLocalRuntime(rawConfig = {}) {
  const profile = profileDirectory();
  const configured = typeof rawConfig.bashPath === 'string' && rawConfig.bashPath.trim() !== ''
    ? rawConfig.bashPath.trim()
    : undefined;
  const candidates = [];
  if (configured !== undefined) {
    candidates.push(path.isAbsolute(configured) ? configured : path.resolve(profile, configured));
  }
  candidates.push(path.join(managedRuntimeTarget(), 'niu.exe'));
  for (const candidate of candidates) {
    const runtime = runtimeAt(candidate);
    if (runtime !== undefined) return runtime;
  }
  return undefined;
}

async function sha256File(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function downloadArchive(url, destination) {
  const failures = [];
  const curl = process.platform === 'win32' ? 'curl.exe' : 'curl';
  const curlArgs = [
    '-L', '--fail', '--silent', '--show-error', '--retry', '5', '--retry-delay', '2',
    '--connect-timeout', '20', '--max-time', String(Math.floor(DOWNLOAD_TIMEOUT_MS / 1000)),
    '--speed-limit', '1024', '--speed-time', '60',
    '--continue-at', '-', '--output', destination,
  ];
  // Windows Schannel otherwise refuses GitHub's CDN when the revocation
  // service is unreachable on the local network.
  if (process.platform === 'win32') curlArgs.push('--ssl-no-revoke');
  curlArgs.push(url);
  try {
    await execFileAsync(curl, curlArgs, { timeout: DOWNLOAD_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
    if ((fs.statSync(destination, { throwIfNoEntry: false })?.size ?? 0) > 0) return;
    failures.push('curl produced no archive');
  } catch (error) {
    const detail = typeof error?.stderr === 'string' && error.stderr.trim() !== '' ? error.stderr.trim() : errorMessage(error);
    failures.push(`curl: ${detail}`);
  }
  // Fallback for machines where curl is absent or its TLS stack is blocked.
  if (url === DEFAULT_DOWNLOAD_URL) {
    try {
      await execFileAsync('gh', [
        'release', 'download', RELEASE_TAG, '--repo', REPOSITORY,
        '--pattern', NIUBASH_ARCHIVE, '--dir', path.dirname(destination), '--clobber',
      ], {
        timeout: DOWNLOAD_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, GH_PROMPT_DISABLED: '1' },
      });
      if ((fs.statSync(destination, { throwIfNoEntry: false })?.size ?? 0) > 0) return;
      failures.push('gh release download produced no archive');
    } catch (error) {
      const detail = typeof error?.stderr === 'string' && error.stderr.trim() !== '' ? error.stderr.trim() : errorMessage(error);
      failures.push(`gh: ${detail}`);
    }
  }
  throw new Error(`download failed (${url}): ${failures.join(' | ')}`);
}

async function extractArchive(archive, destination) {
  try {
    await execFileAsync('tar', ['-xzf', archive, '-C', destination], {
      timeout: EXTRACT_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
  } catch (error) {
    const detail = typeof error?.stderr === 'string' && error.stderr.trim() !== '' ? error.stderr.trim() : errorMessage(error);
    throw new Error(`archive extraction failed: ${detail}`);
  }
}

async function provisionRuntime(ctx, rawConfig, target) {
  const parent = path.dirname(target);
  await fs.promises.mkdir(parent, { recursive: true });
  const scratch = await fs.promises.mkdtemp(path.join(parent, '.stage-'));
  const archive = path.join(parent, `.${NIUBASH_ARCHIVE}.partial`);
  let movedAside;
  try {
    const url = typeof rawConfig.downloadUrl === 'string' && rawConfig.downloadUrl.trim() !== ''
      ? rawConfig.downloadUrl.trim()
      : DEFAULT_DOWNLOAD_URL;
    const expected = typeof rawConfig.sha256 === 'string' && rawConfig.sha256.trim() !== ''
      ? rawConfig.sha256.trim().toLowerCase()
      : NIUBASH_SHA256;
    ctx.logger?.info?.(`dsh-bash-niubash: downloading Niubash payload from ${url}`);
    await downloadArchive(url, archive);
    const actual = await sha256File(archive);
    if (actual !== expected) {
      await fs.promises.rm(archive, { force: true });
      throw new Error(`SHA-256 mismatch for ${NIUBASH_ARCHIVE}: expected ${expected}, got ${actual}`);
    }
    const unpacked = path.join(scratch, 'unpacked');
    await fs.promises.mkdir(unpacked, { recursive: true });
    await extractArchive(archive, unpacked);
    await fs.promises.rm(archive, { force: true });
    if (runtimeAt(path.join(unpacked, 'niu.exe')) === undefined) {
      throw new Error('downloaded archive did not contain niu.exe with winuxcmd/usr/bin/winuxcmd.exe');
    }
    const already = runtimeAt(path.join(target, 'niu.exe'));
    if (already !== undefined) return already;
    if (fs.existsSync(target)) {
      movedAside = `${target}.broken-${Date.now()}`;
      try {
        await fs.promises.rename(target, movedAside);
      } catch {
        movedAside = undefined;
      }
    }
    try {
      await fs.promises.rename(unpacked, target);
    } catch (error) {
      if (runtimeAt(path.join(target, 'niu.exe')) === undefined) throw error;
    }
    if (movedAside !== undefined) await fs.promises.rm(movedAside, { recursive: true, force: true });
    movedAside = undefined;
    const runtime = runtimeAt(path.join(target, 'niu.exe'));
    if (runtime === undefined) throw new Error('provisioned Niubash runtime could not be verified after extraction');
    ctx.logger?.info?.(`dsh-bash-niubash: Niubash payload ready at ${target}`);
    return runtime;
  } finally {
    await fs.promises.rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

function ensureProvisioned(ctx, rawConfig) {
  const target = managedRuntimeTarget();
  const existing = runtimeAt(path.join(target, 'niu.exe'));
  if (existing !== undefined) return Promise.resolve(existing);
  if (provisioning.has(target)) return provisioning.get(target);
  const work = provisionRuntime(ctx, rawConfig, target).finally(() => provisioning.delete(target));
  provisioning.set(target, work);
  return work;
}

function buildEnvironment(ctx, exec, runtime) {
  let dshEnv = {};
  try {
    dshEnv = ctx.get('shellEnv')?.collect?.(exec) ?? {};
  } catch {
    dshEnv = {};
  }
  const env = { ...dshEnv };
  for (const key of Object.keys(env)) {
    if (['PATH', 'NIU_ROOT', 'WINUXCMD_PATH', 'NIU_SKIP_WINUXCMD_ACTIVATION'].includes(key.toUpperCase())) {
      delete env[key];
    }
  }
  const inheritedPath = dshEnv.PATH ?? dshEnv.Path ?? process.env.PATH ?? process.env.Path ?? '';
  const searchPath = [
    runtime.root,
    path.join(runtime.root, 'bin'),
    path.join(runtime.root, 'winuxcmd', 'usr', 'bin'),
    path.join(runtime.root, 'winuxcmd', 'bin'),
    inheritedPath,
  ].filter(Boolean).join(path.delimiter);
  return {
    ...env,
    NIU_ROOT: path.join(runtime.root, 'winuxcmd'),
    WINUXCMD_PATH: runtime.command,
    NIU_SKIP_WINUXCMD_ACTIVATION: '1',
    PATH: searchPath,
    NO_COLOR: '1',
    TERM: 'dumb',
    PAGER: 'cat',
    GIT_PAGER: 'cat',
    LC_MESSAGES: 'C',
  };
}

function windowsPathFromBash(value) {
  const match = /^\/(?:mnt\/)?([A-Za-z])(?:\/(.*))?$/.exec(value);
  if (match === null) return value;
  return `${match[1].toUpperCase()}:\\${(match[2] ?? '').replaceAll('/', '\\')}`;
}

async function resolveWorkdir(ctx, requested, exec) {
  let base;
  if (exec?.agent !== undefined) {
    try {
      base = await ctx.get('workingDirectory')?.ensure?.(exec.agent, exec.signal);
    } catch {
      base = undefined;
    }
    base ??= exec.agent.session?.header?.cwd;
  }
  base = typeof base === 'string' && base.trim() !== '' ? base : process.cwd();
  if (requested === undefined || requested === null || (typeof requested === 'string' && requested.trim() === '')) {
    return path.resolve(base);
  }
  if (typeof requested !== 'string') throw new Error('invalid workdir: expected a string');
  let candidate = requested.trim();
  if (candidate === '~' || candidate.startsWith('~/') || candidate.startsWith('~\\')) {
    candidate = path.join(os.homedir(), candidate.slice(1));
  }
  candidate = windowsPathFromBash(candidate);
  const resolved = path.isAbsolute(candidate) ? path.normalize(candidate) : path.resolve(base, candidate);
  if (!fs.statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`invalid workdir: directory not found: ${resolved}`);
  }
  return resolved;
}

function collectStream(reader) {
  const read = reader?.readFrom?.(0) ?? { text: '', nextOffset: 0, lossy: false };
  const text = typeof read.text === 'string' ? read.text : '';
  return {
    text,
    truncated: read.lossy === true,
    ...(typeof read.spillPath === 'string' ? { spillPath: read.spillPath } : {}),
  };
}

function streamText(stream) {
  if (stream.truncated !== true) return stream.text;
  const notice = `[output truncated; full output: ${stream.spillPath ?? '(unavailable)'}]`;
  return stream.text.length === 0 ? notice : `${stream.text}\n${notice}`;
}

function renderResult(value) {
  const out = streamText(value.stdout);
  const err = streamText(value.stderr);
  let body = out;
  if (err.length > 0) {
    if (body.length > 0 && !body.endsWith('\n')) body += '\n';
    body += `[stderr]\n${err}`;
  }
  if (body.length === 0) body = '(no output)';
  const markers = [];
  if (value.cancelled === true) markers.push('[cancelled]');
  if (value.error !== undefined) markers.push(`[error: ${value.error}]`);
  if (value.timedOut === true) markers.push(`[timed out after ${value.timeoutMs}ms]`);
  if (value.signal !== undefined) markers.push(`[signal: ${value.signal}]`);
  if (value.exitCode !== undefined && value.exitCode !== 0) markers.push(`[exit code: ${value.exitCode}]`);
  return [body, ...markers].join('\n');
}

const STREAM_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['text', 'truncated'],
  properties: {
    text: { type: 'string' },
    truncated: { type: 'boolean' },
    spillPath: { type: 'string' },
  },
});

const OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['status', 'timedOut', 'timeoutMs', 'stdout', 'stderr'],
  properties: {
    status: { type: 'string', enum: ['completed', 'failed'] },
    exitCode: { type: 'integer' },
    signal: { type: 'string' },
    error: { type: 'string' },
    timedOut: { type: 'boolean' },
    timeoutMs: { type: 'number' },
    cancelled: { type: 'boolean' },
    stdout: STREAM_SCHEMA,
    stderr: STREAM_SCHEMA,
  },
});

const EMPTY_STDOUT = Object.freeze({ text: '', truncated: false });
const EMPTY_STDERR = Object.freeze({ text: '', truncated: false });

function failed(message, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return {
    status: 'failed',
    error: message,
    timedOut: false,
    timeoutMs,
    stdout: EMPTY_STDOUT,
    stderr: EMPTY_STDERR,
  };
}

function withStatus(value) {
  const completed = value.exitCode === 0
    && value.error === undefined
    && value.signal === undefined
    && value.timedOut !== true
    && value.cancelled !== true;
  return { ...value, status: completed ? 'completed' : 'failed' };
}

async function executeBash(ctx, loadRuntime, args, exec = {}) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return failed('invalid arguments: expected an object');
  }
  const allowed = new Set(['command', 'description', 'workdir', 'timeoutMs']);
  const unknown = Object.keys(args).find((key) => !allowed.has(key));
  if (unknown !== undefined) {
    return failed(`invalid arguments: unknown key ${JSON.stringify(unknown)}; this tool accepts command, description, workdir, timeoutMs`);
  }
  if (typeof args.command !== 'string' || args.command.trim() === '') {
    return failed('invalid command: expected a non-empty string');
  }
  if (args.description !== undefined && typeof args.description !== 'string') {
    return failed('invalid description: expected a string');
  }
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (args.timeoutMs !== undefined) {
    if (typeof args.timeoutMs !== 'number' || !Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0) {
      return failed(`invalid timeoutMs: expected a positive finite number, got ${JSON.stringify(args.timeoutMs)}`);
    }
    timeoutMs = Math.min(args.timeoutMs, MAX_TIMEOUT_MS);
  }
  let cwd;
  try {
    cwd = await resolveWorkdir(ctx, args.workdir, exec);
  } catch (error) {
    return failed(errorMessage(error), timeoutMs);
  }
  const subprocess = ctx.get('subprocess');
  if (subprocess === undefined || typeof subprocess.spawn !== 'function') {
    return failed('EXECUTOR_UNAVAILABLE: the host subprocess service is unavailable', timeoutMs);
  }
  let runtime;
  try {
    runtime = await loadRuntime();
  } catch (error) {
    return failed(`EXECUTOR_UNAVAILABLE: Niubash runtime unavailable: ${errorMessage(error)}`, timeoutMs);
  }
  const env = buildEnvironment(ctx, exec, runtime);
  const controller = new AbortController();
  let cause;
  const stop = (kind, reason) => {
    if (controller.signal.aborted) return;
    cause = kind;
    controller.abort(reason);
  };
  const onCallerAbort = () => stop('cancelled', exec.signal?.reason ?? new Error('bash call cancelled'));
  if (exec.signal?.aborted) onCallerAbort();
  else exec.signal?.addEventListener('abort', onCallerAbort, { once: true });
  const timer = setTimeout(() => stop('timeout', new Error(`command timed out after ${timeoutMs}ms`)), timeoutMs);
  timer.unref?.();
  let handle;
  const flags = () => ({
    timedOut: cause === 'timeout',
    timeoutMs,
    ...(cause === 'cancelled' ? { cancelled: true } : {}),
  });
  try {
    if (controller.signal.aborted) throw controller.signal.reason ?? new Error('bash call cancelled');
    handle = subprocess.spawn({
      argv: [runtime.file, '-c', args.command],
      cwd,
      stdio: {
        stdin: { data: '' },
        stdout: { maxBytes: MAX_OUTPUT_BYTES, spill: { maxBytes: MAX_SPILL_BYTES } },
        stderr: { maxBytes: MAX_OUTPUT_BYTES, spill: { maxBytes: MAX_SPILL_BYTES } },
      },
      graceMs: GRACE_MS,
      signal: controller.signal,
      env,
    });
    const outcome = await handle.done;
    return withStatus({
      ...(outcome?.exitCode !== undefined && outcome.exitCode !== null ? { exitCode: outcome.exitCode } : {}),
      ...(outcome?.signal !== undefined && outcome.signal !== null ? { signal: String(outcome.signal) } : {}),
      ...flags(),
      stdout: collectStream(handle.collected?.stdout),
      stderr: collectStream(handle.collected?.stderr),
    });
  } catch (error) {
    return withStatus({
      error: errorMessage(error),
      ...flags(),
      stdout: collectStream(handle?.collected?.stdout),
      stderr: collectStream(handle?.collected?.stderr),
    });
  } finally {
    clearTimeout(timer);
    exec.signal?.removeEventListener('abort', onCallerAbort);
  }
}

function createBashTool(ctx, loadRuntime) {
  return {
    name: TOOL_NAME,
    description: 'Run a Bash command with Niubash, a native Bash shell for Windows, using its bundled WinuxCmd tools. Each call starts a fresh non-interactive shell in the session workspace. Use Bash syntax only; PowerShell is disabled. Output includes stdout, stderr and a nonzero exit marker; the full text of truncated streams is saved to a spill file. Before deleting or moving anything, verify the resolved absolute target. Commands run in the foreground and are stopped after timeoutMs (default 120000, max 600000).',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'The Bash command or pipeline to execute.',
        },
        description: {
          type: 'string',
          description: 'Clear, concise active-voice description of what this command does, 5-10 words.',
        },
        workdir: {
          type: 'string',
          description: 'Working directory; defaults to the session workspace. Relative paths resolve against it. Accepts native Windows paths, /c/... paths and ~.',
        },
        timeoutMs: {
          type: 'number',
          description: 'Timeout in milliseconds (default 120000, max 600000). The command is stopped on expiry.',
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderResult(value) }],
    },
    async execute(args, exec = {}) {
      return executeBash(ctx, loadRuntime, args, exec);
    },
  };
}

export function apply(ctx, rawConfig = {}) {
  let runtime = findLocalRuntime(rawConfig);
  const loadRuntime = async () => {
    if (runtime !== undefined) return runtime;
    if (rawConfig.autoDownload === false) {
      throw new Error('no local Niubash payload was found and autoDownload is disabled; set bashPath to a niu.exe that has winuxcmd beside it');
    }
    runtime = await ensureProvisioned(ctx, rawConfig);
    return runtime;
  };
  // Start provisioning in the background on first load so a fresh install is
  // ready by the time the model calls bash. A failed prefetch is retried lazily.
  if (runtime === undefined && rawConfig.autoDownload !== false) {
    void loadRuntime().catch((error) => {
      ctx.logger?.warn?.(`dsh-bash-niubash: automatic Niubash download failed; a later bash call will retry: ${errorMessage(error)}`);
    });
  }
  const definition = createBashTool(ctx, loadRuntime);
  ctx.effect(() => ctx.tools.register(definition), 'dsh-bash-niubash: bash tool');
  ctx.effect(() => ctx.tools.guard((exec) => {
    if (exec?.name !== BLOCKED_TOOL) return undefined;
    return `${BLOCKED_TOOL} is disabled by dsh-bash-niubash. Use the bash tool for shell commands.`;
  }), 'dsh-bash-niubash: block pwsh');

  const masks = new Map();
  let stopped = false;
  const mask = (agent) => {
    if (stopped || masks.has(agent) || agent?.ctx === undefined) return;
    try {
      masks.set(agent, agent.ctx.tools.restrict({ deny: [BLOCKED_TOOL] }));
    } catch (error) {
      ctx.logger?.warn?.(`dsh-bash-niubash: could not hide ${BLOCKED_TOOL} from an agent: ${errorMessage(error)}`);
    }
  };
  const unmask = (agent) => {
    const dispose = masks.get(agent);
    if (dispose === undefined) return;
    masks.delete(agent);
    try {
      dispose?.();
    } catch {
      // The agent scope may already be gone; its layer is disposed with it.
    }
  };
  ctx.on('agent/created', ({ agent }) => mask(agent));
  ctx.on('agent/disposed', ({ agent }) => unmask(agent));
  ctx.effect(() => () => {
    stopped = true;
    for (const agent of [...masks.keys()]) unmask(agent);
  }, 'dsh-bash-niubash: agent masks');
  for (const agent of ctx.get('agents')?.list?.() ?? []) mask(agent);
}
