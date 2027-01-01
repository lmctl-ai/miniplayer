import './isolate.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { loadCatalog } from '../src/catalog.js';
import { bin, catalog as fixtureCatalog, readSessions, spawnTestChild, tempDir } from './helpers.js';
import { MiniplayerError } from '../src/errors.js';
import { main } from '../src/index.js';

const catalogPath = fileURLToPath(new URL('./fixtures/catalog.json', import.meta.url));
const configPath = fileURLToPath(new URL('./fixtures/config-empty.json', import.meta.url));

function memoryIo(input = '') {
  let stdout = '';
  let stderr = '';
  return {
    stdin: Readable.from([input]),
    stdout: { write: (chunk) => { stdout += chunk; } },
    stderr: { write: (chunk) => { stderr += chunk; } },
    output: () => ({ stdout, stderr }),
  };
}

test('zero arguments prints usage to stderr and exits 1', async () => {
  const io = memoryIo();
  assert.equal(await main([], io), 1);
  assert.equal(io.output().stdout, '');
  assert.match(io.output().stderr, /^Usage:/);
});

test('--help prints usage to stdout and exits 0', async () => {
  const io = memoryIo();
  assert.equal(await main(['--help'], io), 0);
  assert.equal(io.output().stderr, '');
  assert.match(io.output().stdout, /^Usage:/);
});

test('every subcommand accepts --help and -h without touching config or catalog', async () => {
  const fail = async () => { throw new Error('must not be called for --help'); };
  for (const command of ['chat', 'acp', 'run', 'classify', 'models', 'providers', 'sessions']) {
    for (const flag of ['--help', '-h']) {
      const io = memoryIo();
      assert.equal(await main([command, flag], io, { loadConfig: fail, loadCatalog: fail }), 0, `${command} ${flag}`);
      assert.equal(io.output().stderr, '', `${command} ${flag}`);
      assert.match(io.output().stdout, new RegExp(`^Usage: miniplayer ${command}\\b`), `${command} ${flag}`);
    }
  }
  const literal = memoryIo();
  assert.equal(await main(['run', '-m', 'mock/Echo', '--', '--help'], literal), 0);
  assert.equal(literal.output().stdout, '--help');
});

test('run --session prints the session id on stderr when stopped by SIGTERM or SIGINT', { skip: process.platform === 'win32' && 'Windows terminates without catchable POSIX signals', timeout: 15000 }, async (t) => {
  for (const [signal, expectedCode] of [['SIGTERM', 143], ['SIGINT', 130]]) {
    const cwd = tempDir(t);
    const home = tempDir(t);
    let arrived;
    const ready = new Promise((resolve) => { arrived = resolve; });
    const server = createServer((_req, _res) => { arrived(); });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });

    const { child } = spawnTestChild(t, [bin, 'run', '-m', 'ollama/qwen2.5', '--session', 'new', 'hello'], {
      cwd,
      env: { ...process.env, MINIPLAYER_HOME: home, MINIPLAYER_CATALOG: fixtureCatalog, OLLAMA_HOST: `http://127.0.0.1:${server.address().port}` },
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    await ready;
    child.kill(signal);
    const [code] = await once(child, 'exit');
    assert.equal(code, expectedCode, `${signal}: ${stderr}`);
    const [stored] = readSessions(home);
    assert.ok(stored, `${signal} must persist the session`);
    assert.match(stderr, new RegExp(`^session: ${stored.header.id}$`, 'm'), `${signal}: ${stderr}`);
  }
});

test('models uses the injected catalog loader', async () => {
  const io = memoryIo();
  const records = await loadCatalog(catalogPath);
  const exitCode = await main(['models', '--provider', 'vendor'], io, {
    loadCatalog: async () => records,
  });
  assert.equal(exitCode, 0);
  assert.equal(io.output().stderr, '');
  assert.match(io.output().stdout, /vendor\/fast\tvendor/);
});

test('invalid classification exits 2 through main with empty stdout', async () => {
  const io = memoryIo('team response');
  const records = await loadCatalog(catalogPath);
  const exitCode = await main(['classify', '-m', 'openrouter/vendor/fast'], io, {
    loadConfig: async () => ({}),
    loadCatalog: async () => records,
    env: { OPENROUTER_API_KEY: 'key' },
    generate: async () => 'garbage',
  });
  assert.equal(exitCode, 2);
  assert.equal(io.output().stdout, '');
  assert.match(io.output().stderr, /invalid classification object/);
});

