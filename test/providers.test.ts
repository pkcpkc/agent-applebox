import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { BUILTIN, planProviders, routePath, TOKEN_ENV, writeAgentDir } from '../src/providers.ts';
import { cleanEnv, tmp, write } from './helpers.ts';

function piDir(dir: string): string {
  const pi = path.join(dir, 'pi');
  write(path.join(pi, 'skills', 'demo', 'SKILL.md'), '# demo');
  write(path.join(pi, 'AGENTS.md'), 'be nice');
  write(path.join(pi, 'auth.json'), '{"openai":{"type":"api_key","key":"sk-host"}}');
  write(path.join(pi, 'mcp.json'), '{}');
  write(path.join(pi, 'trust.json'), '{}');
  write(path.join(pi, 'sessions', 'x.jsonl'), '{}');
  write(path.join(pi, 'settings.json'), '{"defaultProvider":"omlx","defaultModel":"qwen"}');
  write(
    path.join(pi, 'models.json'),
    JSON.stringify({
      providers: {
        omlx: {
          baseUrl: 'http://192.168.1.20:8000/v1',
          api: 'openai-completions',
          apiKey: '$OMLX_KEY',
          headers: { 'x-org': 'secret-org' },
          models: [{ id: 'qwen' }, { id: 'big', baseUrl: 'http://192.168.1.21:8000/v1' }],
        },
      },
    }),
  );
  return pi;
}

test('models.json goes through the proxy; keys and headers stay on the host', () => {
  const dir = tmp();
  piDir(dir);
  write(path.join(dir, 'applebox.yaml'), 'pi: ./pi\nllm:\n  openai: { secret: env:MY_OPENAI }\n  omlx: {}\n');
  const cfg = loadConfig(dir, undefined, cleanEnv({ MY_OPENAI: 'sk-real', OMLX_KEY: 'omlx-real' }));
  const plan = planProviders(cfg, 'http://gw:1');
  assert.deepEqual(plan.warnings, []);
  const by = Object.fromEntries(plan.upstreams.map((u) => [routePath(u), u]));
  assert.deepEqual(Object.keys(by).sort(), ['/llm/omlx', '/llm/omlx~1', '/llm/openai']);
  assert.equal(by['/llm/openai']!.url, BUILTIN.openai!.baseUrl);
  assert.deepEqual([by['/llm/openai']!.secret!.value, by['/llm/openai']!.secret!.source], ['sk-real', 'env MY_OPENAI']);
  assert.deepEqual([by['/llm/omlx']!.secret!.value, by['/llm/omlx']!.headers], ['omlx-real', { 'x-org': 'secret-org' }]);
  assert.equal(by['/llm/omlx~1']!.url, 'http://192.168.1.21:8000/v1');

  const text = JSON.stringify(plan.models);
  for (const secret of ['sk-real', 'omlx-real', 'secret-org', '192.168.1.2']) assert.ok(!text.includes(secret), secret);
  const omlx = plan.models.providers.omlx as { baseUrl: string; apiKey: string; models: { baseUrl?: string }[] };
  assert.deepEqual([omlx.baseUrl, omlx.apiKey], ['http://gw:1/llm/omlx', `$${TOKEN_ENV}`]);
  assert.deepEqual(omlx.models.map((m) => m.baseUrl), [undefined, 'http://gw:1/llm/omlx~1']);
  assert.equal(plan.settings.defaultProvider, 'omlx');
});

test('the agent dir gets skills, extensions and instructions, never credentials or sessions', () => {
  const dir = tmp();
  piDir(dir);
  write(path.join(dir, 'applebox.yaml'), 'pi: ./pi\n');
  const plan = planProviders(loadConfig(dir, undefined, cleanEnv()), 'http://gw:1');
  const out = path.join(tmp(), 'agent');
  writeAgentDir(out, plan);
  assert.deepEqual(fs.readdirSync(out).sort(), ['AGENTS.md', 'models.json', 'settings.json', 'skills']);
  writeAgentDir(out, plan);
  assert.ok(fs.existsSync(path.join(out, 'skills', 'demo', 'SKILL.md')));
});

test('the host layer: this Mac\'s pi, its API keys from auth.json and the environment', () => {
  const env = cleanEnv({ GROQ_API_KEY: 'gsk' });
  const agent = env.PI_CODING_AGENT_DIR!;
  write(path.join(agent, 'auth.json'), '{"anthropic":{"type":"api_key","key":"sk-ant"},"openai-codex":{"type":"oauth"}}');
  write(path.join(agent, 'settings.json'), '{"defaultProvider":"anthropic"}');
  write(path.join(agent, 'extensions', 'status.ts'), '// ext');
  const plan = planProviders(loadConfig(tmp(), undefined, env), 'http://gw:1');
  assert.deepEqual(plan.upstreams.map((u) => [u.id, u.secret?.source]), [['anthropic', 'host pi auth.json'], ['groq', 'env GROQ_API_KEY']]);
  const out = path.join(tmp(), 'agent');
  writeAgentDir(out, plan);
  assert.deepEqual(fs.readdirSync(out).sort(), ['extensions', 'models.json', 'settings.json']);
});

test('an explicit llm: turns off guessing; unknown providers warn; services become routes', () => {
  const dir = tmp();
  write(path.join(dir, 'applebox.yaml'), 'llm:\n  mystery: {}\nservices:\n  app: { url: "http://127.0.0.1:3000", secret: env:APP_TOKEN }\n');
  const plan = planProviders(loadConfig(dir, undefined, cleanEnv({ OPENAI_API_KEY: 'sk', APP_TOKEN: 'app-real' })), 'http://gw:1');
  assert.deepEqual(plan.upstreams.map(routePath), ['/svc/app']);
  assert.equal(plan.upstreams[0]!.secret!.value, 'app-real');
  assert.ok(plan.warnings.some((w) => /mystery.*no API URL/.test(w)));
  assert.ok(plan.warnings.some((w) => /no LLM provider/.test(w)));
});

test('a provider without a key is still routed (a local server)', () => {
  const dir = tmp();
  write(path.join(dir, 'applebox.yaml'), 'pi: none\nllm:\n  local: { upstream: "http://127.0.0.1:1234/v1" }\n');
  const plan = planProviders(loadConfig(dir, undefined, cleanEnv()), 'http://gw:1');
  assert.deepEqual(plan.upstreams.map((u) => [u.id, u.secret]), [['local', null]]);
});
