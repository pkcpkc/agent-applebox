import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { parse as parseToml } from 'smol-toml';
import { adapterFor, claude, claudeProjectFolder, codex, opencode, sanitizeClaudeSettings, stripJsonc, tokenVariables } from '../src/agents.ts';
import { agentImage } from '../src/image.ts';
import { loadConfig } from '../src/config.ts';
import { makePlan, TOKEN_VALUE } from '../src/session.ts';
import { cleanEnv, tmp, write } from './helpers.ts';

const GW = '10.213.1.1';

function claudeHost(env: NodeJS.ProcessEnv): string {
  const dir = env.CLAUDE_CONFIG_DIR!;
  write(path.join(dir, 'CLAUDE.md'), 'Be terse.\n');
  write(path.join(dir, 'skills', 'demo', 'SKILL.md'), '# demo');
  write(path.join(dir, 'agents', 'reviewer.md'), '# reviewer');
  write(path.join(dir, '.credentials.json'), '{"claudeAiOauth":{"accessToken":"sk-ant-oat-secret"}}');
  write(path.join(dir, '.claude.json'), '{"oauthAccount":{"emailAddress":"me@example.com"}}');
  write(path.join(dir, 'projects', 'x', 'chat.jsonl'), '{}');
  write(path.join(dir, 'plugins', 'p', 'plugin.json'), '{}');
  write(
    path.join(dir, 'settings.json'),
    JSON.stringify({
      model: 'opus',
      apiKeyHelper: '~/bin/get-key.sh',
      enabledPlugins: { 'x@y': true },
      env: { ANTHROPIC_BASE_URL: 'https://elsewhere', ANTHROPIC_API_KEY: 'sk-ant-real', GITHUB_TOKEN: 'ghp', MAX_THINKING_TOKENS: '8000', FOO: 'bar' },
      permissions: { allow: ['Bash(npm test)'] },
    }),
  );
  return dir;
}

test('the Claude Code plan: the proxy as ANTHROPIC_BASE_URL, the token as ANTHROPIC_API_KEY by name, the key on the Mac', () => {
  const dir = tmp();
  write(path.join(dir, 'applebox.yaml'), 'agent: claude\nllm: { anthropic: { secret: env:MY_KEY }, openai: {} }\n');
  const cfg = loadConfig(dir, undefined, cleanEnv({ MY_KEY: 'sk-ant-console' }));
  assert.equal(adapterFor(cfg), claude);
  const plan = makePlan(cfg, { kind: 'agent', args: ['-p', 'hi'] }, GW, 47100, false);
  assert.equal(plan.spec.env.ANTHROPIC_BASE_URL, `http://${GW}:47100/llm/anthropic`);
  assert.equal(plan.spec.env.CLAUDE_CONFIG_DIR, '/applebox/agent');
  assert.equal(plan.spec.env.DISABLE_AUTOUPDATER, '1');
  assert.equal(plan.spec.env.ANTHROPIC_API_KEY, undefined);
  assert.deepEqual(plan.parentEnv, { APPLEBOX_TOKEN: TOKEN_VALUE, ANTHROPIC_API_KEY: TOKEN_VALUE });
  assert.deepEqual(tokenVariables(plan.agent), ['APPLEBOX_TOKEN', 'ANTHROPIC_API_KEY']);
  const [up] = plan.agent.upstreams;
  assert.deepEqual([up!.id, up!.url, up!.secret?.value], ['anthropic', 'https://api.anthropic.com', 'sk-ant-console']);
  assert.ok(plan.warnings.some((w) => /llm\.openai: Claude Code only talks to the Anthropic API/.test(w)));
  assert.ok(!plan.args.join(' ').includes('sk-ant-console'));
  assert.deepEqual(plan.args.slice(-3), ['claude', '-p', 'hi']);
  assert.match(plan.image.tag, /^applebox\/base:claude-/);
});

