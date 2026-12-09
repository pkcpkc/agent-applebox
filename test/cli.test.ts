import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test, vi } from 'vitest';
import { main, reportError } from '../src/cli.ts';
import { ConfigError, loadConfig } from '../src/config.ts';
import { DenialReporter } from '../src/denials.ts';
import { cleanEnv, fakeContainer, tmp, withEnv, write } from './helpers.ts';

let out: string[];
let err: string[];
let cwd: string;
let env: NodeJS.ProcessEnv;
const startDir = process.cwd();

beforeEach(() => {
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.join(' ')));
  vi.spyOn(process.stderr, 'write').mockImplementation((s: string | Uint8Array) => (err.push(String(s)), true));
  cwd = tmp();
  process.chdir(cwd);
  env = cleanEnv();
});

afterEach(() => {
  process.chdir(startDir);
  vi.restoreAllMocks();
});

/** Runs the CLI in `cwd` with the clean environment (and a fake container CLI on PATH). */
const run = (...argv: string[]) => {
  const fake = fakeContainer();
  return withEnv(
    // HOME too: gate setup writes a LaunchAgent under ~/Library, and a box's DerivedData goes there
    { HOME: env.HOME, APPLEBOX_HOME: env.APPLEBOX_HOME, APPLEBOX_WORKTREES: env.APPLEBOX_WORKTREES, PI_CODING_AGENT_DIR: env.PI_CODING_AGENT_DIR, CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR, APPLEBOX_KEYCHAIN: 'off', APPLEBOX_AGENT: undefined, PATH: `${fake.dir}:${process.env.PATH}` },
    () => main(argv),
  );
};
const text = () => out.join('\n');

test('help lists the commands', async () => {
  assert.equal(await run('--help'), 0);
  for (const c of ['run', 'shell', 'up', 'attach', 'build', 'print', 'init', 'allow', 'denied', 'secret', 'doctor', 'shim', 'create', 'boxes', 'push', 'destroy', 'firewall', 'gate setup']) assert.match(text(), new RegExp(`^  ${c}`, 'm'));
});

test('init writes a starter applebox.yaml that loads, and refuses to overwrite it', async () => {
  assert.equal(await run('init'), 0);
  const file = path.join(cwd, 'applebox.yaml');
  assert.ok(fs.existsSync(file));
  loadConfig(cwd, undefined, env);
  assert.equal(await run('init'), 1);
  assert.match(text(), /exists/);
});

test('allow, disallow, denied and allow --pending', async () => {
  assert.equal(await run('denied'), 0);
  assert.match(text(), /Nothing blocked/);
  const r = new DenialReporter(path.join(env.APPLEBOX_HOME!, path.basename(cwd).toLowerCase().replace(/[^a-z0-9_.-]+/g, '-')), 'off');
  r.record({ time: new Date().toISOString(), action: 'deny', method: 'CONNECT', host: 'example.com', port: 443 });
  r.record({ time: new Date().toISOString(), action: 'deny', method: 'CONNECT', host: 'pypi.org', port: 443 });
  out = [];
  await run('denied');
  assert.match(text(), /example\.com[\s\S]*applebox allow/);

  assert.equal(await run('allow', 'pypi.org'), 0);
  assert.match(text(), /Allowed: pypi\.org/);
  out = [];
  await run('allow', '--pending');
  assert.match(text(), /example\.com/);
  assert.doesNotMatch(text(), /^pypi\.org$/m);
  out = [];
  assert.equal(await run('disallow', 'pypi.org'), 0);
  assert.match(text(), /Removed: pypi\.org/);
  await assert.rejects(run('allow'), ConfigError);
  await assert.rejects(run('allow', 'http://bad'), /Not an allowlist entry/);
});

