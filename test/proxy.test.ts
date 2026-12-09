import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { afterAll as after, beforeAll as before, test } from 'vitest';
import { AppleboxProxy, type EgressEvent } from '../src/proxy.ts';

const TOKEN = 'tok-' + 'x'.repeat(20);
let upstream: http.Server;
let target: http.Server;
let proxy: AppleboxProxy;
let proxyPort: number;
let targetPort: number;
let allow: string[] = [];
const events: EgressEvent[] = [];
const seen: { url: string; headers: http.IncomingHttpHeaders; body: string }[] = [];

const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)));

before(async () => {
  upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ url: req.url!, headers: req.headers, body });
      // A streamed (SSE) answer in two parts
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: one\n\n');
      setTimeout(() => res.end('data: two\n\n'), 20);
    });
  });
  target = http.createServer((_req, res) => res.end('target-ok'));
  const upPort = await listen(upstream);
  targetPort = await listen(target);
  proxy = new AppleboxProxy({
    host: '127.0.0.1',
    port: 0,
    token: TOKEN,
    upstreams: [
      { kind: 'llm', id: 'openai', provider: 'openai', url: `http://127.0.0.1:${upPort}/v1`, secret: { value: 'sk-REAL', source: 'test' }, headers: { 'x-extra': 'from-host' } },
      { kind: 'llm', id: 'local', provider: 'local', url: `http://127.0.0.1:${upPort}/`, secret: null, headers: {} },
    ],
    allow: () => allow,
    client: Promise.resolve('127.0.0.1'),
    onEvent: (e) => events.push(e),
  });
  await proxy.listen();
  proxyPort = (proxy.server.address() as net.AddressInfo).port;
});

after(async () => {
  await proxy.close();
  upstream.close();
  target.close();
});

test('LLM route: swaps the token for the real key, adds host headers, streams', async () => {
  const res = await fetch(`http://127.0.0.1:${proxyPort}/llm/openai/chat/completions?x=1`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: '{"model":"m"}',
  });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'data: one\n\ndata: two\n\n');
  const last = seen.at(-1)!;
  assert.equal(last.url, '/v1/chat/completions?x=1');
  assert.equal(last.headers.authorization, 'Bearer sk-REAL');
  assert.equal(last.headers['x-extra'], 'from-host');
  assert.equal(last.body, '{"model":"m"}');
  assert.ok(!JSON.stringify(last.headers).includes(TOKEN));
});

test('LLM route: x-api-key and ?key= styles; no key → token dropped', async () => {
  await fetch(`http://127.0.0.1:${proxyPort}/llm/openai/models?key=${TOKEN}`, { headers: { 'x-api-key': TOKEN } }).then((r) => r.text());
  assert.equal(seen.at(-1)!.headers['x-api-key'], 'sk-REAL');
  assert.equal(seen.at(-1)!.url, '/v1/models?key=sk-REAL');
  await fetch(`http://127.0.0.1:${proxyPort}/llm/local/v1/models`, { headers: { authorization: `Bearer ${TOKEN}` } }).then((r) => r.text());
  assert.equal(seen.at(-1)!.url, '/v1/models');
  assert.equal(seen.at(-1)!.headers.authorization, undefined);
});