test('without a key the Claude Code plan warns; ANTHROPIC_API_KEY on the Mac is used when set', () => {
  const dir = tmp();
  write(path.join(dir, 'applebox.yaml'), 'agent: claude\n');
  const none = makePlan(loadConfig(dir, undefined, cleanEnv()), { kind: 'agent', args: [] }, GW, 1, false);
  assert.ok(none.warnings.some((w) => /no Anthropic key/.test(w)));
  const env = makePlan(loadConfig(dir, undefined, cleanEnv({ ANTHROPIC_API_KEY: 'sk-env' })), { kind: 'agent', args: [] }, GW, 1, false);
  assert.equal(env.agent.upstreams[0]!.secret?.source, 'env ANTHROPIC_API_KEY');
});

test('the box config dir: instructions, settings, skills and agents; never credentials, OAuth state, sessions or plugins', () => {
  const env = cleanEnv();
  claudeHost(env);
  const dir = tmp();
  write(path.join(dir, 'applebox.yaml'), 'agent: claude\n');
  const cfg = loadConfig(dir, undefined, env);
  const agentDir = path.join(tmp(), 'agent');
  const plan = makePlan(cfg, { kind: 'agent', args: [] }, GW, 1, false);
  const token = 'a'.repeat(44) + 'TOKENTAIL0123456789x';
  claude.plan(cfg, 'http://gw:1', dir, agentDir).write(agentDir, { token, cwd: dir, notice: 'You run inside applebox.' });
  assert.deepEqual(fs.readdirSync(agentDir).sort(), ['.claude.json', 'CLAUDE.md', 'agents', 'settings.json', 'skills']);
  assert.equal(fs.readFileSync(path.join(agentDir, 'CLAUDE.md'), 'utf8'), 'Be terse.\n\nYou run inside applebox.\n');
  const settings = JSON.parse(fs.readFileSync(path.join(agentDir, 'settings.json'), 'utf8'));
  assert.deepEqual(settings, { model: 'opus', env: { MAX_THINKING_TOKENS: '8000', FOO: 'bar' }, permissions: { allow: ['Bash(npm test)'] } });
  const state = JSON.parse(fs.readFileSync(path.join(agentDir, '.claude.json'), 'utf8'));
  assert.deepEqual(state.customApiKeyResponses.approved, [token.slice(-20)]);
  assert.equal(state.projects[dir].hasTrustDialogAccepted, true);
  assert.equal(state.oauthAccount, undefined);
  const all = fs.readdirSync(agentDir, { recursive: true }).join('\n') + JSON.stringify(state) + JSON.stringify(settings);
  for (const s of ['sk-ant-oat-secret', 'me@example.com', 'sk-ant-real', 'ghp', 'credentials', 'chat.jsonl', 'plugin.json']) assert.ok(!all.includes(s), s);
  // Sessions next to this Mac's Claude Code ones for the folder
  const host = path.join(env.CLAUDE_CONFIG_DIR!, 'projects', claudeProjectFolder(dir));
  assert.ok(plan.spec.binds.some((b) => b.host === host && b.at === `/applebox/agent/projects/${claudeProjectFolder(dir)}` && b.mode === 'rw'));
});

test('claude: none copies nothing of the Mac; sessions: ephemeral binds none', () => {
  const env = cleanEnv();
  claudeHost(env);
  const dir = tmp();
  write(path.join(dir, 'applebox.yaml'), 'agent: claude\nclaude: none\nsessions: ephemeral\n');
  const cfg = loadConfig(dir, undefined, env);
  const agentDir = path.join(tmp(), 'agent');
  const p = claude.plan(cfg, 'http://gw:1', dir, agentDir);
  p.write(agentDir, { token: 'x'.repeat(30), cwd: dir, notice: null });
  assert.deepEqual(fs.readdirSync(agentDir).sort(), ['.claude.json', 'settings.json']);
  assert.deepEqual(p.binds, []);
});

