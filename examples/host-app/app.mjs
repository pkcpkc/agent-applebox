#!/usr/bin/env node
// An app driving pi in an applebox box (e.g. a chat panel in your own app), runnable without any API key:
//   node examples/host-app/app.mjs
//
// The app serves three things on 127.0.0.1, all reached by the box only through the applebox proxy:
//   /v1/chat/completions  a scripted "model" (stands in for the app's LLM gateway)
//   /api/orders/:id       the app's own API, which pi's extension calls (needs the app's token)
// It starts `applebox run -- --mode rpc`, sends one prompt, prints pi's events, and reads the artifact pi wrote.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.APP_PORT ?? 18790);
const TOKEN = crypto.randomBytes(16).toString('hex'); // the app's real token: it stays here
const OUT = path.join(here, 'out');
const applebox = path.join(here, '..', '..', 'bin', 'applebox.js');
const seen = [];

const ORDERS = { 42: { customer: 'Ada Lovelace', items: [{ name: 'Difference engine gear', qty: 3, price: 12.5 }, { name: 'Punch cards (box)', qty: 2, price: 4 }] } };

/** The scripted model: look the order up, write the invoice, then answer. */
function modelReply(body) {
  const tools = body.messages.filter((m) => m.role === 'tool');
  const writeTool = body.tools?.find((t) => t.function.name === 'write');
  if (tools.length === 0) return { tool: { name: 'lookup_order', args: { id: '42' } } };
  if (tools.length === 1) {
    const order = JSON.parse(tools[0].content.map ? tools[0].content.map((c) => c.text).join('') : tools[0].content);
    const total = order.items.reduce((s, i) => s + i.qty * i.price, 0);
    const md = [`# Invoice for order 42`, ``, `Customer: ${order.customer}`, ``, `| Item | Qty | Price |`, `|---|---:|---:|`,
      ...order.items.map((i) => `| ${i.name} | ${i.qty} | ${(i.qty * i.price).toFixed(2)} |`), ``, `**Total: ${total.toFixed(2)}**`, ``].join('\n');
    const props = Object.keys(writeTool?.function.parameters?.properties ?? { path: 1, content: 1 });
    const fileKey = props.find((k) => /path|file/i.test(k)) ?? 'path';
    const textKey = props.find((k) => /content|text/i.test(k)) ?? 'content';
    return { tool: { name: 'write', args: { [fileKey]: path.join(OUT, 'invoice-42.md'), [textKey]: md } } };
  }
  return { text: `Done: the invoice for order 42 is in ${path.join(OUT, 'invoice-42.md')}.` };
}

function sse(res, reply) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'scripted', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  if (reply.tool) {
    res.write(chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: 'function', function: { name: reply.tool.name, arguments: JSON.stringify(reply.tool.args) } }] }));
    res.write(chunk({}, 'tool_calls'));
  } else {
    res.write(chunk({ role: 'assistant', content: reply.text }));
    res.write(chunk({}, 'stop'));
  }
  res.end('data: [DONE]\n\n');
}

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const auth = req.headers.authorization ?? '';
    seen.push({ path: req.url, auth: auth === `Bearer ${TOKEN}` ? 'app token' : auth ? 'other' : 'none' });
    if (auth !== `Bearer ${TOKEN}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end('{"error":{"message":"bad token"}}');
    }
    if (req.url === '/v1/chat/completions') return sse(res, modelReply(JSON.parse(body)));
    const m = /^\/api\/orders\/(\d+)$/.exec(req.url);
    if (m && ORDERS[m[1]]) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(ORDERS[m[1]]));
    }
    res.writeHead(404);
    res.end('{}');
  });
});

/** Splits stdout into JSONL records on LF only (pi's RPC framing). */
function records(stream, onRecord) {
  let buf = '';
  stream.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line) onRecord(JSON.parse(line));
    }
  });
}

server.listen(PORT, '127.0.0.1', () => {
  fs.rmSync(path.join(OUT, 'invoice-42.md'), { force: true });
  const pi = spawn(process.execPath, [applebox, '-c', path.join(here, 'applebox.yaml'), 'run', '--', '--mode', 'rpc'], {
    env: { ...process.env, APP_TOKEN: TOKEN, APP_PORT: String(PORT) },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  records(pi.stdout, (r) => {
    if (r.type === 'tool_execution_start') console.log(`app: pi calls ${r.toolName}`);
    if (r.type === 'message_end' && r.message?.role === 'assistant') {
      const text = (r.message.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('');
      if (text) console.log(`app: pi says: ${text}`);
    }
    if (r.type === 'agent_settled') pi.stdin.end();
  });
  pi.stdin.write(JSON.stringify({ id: '1', type: 'prompt', message: 'Write the invoice for order 42.' }) + '\n');
  pi.on('exit', (code) => {
    server.close();
    const file = path.join(OUT, 'invoice-42.md');
    console.log(`\napp: requests the app saw: ${seen.map((s) => `${s.path} (${s.auth})`).join(', ')}`);
    console.log(fs.existsSync(file) ? `app: the artifact, read on the Mac:\n\n${fs.readFileSync(file, 'utf8')}` : 'app: no artifact written');
    process.exit(code ?? 1);
  });
});
