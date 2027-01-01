#!/usr/bin/env node
// Verify a built miniplayer binary honors HTTP_PROXY, HTTPS_PROXY (CONNECT), and NO_PROXY.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const bin = process.argv[2];
if (!bin) {
  console.error('Usage: node scripts/check-proxy.mjs <path-to-miniplayer-binary>');
  process.exit(2);
}
const binPath = resolve(bin);

function selfSignedLocalhostCert() {
  const derLen = (n) => {
    if (n < 128) return Buffer.from([n]);
    const bytes = [];
    for (let x = n; x > 0; x >>= 8) bytes.unshift(x & 0xff);
    return Buffer.from([0x80 | bytes.length, ...bytes]);
  };
  const der = (tag, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]); };
  const derInt = (buf) => der(0x02, buf[0] & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf);
  const derOid = (nums) => {
    const out = [nums[0] * 40 + nums[1]];
    for (const n of nums.slice(2)) {
      const g = [n & 0x7f];
      for (let x = n >> 7; x > 0; x >>= 7) g.unshift(0x80 | (x & 0x7f));
      out.push(...g);
    }
    return der(0x06, Buffer.from(out));
  };
  const derSeq = (...parts) => der(0x30, ...parts);
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const algId = derSeq(derOid([1, 2, 840, 10045, 4, 3, 2]));
  const name = derSeq(der(0x31, derSeq(derOid([2, 5, 4, 3]), der(0x0c, Buffer.from('localhost')))));
  const validity = derSeq(der(0x17, Buffer.from('200101000000Z')), der(0x17, Buffer.from('491231235959Z')));
  const basicConstraints = derSeq(derOid([2, 5, 29, 19]), Buffer.from([0x01, 0x01, 0xff]), der(0x04, derSeq(Buffer.from([0x01, 0x01, 0xff]))));
  const san = derSeq(derOid([2, 5, 29, 17]), der(0x04, derSeq(der(0x82, Buffer.from('localhost')), der(0x87, Buffer.from([127, 0, 0, 1])))));
  const tbs = derSeq(
    der(0xa0, derInt(Buffer.from([2]))), derInt(Buffer.from([1])), algId, name, validity, name,
    publicKey.export({ type: 'spki', format: 'der' }), der(0xa3, derSeq(basicConstraints, san)),
  );
  const certDer = derSeq(tbs, algId, der(0x03, Buffer.from([0]), crypto.sign('sha256', tbs, privateKey)));
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${certDer.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

const sseReply = (text) => [
  `data: ${JSON.stringify({ id: 'p', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}`,
  `data: ${JSON.stringify({ id: 'p', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } })}`,
  'data: [DONE]',
].join('\n\n') + '\n\n';

const work = mkdtempSync(join(tmpdir(), 'miniplayer-check-proxy-'));
const { cert, key } = selfSignedLocalhostCert();
const caFile = join(work, 'ca.pem');
writeFileSync(caFile, cert);

const catalogFile = join(work, 'catalog.json');
writeFileSync(catalogFile, JSON.stringify({
  schema_version: 1,
  records: [
    {
      record_id: 'litellm:ollama/m', source: 'litellm', provider: 'ollama', mode: 'chat',
      vendor_model_id: 'm', source_model_id: 'ollama/m',
      miniplayer: { id: 'ollama/m', provider: 'ollama', model: 'm', sdk: 'openai-compatible', base_url: 'http://127.0.0.1:1/v1', key_env: null },
    },
  ],
}));

const httpTarget = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(sseReply('http-proxy-ok'));
  });
});
const httpsTarget = https.createServer({ key, cert }, (req, res) => {
  req.resume();
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(sseReply('https-proxy-ok'));
  });
});

let httpProxyHits = 0;
let connectHits = 0;
const openSockets = new Set();
const proxy = http.createServer((req, res) => {
  httpProxyHits += 1;
  const upstream = new URL(req.url);
  const headers = { ...req.headers };
  delete headers['proxy-authorization'];
  const fwd = http.request({
    hostname: upstream.hostname, port: upstream.port, path: `${upstream.pathname}${upstream.search}`,
    method: req.method, headers,
  }, (upRes) => {
    res.writeHead(upRes.statusCode, upRes.headers);
    upRes.pipe(res);
  });
  req.pipe(fwd);
});
proxy.on('connect', (req, clientSocket, head) => {
  connectHits += 1;
  openSockets.add(clientSocket);
  clientSocket.once('close', () => openSockets.delete(clientSocket));
  const [host, port] = req.url.split(':');
  const upstream = net.connect(Number(port), host, () => {
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });
  openSockets.add(upstream);
  upstream.once('close', () => openSockets.delete(upstream));
  upstream.on('error', () => clientSocket.destroy());
  clientSocket.on('error', () => upstream.destroy());
});

for (const srv of [httpTarget, httpsTarget, proxy]) {
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
}

const run = (extraEnv) => new Promise((resolvePromise, reject) => {
  const child = spawn(binPath, ['run', '-m', 'ollama/m', 'hi'], {
    env: {
      PATH: process.env.PATH,
      HOME: work,
      MINIPLAYER_HOME: join(work, 'home'),
      MINIPLAYER_CATALOG: catalogFile,
      NODE_EXTRA_CA_CERTS: caFile,
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  child.on('error', reject);
  child.on('close', (code) => resolvePromise({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
});

try {
  const proxyUrl = `http://user:pass@127.0.0.1:${proxy.address().port}`;
  const httpOrigin = `http://127.0.0.1:${httpTarget.address().port}`;
  const httpsOrigin = `https://127.0.0.1:${httpsTarget.address().port}`;

  const rHttp = await run({ OLLAMA_HOST: httpOrigin, HTTP_PROXY: proxyUrl });
  assert.equal(rHttp.code, 0, rHttp.stderr);
  assert.equal(rHttp.stdout, 'http-proxy-ok');
  assert.equal(httpProxyHits, 1);

  const rHttps = await run({ OLLAMA_HOST: httpsOrigin, HTTPS_PROXY: proxyUrl });
  assert.equal(rHttps.code, 0, rHttps.stderr);
  assert.equal(rHttps.stdout, 'https-proxy-ok');
  assert.equal(connectHits, 1);

  const rBypass = await run({ OLLAMA_HOST: httpsOrigin, HTTPS_PROXY: proxyUrl, NO_PROXY: '127.0.0.1' });
  assert.equal(rBypass.code, 0, rBypass.stderr);
  assert.equal(rBypass.stdout, 'https-proxy-ok');
  assert.equal(connectHits, 1);

  console.log('ok: HTTP_PROXY, HTTPS_PROXY (CONNECT), and NO_PROXY verified on standalone binary');
} finally {
  for (const s of openSockets) s.destroy();
  for (const srv of [httpTarget, httpsTarget, proxy]) {
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
  }
  rmSync(work, { recursive: true, force: true });
}