test('sanitizeClaudeSettings and the project folder name', () => {
  assert.deepEqual(sanitizeClaudeSettings({ awsCredentialExport: 'x', otelHeadersHelper: 'y', theme: 'dark' }), { theme: 'dark' });
  assert.equal(claudeProjectFolder('/Users/a/my.app'), '-Users-a-my-app');
});

function codexHost(env: NodeJS.ProcessEnv): string {
  const dir = env.CODEX_HOME!;
  write(path.join(dir, 'AGENTS.md'), 'Use pnpm.\n');
  write(path.join(dir, 'prompts', 'review.md'), '# review');
  write(path.join(dir, 'auth.json'), '{"OPENAI_API_KEY":"sk-codex-secret"}');
  write(path.join(dir, 'history.jsonl'), '{"text":"private history"}');
  write(path.join(dir, 'sessions', '2026', '12', '01', 'rollout-x.jsonl'), '{}');
  write(
    path.join(dir, 'config.toml'),
    [
      'model = "gpt-6"',
      'model_provider = "azure"',
      'approval_policy = "on-request"',
      'notify = ["/Users/me/bin/notify.sh"]',
      'experimental_bearer_token = "sk-literal"',
      'openai_base_url = "https://elsewhere"',
      '[model_providers.azure]',
      'base_url = "https://azure.example"',
      'env_key = "AZURE_KEY"',
      '[projects."/Users/me/secret-project"]',
      'trust_level = "trusted"',
      '[mcp_servers.docs]',
      'command = "npx"',
      'args = ["docs-mcp"]',
      'bearer_token = "sk-mcp"',
      'env = { DOCS_API_KEY = "sk-docs", DOCS_REGION = "eu" }',
      '[profiles.fast]',
      'model = "gpt-6-mini"',
      'model_provider = "azure"',
    ].join('\n'),
  );
  return dir;
}

test('the Codex plan: providers at their proxy routes, the run token by name, the key on the Mac', () => {
  const dir = tmp();
  write(path.join(dir, 'applebox.yaml'), 'agent: codex\nllm: { openai: { secret: env:MY_KEY }, openrouter: {} }\n');
  const cfg = loadConfig(dir, undefined, cleanEnv({ MY_KEY: 'sk-openai' }));
  assert.equal(adapterFor(cfg), codex);
  const plan = makePlan(cfg, { kind: 'agent', args: ['exec', 'hi'] }, GW, 47100, false);
  assert.equal(plan.spec.env.CODEX_HOME, '/applebox/agent');
  assert.deepEqual(plan.parentEnv, { APPLEBOX_TOKEN: TOKEN_VALUE });
  const ups = plan.agent.upstreams.map((u) => [u.id, u.url, u.secret?.value ?? null]);
  assert.deepEqual(ups, [['openai', 'https://api.openai.com/v1', 'sk-openai'], ['openrouter', 'https://openrouter.ai/api/v1', null]]);
  assert.ok(plan.warnings.some((w) => /llm\.openrouter: Codex speaks the OpenAI Responses API/.test(w)));
  assert.ok(plan.warnings.some((w) => /provider "openrouter": no key/.test(w)));
  assert.deepEqual(plan.args.slice(-3), ['codex', 'exec', 'hi']);
  assert.ok(!plan.args.join(' ').includes('sk-openai'));
  assert.match(plan.image.tag, /^applebox\/base:codex-0\.175\.0-/);
  // Without llm: the providers whose key is set on the Mac, else openai
  const bare = tmp();
  write(path.join(bare, 'applebox.yaml'), 'agent: codex\n');
  assert.deepEqual(codex.plan(loadConfig(bare, undefined, cleanEnv()), 'http://gw:1', bare, tmp()).upstreams.map((u) => u.id), ['openai']);
  assert.deepEqual(codex.plan(loadConfig(bare, undefined, cleanEnv({ XAI_API_KEY: 'x' })), 'http://gw:1', bare, tmp()).upstreams.map((u) => u.id), ['xai']);
});

