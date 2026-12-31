import './isolate.js';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { acpClient, modelServer, readSessions, tempDir } from './helpers.js';

const said = (request) => request.messages.filter((message) => message.role !== 'system').map((message) => message.content);

test('real ACP CLI runs tools, stores the session, and a second process resumes it', { timeout: 30000 }, async (t) => {
  const home = tempDir(t);
  const edits = [['a', '1'], ['b', '2'], ['c', '3']].map(([oldText, newText]) => ({ oldText, newText }));
  writeFileSync(join(home, 'config.json'), '{}');
  writeFileSync(join(home, 'f'), 'a b c');
  const { requests, env: serverEnv } = await modelServer(t, (request, n) => (n === 2 ? { tool_calls: [['edit', { path: 'f', edits }]] } : 'ACK'));
  const env = { ...serverEnv, MINIPLAYER_DEBUG: '1', MINIPLAYER_CONFIG: join(home, 'config.json'), MINIPLAYER_HOME: home };

  const client = acpClient(t, { env, cwd: home });
  await client.request('initialize', { protocolVersion: 1 });
  const { sessionId } = await client.request('session/new', { cwd: home, mcpServers: [] });
  await client.prompt(sessionId, 'one');
  assert.equal(requests[0].messages[0].role, 'system');
  assert.deepEqual(requests[0].tools.map((tool) => tool.function.name), ['read', 'bash', 'edit', 'write']);
  assert.deepEqual(said(requests[0]), ['one']);
  client.updates.length = 0;
  await client.prompt(sessionId, 'two');
  assert.equal(readFileSync(join(home, 'f'), 'utf8'), '1 2 3');
  assert.deepEqual(client.updates.map((update) => [update.sessionUpdate, update.status]), [
    ['tool_call', 'in_progress'], ['tool_call_update', 'completed'], ['agent_message_chunk', undefined], ['usage_update', undefined],
  ]);
  assert.deepEqual([client.updates[0].kind, client.updates[0].title, client.updates[0].rawInput], ['edit', 'edit', { path: 'f', edits }]);
  assert.deepEqual([client.updates[3].used, client.updates[3].size, client.updates[3].cost], [15, 100000, undefined]);

  const [stored] = readSessions(home);
  assert.equal(stored.header.id, sessionId);
  assert.equal(stored.header.cwd, home);
  const reply = stored.messages.find((message) => message.role === 'assistant');
  assert.deepEqual([reply.provider, reply.model, reply.responseModel, reply.responseId], ['ollama', 'qwen2.5:14b', 'native-model', 'response-1']);
  assert.deepEqual([reply.usage.input, reply.usage.output, reply.usage.totalTokens], [10, 5, 15]);

  assert.equal(await client.close(), 0);
  const second = acpClient(t, { env, cwd: home });
  await second.request('initialize', { protocolVersion: 1 });
  assert.deepEqual(await second.request('session/load', { sessionId, cwd: home, mcpServers: [] }), { sessionId });
  assert.deepEqual(second.updates.map((update) => update.sessionUpdate),
    ['user_message_chunk', 'agent_message_chunk', 'user_message_chunk', 'tool_call', 'tool_call_update', 'agent_message_chunk', 'usage_update']);
  await second.prompt(sessionId, 'three');
  assert.deepEqual(said(requests.at(-1)).filter(Boolean), ['one', 'ACK', 'two', 'Successfully replaced 3 block(s) in f.', 'ACK', 'three']);
});