test('-- terminates run options so prompts may start with a dash', async () => {
  const io = memoryIo();
  const records = await loadCatalog(catalogPath);
  const exitCode = await main(['run', '-m', 'openrouter/vendor/fast', '--', '--literal prompt'], io, {
    loadConfig: async () => ({}),
    loadCatalog: async () => records,
    env: { OPENROUTER_API_KEY: 'key' },
    generate: async ({ prompt }) => prompt,
  });
  assert.equal(exitCode, 0);
  assert.equal(io.output().stdout, '--literal prompt');
});

test('one-shot mock selectors bypass config, catalog, and injected generation', async () => {
  for (const model of ['Echo', 'Adder']) {
    const io = memoryIo('');
    const exitCode = await main(['run', '-m', `mock/${model}`, model === 'Adder' ? '7' : 'hello'], io, {
      loadConfig: async () => { throw new Error('config must not be read'); },
      loadCatalog: async () => { throw new Error('catalog must not be read'); },
      generate: async () => { throw new Error('injected generator must not be called'); },
    });
    assert.equal(exitCode, 0);
    assert.equal(io.output().stdout, model === 'Adder' ? '7' : 'hello');
  }
  for (const model of ['RateLimit', 'ServerError']) {
    const io = memoryIo('prompt');
    const exitCode = await main(['run', '-m', `mock/${model}`, 'prompt'], io, {
      loadConfig: async () => { throw new Error('config must not be read'); },
      loadCatalog: async () => { throw new Error('catalog must not be read'); },
      generate: async () => { throw new Error('injected generator must not be called'); },
    });
    assert.equal(exitCode, 1);
    assert.match(io.output().stderr, /mock (rate limit exceeded|temporary server error)/);
  }
  const unknown = memoryIo('prompt');
  assert.equal(await main(['run', '-m', 'mock/Unknown', 'prompt'], unknown, {
    loadConfig: async () => { throw new Error('config must not be read'); },
    loadCatalog: async () => { throw new Error('catalog must not be read'); },
  }), 1);
  assert.match(unknown.output().stderr, /Unknown mock model/);
});

test('injected MINIPLAYER_CONFIG wins over the ambient process environment', async () => {
  const io = memoryIo();
  const records = await loadCatalog(catalogPath);
  const previous = process.env.MINIPLAYER_CONFIG;
  process.env.MINIPLAYER_CONFIG = '/definitely/not/the/injected/config.json';
  try {
    const exitCode = await main(['run', '-m', 'openrouter/vendor/fast', 'hello'], io, {
      loadCatalog: async () => records,
      env: { MINIPLAYER_CONFIG: configPath, OPENROUTER_API_KEY: 'key' },
      generate: async () => 'ok',
    });
    assert.equal(exitCode, 0);
    assert.equal(io.output().stdout, 'ok');
    assert.equal(io.output().stderr, '');
  } finally {
    if (previous === undefined) delete process.env.MINIPLAYER_CONFIG;
    else process.env.MINIPLAYER_CONFIG = previous;
  }
});

test('ambient MINIPLAYER_CONFIG does not leak when injected env omits it', async () => {
  const io = memoryIo();
  const records = await loadCatalog(catalogPath);
  const injectedEnv = { OPENROUTER_API_KEY: 'key' };
  const previous = process.env.MINIPLAYER_CONFIG;
  process.env.MINIPLAYER_CONFIG = '/ambient/path/that/must/not/leak.json';
  try {
    const exitCode = await main(['run', '-m', 'openrouter/vendor/fast', 'hello'], io, {
      loadConfig: async (filePath, env) => {
        assert.equal(filePath, undefined);
        assert.equal(env, injectedEnv);
        assert.equal(env.MINIPLAYER_CONFIG, undefined);
        return {};
      },
      loadCatalog: async () => records,
      env: injectedEnv,
      generate: async () => 'ok',
    });
    assert.equal(exitCode, 0);
    assert.equal(io.output().stdout, 'ok');
    assert.equal(io.output().stderr, '');
  } finally {
    if (previous === undefined) delete process.env.MINIPLAYER_CONFIG;
    else process.env.MINIPLAYER_CONFIG = previous;
  }
});