test('the box Codex home: a cleaned config.toml, instructions and prompts; never auth, history, sessions or Mac paths', () => {
  const env = cleanEnv({ OPENAI_API_KEY: 'sk-env' });
  codexHost(env);
  const dir = tmp();
  write(path.join(dir, 'applebox.yaml'), 'agent: codex\n');
  const cfg = loadConfig(dir, undefined, env);
  const agentDir = path.join(tmp(), 'agent');
  const p = codex.plan(cfg, 'http://gw:1', dir, agentDir);
  p.write(agentDir, { token: 't'.repeat(40), cwd: dir, notice: 'You run inside applebox.' });
  assert.deepEqual(fs.readdirSync(agentDir).sort(), ['AGENTS.md', 'config.toml', 'prompts']);
  assert.equal(fs.readFileSync(path.join(agentDir, 'AGENTS.md'), 'utf8'), 'Use pnpm.\n\nYou run inside applebox.\n');
  const text = fs.readFileSync(path.join(agentDir, 'config.toml'), 'utf8');
  const conf = JSON.parse(JSON.stringify(parseToml(text))) as Record<string, any>;
  assert.equal(conf.model, 'gpt-6');
  assert.equal(conf.approval_policy, 'on-request');
  assert.equal(conf.sandbox_mode, 'danger-full-access');
  assert.equal(conf.model_provider, 'applebox-openai');
  assert.deepEqual(conf.model_providers, { 'applebox-openai': { name: 'openai (applebox proxy)', base_url: 'http://gw:1/llm/openai', env_key: 'APPLEBOX_TOKEN', wire_api: 'responses' } });
  assert.deepEqual(conf.projects, { [dir]: { trust_level: 'trusted' } });
  assert.equal(conf.check_for_update_on_startup, false);
  assert.deepEqual([conf.analytics.enabled, conf.feedback.enabled, conf.otel.exporter], [false, false, 'none']);
  assert.deepEqual(conf.mcp_servers.docs, { command: 'npx', args: ['docs-mcp'], env: { DOCS_REGION: 'eu' } });
  assert.deepEqual(conf.profiles.fast, { model: 'gpt-6-mini' });
  for (const x of ['notify', 'sk-literal', 'elsewhere', 'azure', 'secret-project', 'sk-mcp', 'sk-docs', 'sk-env', 'sk-codex-secret', 'private history']) assert.ok(!text.includes(x), x);
  // Sessions: ~/.applebox, never the Mac's ~/.codex/sessions (it holds every folder's)
  assert.deepEqual(p.binds, [{ host: path.join(cfg.stateDir, 'codex-sessions'), at: '/applebox/agent/sessions', mode: 'rw' }]);
  write(path.join(dir, 'applebox.yaml'), 'agent: codex\nsessions: ephemeral\ncodex: none\n');
  const none = codex.plan(loadConfig(dir, undefined, env), 'http://gw:1', dir, agentDir);
  assert.deepEqual(none.binds, []);
  none.write(agentDir, { token: 't'.repeat(40), cwd: dir, notice: null });
  assert.deepEqual(fs.readdirSync(agentDir), ['config.toml']);
});

