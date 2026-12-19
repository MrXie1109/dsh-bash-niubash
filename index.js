import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const name = 'dsh-bash-niubash';
export const inject = ['tools'];

const TOOL_NAME = 'bash';
const BLOCKED_TOOL = 'pwsh';
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const GRACE_MS = 3_000;
const MAX_OUTPUT_BYTES = 64_000;
const MAX_SPILL_BYTES = 64 * 1024 * 1024;

const errorMessage = (error) => error instanceof Error ? error.message : String(error);

function profileDirectory() {
  const explicit = process.env.DSH_PROFILE_DIR;
  if (typeof explicit === 'string' && explicit.trim() !== '') return path.resolve(explicit);
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, 'profiles', process.env.DSH_PROFILE || 'desktop');
}

function resolveRuntime(rawConfig = {}) {
  const profile = profileDirectory();
  const configured = typeof rawConfig.bashPath === 'string' && rawConfig.bashPath.trim() !== ''
    ? rawConfig.bashPath.trim()
    : undefined;
  const candidates = [];
  if (configured !== undefined) {
    candidates.push(path.isAbsolute(configured) ? configured : path.resolve(profile, configured));
  }
  candidates.push(path.join(profile, 'node_modules', 'dsh-ops', 'runtime', 'win32-x64', 'niubash', 'niu.exe'));
  candidates.push(path.join(profile, 'node_modules', 'dsh-ops', 'runtime', 'win32-arm64', 'niubash', 'niu.exe'));
  candidates.push(path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'dsh-ops', 'shells', 'niubash', 'niu.exe'));

  const file = candidates.find((candidate) => fs.statSync(candidate, { throwIfNoEntry: false })?.isFile());
  if (file === undefined) {
    throw new Error(`niu.exe not found. Checked: ${candidates.join(', ')}`);
  }
  const root = path.dirname(path.resolve(file));
  const command = path.join(root, 'winuxcmd', 'usr', 'bin', 'winuxcmd.exe');
  if (!fs.statSync(command, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`winuxcmd.exe not found beside niu.exe at ${command}`);
  }
  return { file: path.resolve(file), root, command };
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

async function executeBash(ctx, runtime, args, exec = {}) {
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

function createBashTool(ctx, runtime) {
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
      return executeBash(ctx, runtime, args, exec);
    },
  };
}

export function apply(ctx, rawConfig = {}) {
  const runtime = resolveRuntime(rawConfig);
  const definition = createBashTool(ctx, runtime);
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
