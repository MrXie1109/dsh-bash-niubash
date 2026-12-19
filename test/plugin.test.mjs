import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { apply } from '../index.js';

function createFixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bash-niubash-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const niubash = path.join(root, 'niubash');
  const winuxBin = path.join(niubash, 'winuxcmd', 'usr', 'bin');
  fs.mkdirSync(winuxBin, { recursive: true });
  fs.mkdirSync(path.join(niubash, 'winuxcmd', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(niubash, 'niu.exe'), '');
  fs.writeFileSync(path.join(winuxBin, 'winuxcmd.exe'), '');
  const workspace = path.join(root, 'workspace');
  const nested = path.join(workspace, 'nested');
  fs.mkdirSync(nested, { recursive: true });

  const spawned = [];
  const events = new Map();
  const disposers = [];
  const masks = [];
  const unmasked = [];
  let definition;
  let guard;

  const subprocess = {
    spawn(spec) {
      spawned.push(spec);
      const outcome = options.outcome ?? { exitCode: 0, signal: null };
      return {
        done: Promise.resolve(outcome),
        collected: {
          stdout: {
            readFrom: () => ({ text: options.stdout ?? '', nextOffset: 0, lossy: options.lossy === true }),
          },
          stderr: {
            readFrom: () => ({ text: options.stderr ?? '', nextOffset: 0, lossy: false }),
          },
        },
      };
    },
  };

  const makeAgent = (name) => ({
    name,
    session: { header: { cwd: workspace } },
    ctx: {
      tools: {
        restrict(filter) {
          masks.push({ name, filter });
          return () => unmasked.push(name);
        },
      },
    },
  });

  const existing = makeAgent('existing');
  const ctx = {
    logger: { warn() {} },
    effect(callback) {
      const dispose = callback();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
    on(event, callback) {
      events.set(event, callback);
    },
    get(service) {
      if (service === 'agents') return { list: () => [existing] };
      if (service === 'shellEnv') return { collect: () => ({ DSH_SAMPLE: 'kept', PATH: 'inherited-path' }) };
      if (service === 'workingDirectory') return { ensure: async () => workspace };
      if (service === 'subprocess') return subprocess;
      return undefined;
    },
    tools: {
      register(value) {
        definition = value;
        return () => {};
      },
      guard(value) {
        guard = value;
        return () => {};
      },
    },
  };

  apply(ctx, { bashPath: path.join(niubash, 'niu.exe') });

  return {
    root,
    niubash,
    winuxBin,
    workspace,
    nested,
    spawned,
    masks,
    unmasked,
    events,
    definition,
    guard,
    agent: existing,
    makeAgent,
    disposeAll() {
      for (const dispose of disposers.reverse()) dispose();
    },
  };
}

function render(definition, value) {
  return definition.output.render({}, value)[0].text;
}

test('registers only bash, denies pwsh, and masks existing and future agents', (t) => {
  const fixture = createFixture(t);
  assert.equal(fixture.definition.name, 'bash');
  assert.deepEqual(fixture.definition.parameters.required, ['command']);
  assert.match(fixture.guard({ name: 'pwsh' }), /pwsh is disabled/);
  assert.equal(fixture.guard({ name: 'bash' }), undefined);
  assert.deepEqual(fixture.masks, [{ name: 'existing', filter: { deny: ['pwsh'] } }]);

  const future = fixture.makeAgent('future');
  fixture.events.get('agent/created')({ agent: future });
  assert.deepEqual(fixture.masks.at(-1), { name: 'future', filter: { deny: ['pwsh'] } });
  fixture.events.get('agent/disposed')({ agent: future });
  assert.deepEqual(fixture.unmasked, ['future']);

  fixture.disposeAll();
  assert.deepEqual(fixture.unmasked, ['future', 'existing']);
});

test('runs niu.exe -c with the WinuxCmd runtime environment', async (t) => {
  const fixture = createFixture(t, { stdout: 'hello\n', stderr: 'warning\n' });
  const result = await fixture.definition.execute({
    command: 'printf hello',
    description: 'Print a greeting',
    timeoutMs: 1500,
  }, { agent: fixture.agent, signal: new AbortController().signal });

  assert.equal(result.status, 'completed');
  assert.equal(result.exitCode, 0);
  assert.equal(result.timeoutMs, 1500);
  assert.deepEqual(result.stdout, { text: 'hello\n', truncated: false });
  assert.deepEqual(result.stderr, { text: 'warning\n', truncated: false });
  assert.equal(fixture.spawned.length, 1);
  const call = fixture.spawned[0];
  assert.deepEqual(call.argv, [path.join(fixture.niubash, 'niu.exe'), '-c', 'printf hello']);
  assert.equal(call.cwd, fixture.workspace);
  assert.equal(call.env.NIU_ROOT, path.join(fixture.niubash, 'winuxcmd'));
  assert.equal(call.env.WINUXCMD_PATH, path.join(fixture.winuxBin, 'winuxcmd.exe'));
  assert.equal(call.env.NIU_SKIP_WINUXCMD_ACTIVATION, '1');
  assert.equal(call.env.DSH_SAMPLE, 'kept');
  assert.deepEqual(call.env.PATH.split(path.delimiter).slice(0, 4), [
    fixture.niubash,
    path.join(fixture.niubash, 'bin'),
    path.join(fixture.niubash, 'winuxcmd', 'usr', 'bin'),
    path.join(fixture.niubash, 'winuxcmd', 'bin'),
  ]);
  assert.equal(call.env.PATH.endsWith('inherited-path'), true);
  assert.equal(call.env.NO_COLOR, '1');
  assert.equal(call.env.TERM, 'dumb');
  assert.match(render(fixture.definition, result), /hello\n\[stderr\]\nwarning\n$/);
});

test('reports a nonzero exit code without throwing', async (t) => {
  const fixture = createFixture(t, {
    outcome: { exitCode: 7, signal: null },
    stdout: 'outline\n',
    stderr: 'errline\n',
  });
  const result = await fixture.definition.execute({
    command: 'exit 7',
    description: 'Return exit code seven',
  }, { agent: fixture.agent });
  assert.equal(result.status, 'failed');
  assert.equal(result.exitCode, 7);
  const text = render(fixture.definition, result);
  assert.match(text, /outline/);
  assert.match(text, /\[stderr\]\nerrline/);
  assert.match(text, /\[exit code: 7\]$/);
});

test('resolves a relative workdir against the session workspace', async (t) => {
  const fixture = createFixture(t, { stdout: 'nested\n' });
  const result = await fixture.definition.execute({
    command: 'pwd',
    description: 'Show nested working directory',
    workdir: 'nested',
  }, { agent: fixture.agent });
  assert.equal(result.status, 'completed');
  assert.equal(fixture.spawned[0].cwd, fixture.nested);
});

test('rejects invalid and unknown arguments before spawning', async (t) => {
  const fixture = createFixture(t);
  const missing = await fixture.definition.execute({ description: 'Missing command' }, { agent: fixture.agent });
  assert.equal(missing.status, 'failed');
  assert.match(missing.error, /invalid command/);

  const unknown = await fixture.definition.execute({ command: 'echo hi', run_in_background: true }, { agent: fixture.agent });
  assert.equal(unknown.status, 'failed');
  assert.match(unknown.error, /unknown key "run_in_background"/);

  const badTimeout = await fixture.definition.execute({ command: 'echo hi', timeoutMs: 0 }, { agent: fixture.agent });
  assert.equal(badTimeout.status, 'failed');
  assert.match(badTimeout.error, /invalid timeoutMs/);

  assert.equal(fixture.spawned.length, 0);
});

test('renders timeout, cancellation, and truncation markers', (t) => {
  const fixture = createFixture(t);
  const timedOut = render(fixture.definition, {
    status: 'failed',
    exitCode: 1,
    timedOut: true,
    timeoutMs: 700,
    stdout: { text: '', truncated: false },
    stderr: { text: '', truncated: false },
  });
  assert.match(timedOut, /\[timed out after 700ms\]/);
  assert.match(timedOut, /\[exit code: 1\]$/);

  const truncated = render(fixture.definition, {
    status: 'completed',
    exitCode: 0,
    timedOut: false,
    cancelled: true,
    timeoutMs: 120000,
    stdout: { text: 'tail', truncated: true, spillPath: 'C:/tmp/spill.txt' },
    stderr: { text: 'warn', truncated: true },
  });
  assert.match(truncated, /\[output truncated; full output: C:\/tmp\/spill\.txt\]/);
  assert.match(truncated, /\[stderr\]\nwarn\n\[output truncated; full output: \(unavailable\)\]/);
  assert.match(truncated, /\[cancelled\]$/);
});