test('the opencode plan and its config dir: providers at the proxy, {env:APPLEBOX_TOKEN}, nothing of the Mac\'s keys', () => {
  const env = cleanEnv({ ANTHROPIC_API_KEY: 'sk-ant', OPENAI_API_KEY: 'sk-oai' });
  const host = path.join(env.XDG_CONFIG_HOME!, 'opencode');
  write(path.join(host, 'AGENTS.md'), 'Be brief.\n');
  write(path.join(host, 'agents', 'review.md'), '# review');
  write(path.join(host, 'node_modules', 'x', 'index.js'), '');
  write(
    path.join(host, 'opencode.jsonc'),
    `{
  // my setup
  "model": "anthropic/claude-sonnet-5-5",
  "theme": "a//b", /* not a comment inside a string */
  "providers": { "anthropic": { "settings": { "apiKey": "sk-literal", "baseURL": "https://elsewhere" } } },
  "provider": { "openai": { "options": { "apiKey": "sk-old" } } },
  "mcp": { "docs": { "type": "local", "command": ["npx", "docs"], "environment": { "DOCS_TOKEN": "sk-docs", "REGION": "eu" } } },
}`,
  );
  const dir = tmp();
  write(path.join(dir, 'applebox.yaml'), 'agent: opencode\n');
  const cfg = loadConfig(dir, undefined, env);
  assert.equal(adapterFor(cfg), opencode);
  const plan = makePlan(cfg, { kind: 'agent', args: ['run', 'hi'] }, GW, 47100, false);
  assert.deepEqual([plan.spec.env.XDG_CONFIG_HOME, plan.spec.env.XDG_DATA_HOME], ['/applebox/agent', '/applebox/agent/data']);
  assert.deepEqual(plan.agent.upstreams.map((u) => [u.id, u.secret?.source]), [['anthropic', 'env ANTHROPIC_API_KEY'], ['openai', 'env OPENAI_API_KEY']]);
  assert.deepEqual(plan.args.slice(-3), ['opencode', 'run', 'hi']);
  assert.ok(plan.spec.binds.some((b) => b.host === path.join(cfg.stateDir, 'opencode-data') && b.at === '/applebox/agent/data/opencode'));
  const agentDir = path.join(tmp(), 'agent');
  plan.agent.write(agentDir, { token: 't'.repeat(40), cwd: dir, notice: 'You run inside applebox.' });
  const conf = path.join(agentDir, 'opencode');
  assert.deepEqual(fs.readdirSync(conf).sort(), ['AGENTS.md', 'agents', 'opencode.json']);
  assert.equal(fs.readFileSync(path.join(conf, 'AGENTS.md'), 'utf8'), 'Be brief.\n\nYou run inside applebox.\n');
  const text = fs.readFileSync(path.join(conf, 'opencode.json'), 'utf8');
  const json = JSON.parse(text);
  assert.equal(json.model, 'anthropic/claude-sonnet-5-5');
  assert.equal(json.theme, 'a//b');
  assert.deepEqual(json.providers, {
    anthropic: { settings: { baseURL: `http://${GW}:47100/llm/anthropic/v1`, apiKey: '{env:APPLEBOX_TOKEN}' } },
    openai: { settings: { baseURL: `http://${GW}:47100/llm/openai`, apiKey: '{env:APPLEBOX_TOKEN}' } },
  });
  assert.deepEqual(json.enabled_providers, ['anthropic', 'openai']);
  assert.deepEqual([json.update, json.share, json.provider], ['disable', 'disabled', undefined]);
  assert.deepEqual(json.mcp.docs.environment, { REGION: 'eu' });
  for (const x of ['sk-literal', 'elsewhere', 'sk-old', 'sk-docs', 'sk-ant', 'sk-oai']) assert.ok(!text.includes(x), x);
});

test('the Codex and opencode images: their npm packages, scripts only where the binary is picked at install', () => {
  const dir = tmp();
  write(path.join(dir, 'applebox.yaml'), 'agent: codex\ncodex_version: 0.170.0\n');
  const c = agentImage(loadConfig(dir, undefined, cleanEnv()));
  assert.deepEqual([c.name, c.version], ['codex', '0.170.0']);
  assert.match(c.install, /--ignore-scripts .*@openai\/codex@0\.170\.0/);
  write(path.join(dir, 'applebox.yaml'), 'agent: opencode\n');
  const o = agentImage(loadConfig(dir, undefined, cleanEnv()));
  assert.deepEqual([o.name, o.version], ['opencode', '1.19.6']);
  assert.match(o.install, /opencode-ai@1\.19\.6/);
  assert.doesNotMatch(o.install, /--ignore-scripts/);
});

test('stripJsonc keeps strings and drops comments and trailing commas', () => {
  assert.deepEqual(JSON.parse(stripJsonc('{ "a": "x//y", /* c */ "b": "\\"//", // d\n "c": [1,], }')), { a: 'x//y', b: '"//', c: [1] });
});
