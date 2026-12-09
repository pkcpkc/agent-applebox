import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { isAllowed, suggestEntry } from './allowlist.ts';
import { routePath, type Upstream } from './providers.ts';

export interface EgressEvent {
  time: string;
  action: 'allow' | 'deny' | 'error';
  method: string;
  host: string;
  port: number;
  detail?: string;
}

export interface ProxyOptions {
  /** The address to listen on: the host-only network's gateway (tests: 127.0.0.1). */
  host: string;
  port: number;
  /** The per-run token the container uses in place of every API key. */
  token: string;
  upstreams: Upstream[];
  /** The allowlist as it is now (re-read while running). */
  allow: () => readonly string[];
  /** The only client address served; resolves once the container has its address. */
  client: Promise<string>;
  onEvent?: (e: EgressEvent) => void;
}

const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host']);

const plainAddress = (a: string | undefined): string => (a ?? '').replace(/^::ffff:/, '');

export const denialText = (host: string, port: number): string =>
  `applebox: ${host}:${port} is not on the egress allowlist.\nAllow it on the host with:  applebox allow ${suggestEntry(host, port)}\n`;

/** Splits `host:port` / `[v6]:port`. */
function splitHostPort(s: string, defaultPort: number): { host: string; port: number } | null {
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(s) ?? /^([^:]+)(?::(\d+))?$/.exec(s);
  if (!m) return null;
  return { host: m[1]!.toLowerCase(), port: m[2] ? Number(m[2]) : defaultPort };
}

/**
 * One listener on the host for the container: `/llm/<id>/…` forwards to a provider with the real key in place of the
 * token; CONNECT and absolute-URL requests are egress, served only for allowlisted hosts.
 */
export class AppleboxProxy {
  readonly server: http.Server;
  private readonly opts: ProxyOptions;
  private readonly upstreams: Map<string, Upstream>;
  private readonly sockets = new Set<Duplex>();

  constructor(opts: ProxyOptions) {
    this.opts = opts;
    this.upstreams = new Map(opts.upstreams.map((u) => [routePath(u), u]));
    this.server = http.createServer((req, res) => void this.onRequest(req, res));
    this.server.on('connect', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => void this.onConnect(req, socket, head));
    this.server.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
    // Streams to models can be quiet for minutes
    this.server.requestTimeout = 0;
    this.server.headersTimeout = 60_000;
  }