test('print shows the folders, the routes and the container command', async () => {
  write(path.join(cwd, 'applebox.yaml'), 'llm:\n  local: { upstream: "http://127.0.0.1:1234/v1" }\negress: { allow: [pypi.org] }\nports: ["5173:5173"]\n');
  assert.equal(await run('print'), 0);
  const t = text();
  for (const s of ['Folders the box sees', cwd, '/llm/local', 'pypi.org', '127.0.0.1:5173 → box :5173', 'container run --rm -i -t', 'Agent   pi 1.6.0', 'Run token in APPLEBOX_TOKEN']) assert.ok(t.includes(s), s);
});

test('doctor checks the service, the network, the config and the image', async () => {
  assert.equal(await run('doctor'), 0);
  const t = text();
  assert.match(t, /ok {4}container CLI version 0\.11\.0/);
  assert.match(t, /ok {4}box networks: one per box, host-only, from 10\.213\.0\.0\/16/);
  assert.match(t, /warn {2}image .* not built yet/);
  assert.match(t, /pf anchor/);
});

test('shim install writes an executable pi that runs applebox; remove deletes it', async () => {
  assert.equal(await run('shim', 'install'), 0);
  const shim = path.join(env.APPLEBOX_HOME!, 'bin', 'pi');
  const body = fs.readFileSync(shim, 'utf8');
  assert.ok(fs.statSync(shim).mode & 0o100);
  assert.ok(body.includes(process.execPath) && body.includes('bin/applebox.js') && body.includes('APPLEBOX_AGENT=pi exec') && body.includes('run -- "$@"') && body.includes('APPLEBOX_DISABLE') && !body.includes('PIBOX'));
  assert.equal(await run('shim', 'remove'), 0);
  assert.ok(!fs.existsSync(shim));
  assert.equal(await run('shim', 'install', 'claude'), 0);
  assert.ok(fs.readFileSync(path.join(env.APPLEBOX_HOME!, 'bin', 'claude'), 'utf8').includes('APPLEBOX_AGENT=claude exec'));
  await assert.rejects(run('shim'), /shim install\|remove/);
  for (const a of ['codex', 'opencode']) {
    assert.equal(await run('shim', 'install', a), 0);
    assert.ok(fs.readFileSync(path.join(env.APPLEBOX_HOME!, 'bin', a), 'utf8').includes(`APPLEBOX_AGENT=${a} exec`));
  }
  await assert.rejects(run('shim', 'install', 'aider'), /shim install\|remove \[pi\|claude\|codex\|opencode\]/);
});

test('usage errors, and how errors are reported', async () => {
  await assert.rejects(run('secret', 'get', 'x'), /secret set\|rm/);
  await assert.rejects(run('-c'), /-c needs a path/);
  await assert.rejects(run('-c', 'missing.yaml', 'print'), /No such config/);
  assert.equal(reportError(new ConfigError('bad config')), 1);
  assert.ok(err.some((e) => e === 'applebox: bad config\n'));
  assert.equal(reportError(new Error('boom')), 1);
  assert.ok(err.some((e) => /applebox: Error: boom[\s\S]*at /.test(e)));
});

test('print and doctor with egress: open', async () => {
  write(path.join(cwd, 'applebox.yaml'), 'egress: open\n');
  assert.equal(await run('print'), 0);
  assert.match(text(), /Egress open: internet and DNS, not through the proxy/);
  assert.match(text(), /--network applebox-open/);
  out = [];
  assert.equal(await run('doctor'), 0);
  assert.match(text(), /network "applebox-open" is NAT/);
});

test('attach without a box that is up says how to start one', async () => {
  await assert.rejects(run('attach'), /No box is up for .*: start one with applebox up/);
});