test('invalid config in run command fails with exit 1 and prints error', async () => {
  const io = memoryIo();
  const exitCode = await main(['run', 'hello'], io, {
    loadConfig: async () => {
      throw new MiniplayerError('Config bad.json field "tools" must be an array');
    },
    loadCatalog: async () => [],
  });
  assert.equal(exitCode, 1);
  assert.ok(io.output().stderr.includes('Config bad.json field "tools" must be an array'));
});


test('run --session new|<id> continues one conversation across separate one-shot commands', async () => {
  const home = mkdtempSync(join(tmpdir(), 'miniplayer-run-session-'));
  const records = await loadCatalog(catalogPath);
  const seen = [];
  const dependencies = {
    loadConfig: async () => ({}), loadCatalog: async () => records,
    env: { OPENROUTER_API_KEY: 'key', MINIPLAYER_HOME: home },
    generate: async ({ prompt, messages, record }) => {
      seen.push({ messages, id: record.miniplayer.id });
      const numbers = (messages ?? [{ role: 'user', content: prompt }]).filter(m => m.role === 'user').map(m => Number(m.content));
      return String(numbers.reduce((a, b) => a + b, 0));
    },
  };
  const run = async (...args) => {
    const io = memoryIo();
    const code = await main(['run', ...args], io, dependencies);
    return { code, ...io.output() };
  };
  try {
    const first = await run('-m', 'openrouter/vendor/fast', '--session', 'new', '--json', '7');
    assert.equal(first.code, 0, first.stderr);
    const { sessionId, text } = JSON.parse(first.stdout);
    assert.equal(text, '7');
    assert.match(sessionId, /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9-]{21}$/);

    const second = await run('--session', sessionId, '--json', '5');
    assert.deepEqual(JSON.parse(second.stdout), { sessionId, text: '12' });
    assert.deepEqual(seen.at(-1).messages, [{ role: 'user', content: '7' }, { role: 'assistant', content: '7' }, { role: 'user', content: '5' }]);
    assert.equal(seen.at(-1).id, 'openrouter/vendor/fast', 'without -m a resumed session keeps its model');

    const plain = await run('-m', 'openrouter/vendor/fast', '--session', sessionId, '1');
    assert.equal(plain.stdout, '13');
    assert.equal(plain.stderr, `session: ${sessionId}\n`);

    const [stored] = readSessions(home);
    assert.deepEqual(stored.entries.map((entry) => entry.message?.role ?? entry.type), ['user', 'model_change', 'assistant', 'user', 'assistant', 'user', 'assistant']);

    const listed = memoryIo();
    assert.equal(await main(['sessions', '--json'], listed, dependencies), 0);
    const [session] = JSON.parse(listed.output().stdout);
    assert.deepEqual({ ...session, time: null }, { id: sessionId, time: null, model: 'openrouter/vendor/fast', messages: 6, firstMessage: '7' });
    const table = memoryIo();
    assert.equal(await main(['sessions'], table, dependencies), 0);
    assert.match(table.output().stdout, new RegExp(`^id\\ttime\\tmodel\\tmessages\\tfirst_message\\n${sessionId}\\t.*\\topenrouter/vendor/fast\\t6\\t7\\n$`));

    const missing = await run('-m', 'openrouter/vendor/fast', '--session', '00000000-0000-4000-8000-000000000000', '1');
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /does not exist/);
    const stateless = await run('-m', 'openrouter/vendor/fast', '--json', '3');
    assert.equal(stateless.code, 1);
    assert.match(stateless.stderr, /--json requires --session/);

    // A broken run --session turn still prints its session id so the session can continue.
    const brokenIo = memoryIo();
    assert.equal(await main(['run', '-m', 'openrouter/vendor/fast', '--session', 'new', '4'], brokenIo, {
      ...dependencies,
      generate: async () => { throw new Error('upstream broke'); },
    }), 1);
    const brokenId = /^session: (\S+)$/m.exec(brokenIo.output().stderr)?.[1];
    assert.ok(brokenId, `expected session id on stderr: ${brokenIo.output().stderr}`);
    assert.match(brokenIo.output().stderr, /error: upstream broke/);
    const resumedIo = memoryIo();
    assert.equal(await main(['run', '-m', 'openrouter/vendor/fast', '--session', brokenId, '6'], resumedIo, {
      ...dependencies,
      generate: async ({ messages }) => { seen.push({ messages }); return 'recovered'; },
    }), 0, resumedIo.output().stderr);
    assert.equal(resumedIo.output().stdout, 'recovered');
    assert.deepEqual(seen.at(-1).messages, [{ role: 'user', content: '4\n\n6' }]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