  /** Listens, retrying while the address does not exist yet (the gateway appears once a container is on the network). */
  async listen(timeoutMs = 30_000): Promise<void> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (err: Error) => reject(err);
          this.server.once('error', onError);
          this.server.listen(this.opts.port, this.opts.host, () => {
            this.server.off('error', onError);
            resolve();
          });
        });
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EADDRNOTAVAIL' || Date.now() > end) throw err;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  private emit(e: Omit<EgressEvent, 'time'>): void {
    this.opts.onEvent?.({ time: new Date().toISOString(), ...e });
  }

  private async fromClient(socket: { remoteAddress?: string }): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const client = await Promise.race([this.opts.client, new Promise<null>((r) => (timer = setTimeout(() => r(null), 30_000)))]);
    clearTimeout(timer);
    return client !== null && plainAddress(socket.remoteAddress) === client;
  }

  private async onRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!(await this.fromClient(req.socket))) return void req.socket.destroy();
    const raw = req.url ?? '/';
    if (raw.startsWith('/')) return this.route(req, res, new URL(raw, 'http://applebox'));
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return this.text(res, 400, 'applebox: bad request URL\n');
    }
    // A client that sends even the LLM calls through its proxy
    const self = splitHostPort(url.host, 80);
    if (self && self.host === this.opts.host && self.port === this.opts.port) return this.route(req, res, url);
    if (url.protocol !== 'http:') return this.text(res, 400, 'applebox: only http:// is proxied this way; https goes through CONNECT\n');
    const port = Number(url.port || 80);
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!isAllowed(this.opts.allow(), host, port)) {
      this.emit({ action: 'deny', method: req.method ?? 'GET', host, port });
      return this.text(res, 403, denialText(host, port), { 'x-applebox-denied': suggestEntry(host, port) });
    }
    this.emit({ action: 'allow', method: req.method ?? 'GET', host, port });
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !HOP.has(k)));
    const up = http.request({ host, port, method: req.method, path: url.pathname + url.search, headers: { ...headers, host: url.host } }, (pres) => {
      res.writeHead(pres.statusCode ?? 502, stripHop(pres.headers));
      pres.pipe(res);
    });
    up.on('error', (err) => {
      this.emit({ action: 'error', method: req.method ?? 'GET', host, port, detail: err.message });
      if (!res.headersSent) this.text(res, 502, `applebox: could not reach ${host}:${port}: ${err.message}\n`);
      else res.destroy();
    });
    req.pipe(up);
  }

  private async onConnect(req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    socket.on('error', () => undefined);
    if (!(await this.fromClient(req.socket))) return void socket.destroy();
    const target = splitHostPort(req.url ?? '', 443);
    if (!target) return void socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    const { host, port } = target;
    if (!isAllowed(this.opts.allow(), host, port)) {
      this.emit({ action: 'deny', method: 'CONNECT', host, port });
      const body = denialText(host, port);
      return void socket.end(
        `HTTP/1.1 403 Blocked by applebox - allow with: applebox allow ${suggestEntry(host, port)}\r\n` +
          `Content-Type: text/plain\r\nX-Applebox-Denied: ${suggestEntry(host, port)}\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
    }
    this.emit({ action: 'allow', method: 'CONNECT', host, port });
    const upstream = net.connect(port, host);
    upstream.once('connect', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', (err) => {
      this.emit({ action: 'error', method: 'CONNECT', host, port, detail: err.message });
      const body = `applebox: could not reach ${host}:${port}: ${err.message}\n`;
      if (socket.writable) socket.end(`HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    });
    socket.on('close', () => upstream.destroy());
    upstream.on('close', () => socket.destroy());
  }

  /** /llm/<id>/… and /svc/<name>/…: forwarded with the token swapped for the real key. */
  private route(req: http.IncomingMessage, res: http.ServerResponse, url: URL): void {
    const m = /^\/(llm|svc)\/([^/]+)(\/.*)?$/.exec(url.pathname);
    const up = m ? this.upstreams.get(`/${m[1]}/${decodeURIComponent(m[2]!)}`) : undefined;
    if (!m || !up) return this.json(res, 404, `applebox: no route ${url.pathname} (known: ${[...this.upstreams.keys()].join(', ') || 'none'})`);
    const { token } = this.opts;
    const key = up.secret?.value;
    let authorized = false;
    const headers: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (HOP.has(k) || v === undefined) continue;
      const value = Array.isArray(v) ? v.join(', ') : v;
      if (value.includes(token)) {
        authorized = true;
        if (key) headers[k] = value.split(token).join(key);
        continue;
      }
      headers[k] = value;
    }
    const params = new URLSearchParams(url.search);
    for (const [k, v] of [...params]) {
      if (!v.includes(token)) continue;
      authorized = true;
      if (key) params.set(k, v.split(token).join(key));
      else params.delete(k);
    }
    if (!authorized) return this.json(res, 401, 'applebox: this request does not carry the run token');
    Object.assign(headers, up.headers);
    const query = params.toString();
    const target = new URL(up.url.replace(/\/+$/, '') + (m[3] ?? '') + (query ? `?${query}` : ''));
    headers.host = target.host;
    const mod = target.protocol === 'https:' ? https : http;
    const preq = mod.request(target, { method: req.method, headers }, (pres) => {
      res.writeHead(pres.statusCode ?? 502, stripHop(pres.headers));
      pres.pipe(res);
    });
    preq.on('error', (err) => {
      if (!res.headersSent) this.json(res, 502, `applebox: could not reach ${up.provider} at ${target.origin}: ${err.message}`);
      else res.destroy();
    });
    res.on('close', () => {
      if (!res.writableFinished) preq.destroy();
    });
    req.pipe(preq);
  }

  private text(res: http.ServerResponse, status: number, body: string, extra: Record<string, string> = {}): void {
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', ...extra });
    res.end(body);
  }

  /** Errors the model clients show: the OpenAI/Anthropic shape `{ error: { message } }`. */
  private json(res: http.ServerResponse, status: number, message: string): void {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { type: 'applebox', message } }));
  }
}

function stripHop(h: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  // Node re-frames the body itself (chunked when there is no content-length)
  return Object.fromEntries(Object.entries(h).filter(([k]) => !HOP.has(k)));
}

/**
 * Forwards a port to a target: a host port to the container (Apple's `-p` does not carry connections on this setup),
 * or the box's gateway to the gate's sshd. `from` limits who may connect (the gate relay serves its box only).
 */
export function forwardPort(hostAddress: string, hostPort: number, target: () => string | null, targetPort: number, from?: (remote: string) => boolean): Promise<net.Server> {
  const server = net.createServer((client) => {
    const host = target();
    if (!host || (from && !from(plainAddress(client.remoteAddress)))) return void client.destroy();
    const upstream = net.connect(targetPort, host);
    client.pipe(upstream).pipe(client);
    const done = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on('error', done);
    upstream.on('error', done);
    client.on('close', done);
    upstream.on('close', done);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(hostPort, hostAddress, () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}
