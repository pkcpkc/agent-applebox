import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { adapterFor, claude, claudeProjectFolder, sanitizeClaudeSettings, tokenVariables } from '../src/agents.ts';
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