test('create, boxes, print --box, push without --yes, destroy', async () => {
  const repo = tmp();
  const g = (...a: string[]) => execFileSync('git', a, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  g('init', '-q');
  g('commit', '-q', '--allow-empty', '-m', 'init');
  await assert.rejects(run('create'), /applebox create <repo>/);
  assert.equal(await run('create', repo), 0);
  const id = /Box (\w{6})/.exec(text())![1]!;
  assert.match(text(), new RegExp(`Next: applebox run ${id}`));
  out = [];
  assert.equal(await run('boxes'), 0);
  assert.match(text(), new RegExp(`${id}  agent/${id}\\s+0 commits`));
  out = [];
  assert.equal(await run('--box', id, 'print'), 0);
  assert.match(text(), new RegExp(`Box\\s+${id}`));
  assert.match(text(), new RegExp(`--network applebox-${id}`));
  out = [];
  assert.equal(await run('push', id), 0);
  assert.match(text(), /nothing to push/);
  await assert.rejects(run('--box', 'ffffff', 'print'), /No box ffffff/);
  assert.equal(await run('destroy', id), 0);
  out = [];
  await run('boxes');
  assert.match(text(), /No boxes/);
  // A box whose worktree is gone can still be destroyed
  assert.equal(await run('create', repo), 0);
  const gone = /Box (\w{6})/.exec(text())![1]!;
  fs.rmSync(path.join(env.APPLEBOX_WORKTREES!, gone), { recursive: true, force: true });
  out = [];
  await run('boxes');
  assert.match(text(), /worktree missing/);
  assert.equal(await run('destroy', gone, '--discard'), 0);
});

test('firewall shows the anchor and its status; gate setup needs a gate: config', async () => {
  assert.equal(await run('firewall'), 0);
  assert.match(text(), /pf anchor (missing|outdated|current)/);
  assert.match(text(), /block drop in quick from <applebox_boxes> to any/);
  await assert.rejects(run('gate', 'setup'), /No gate:/);
  await assert.rejects(run('gate'), /gate setup/);
  write(path.join(cwd, 'applebox.yaml'), 'gate: { sshd: "127.0.0.1:1" }\n');
  out = [];
  assert.equal(await run('gate', 'setup'), 0);
  assert.match(text(), /launchctl bootstrap gui\/\d+ /);
  assert.ok(fs.existsSync(path.join(env.APPLEBOX_HOME!, 'gate', 'sshd_config')));
  assert.ok(fs.existsSync(path.join(env.HOME!, 'Library', 'LaunchAgents', 'dev.applebox.gate.plist')), 'the LaunchAgent goes into the test HOME');
  out = [];
  assert.equal(await run('doctor'), 1, 'no sshd and no agent-gate: the gate checks fail');
  assert.match(text(), /FAIL {2}no gate sshd on 127\.0\.0\.1:1\b/);
});

test('applebox is the only command; APPLEBOX_AGENT picks the agent', () => {
  const bin = path.join(startDir, 'bin');
  assert.ok(!fs.existsSync(path.join(bin, 'pibox.js')));
  const help = execFileSync(process.execPath, [path.join(bin, 'applebox.js'), '--help'], { encoding: 'utf8' });
  assert.match(help, /^applebox: run a coding agent \(pi, Claude Code, Codex or opencode\)/);
  assert.doesNotMatch(help, /pibox/);
  write(path.join(cwd, 'applebox.yaml'), 'agent: claude\nllm: { anthropic: { upstream: "http://127.0.0.1:1" } }\n');
  const envs = { ...process.env, APPLEBOX_HOME: env.APPLEBOX_HOME, APPLEBOX_KEYCHAIN: 'off', APPLEBOX_AGENT: undefined, PATH: `${fakeContainer().dir}:${process.env.PATH}` };
  assert.match(execFileSync(process.execPath, [path.join(bin, 'applebox.js'), 'print'], { cwd, encoding: 'utf8', env: envs }), /Agent\s+claude /);
  const codex = execFileSync(process.execPath, [path.join(bin, 'applebox.js'), 'print'], { cwd, encoding: 'utf8', env: { ...envs, APPLEBOX_AGENT: 'codex' } });
  assert.match(codex, /Agent\s+codex 0\.175\.0/);
  assert.match(codex, /\/llm\/anthropic/);
});