test('LLM route: refuses without the token, names unknown routes', async () => {
  const r1 = await fetch(`http://127.0.0.1:${proxyPort}/llm/openai/models`, { headers: { authorization: 'Bearer guess' } });
  assert.equal(r1.status, 401);
  const r2 = await fetch(`http://127.0.0.1:${proxyPort}/llm/nope/x`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(r2.status, 404);
  assert.match(((await r2.json()) as { error: { message: string } }).error.message, /known: \/llm\/openai, \/llm\/local/);
});

/** A raw CONNECT, as curl or npm send it. */
function connect(hostPort: string): Promise<{ head: string; socket: net.Socket }> {
  return new Promise((resolve, reject) => {
    const s = net.connect(proxyPort, '127.0.0.1', () => s.write(`CONNECT ${hostPort} HTTP/1.1\r\nHost: ${hostPort}\r\n\r\n`));
    let buf = '';
    s.on('data', function onData(c) {
      buf += c.toString();
      if (buf.includes('\r\n\r\n')) {
        s.off('data', onData);
        resolve({ head: buf, socket: s });
      }
    });
    s.on('error', reject);
  });
}

test('egress: CONNECT is denied readably, allowed after the list changes', async () => {
  allow = [];
  const denied = await connect(`127.0.0.1:${targetPort}`);
  assert.match(denied.head, /^HTTP\/1\.1 403 Blocked by applebox - allow with: applebox allow 127\.0\.0\.1:\d+/);
  assert.match(denied.head, /applebox allow 127\.0\.0\.1:/);
  denied.socket.destroy();
  assert.equal(events.at(-1)!.action, 'deny');

  allow = [`127.0.0.1:${targetPort}`];
  const ok = await connect(`127.0.0.1:${targetPort}`);
  assert.match(ok.head, /^HTTP\/1\.1 200/);
  const reply = await new Promise<string>((r) => {
    let b = '';
    ok.socket.on('data', (c) => (b += c));
    ok.socket.on('end', () => r(b));
    ok.socket.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
  });
  assert.match(reply, /target-ok/);
  assert.equal(events.at(-1)!.action, 'allow');
});

test('egress: plain http through the proxy', async () => {
  allow = [];
  const get = (path: string) =>
    new Promise<{ status: number; body: string }>((resolve) => {
      http.get({ host: '127.0.0.1', port: proxyPort, path, headers: { host: `127.0.0.1:${targetPort}` } }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode!, body }));
      });
    });
  const denied = await get(`http://127.0.0.1:${targetPort}/`);
  assert.equal(denied.status, 403);
  assert.match(denied.body, /not on the egress allowlist[\s\S]*applebox allow 127\.0\.0\.1:/);
  allow = [`127.0.0.1:${targetPort}`];
  assert.deepEqual(await get(`http://127.0.0.1:${targetPort}/`), { status: 200, body: 'target-ok' });
});

test('only the container address is served', async () => {
  const other = new AppleboxProxy({ host: '127.0.0.1', port: 0, token: TOKEN, upstreams: [], allow: () => ['*'], client: Promise.resolve('10.9.9.9') });
  await other.listen();
  const port = (other.server.address() as net.AddressInfo).port;
  await assert.rejects(fetch(`http://127.0.0.1:${port}/llm/x/y`));
  await other.close();
});

test('service route: /svc/<name> swaps a custom header token too', async () => {
  const svc = new AppleboxProxy({
    host: '127.0.0.1',
    port: 0,
    token: TOKEN,
    upstreams: [{ kind: 'svc', id: 'hook', provider: 'hook', url: `http://127.0.0.1:${(upstream.address() as net.AddressInfo).port}/`, secret: { value: 'orca-real', source: 't' }, headers: {} }],
    allow: () => [],
    client: Promise.resolve('127.0.0.1'),
  });
  await svc.listen();
  const port = (svc.server.address() as net.AddressInfo).port;
  await fetch(`http://127.0.0.1:${port}/svc/hook/hook/pi`, { method: 'POST', headers: { 'x-orca-agent-hook-token': TOKEN }, body: '{}' }).then((r) => r.text());
  assert.equal(seen.at(-1)!.url, '/hook/pi');
  assert.equal(seen.at(-1)!.headers['x-orca-agent-hook-token'], 'orca-real');
  await svc.close();
});

test('forwardPort carries a host port to the box address, and drops it while there is none', async () => {
  const { forwardPort } = await import('../src/proxy.ts');
  const box = http.createServer((_q, r) => r.end('from-box'));
  const boxPort = await listen(box);
  let address: string | null = null;
  const probe = net.createServer();
  const hostPort = await new Promise<number>((r) => probe.listen(0, '127.0.0.1', () => r((probe.address() as net.AddressInfo).port)));
  await new Promise((r) => probe.close(r));
  const fwd = await forwardPort('127.0.0.1', hostPort, () => address, boxPort);
  await assert.rejects(fetch(`http://127.0.0.1:${hostPort}/`));
  address = '127.0.0.1';
  assert.equal(await (await fetch(`http://127.0.0.1:${hostPort}/`)).text(), 'from-box');
  await new Promise((r) => fwd.close(r));
  box.close();
});
