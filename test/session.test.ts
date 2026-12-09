import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { pi } from '../src/agents.ts';
import { attachArgs, containerCommand, ensureImage, freePort, isAlive, makePlan, notice, readUpState, sessionFolder, TOKEN_VALUE, upStatePath } from '../src/session.ts';
import { cleanEnv, fakeContainer, tmp, withEnv, write } from './helpers.ts';

const GW = '192.168.200.1';

test('sessionFolder matches the names pi gives per-folder session dirs', () => {
  assert.equal(sessionFolder('/Users/alice/Projects/shop'), '--Users-alice-Projects-shop--');
  assert.equal(sessionFolder('/tmp'), '--tmp--');
});

test('the run plan: mirror paths, project sessions, outputs, proxy env, token by name', () => {
  const env = cleanEnv();
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'refs'));
  write(path.join(dir, 'applebox.yaml'), 'mounts: [{ src: ./refs }]\noutputs: ./out\nenv: { BAR: bar }\nllm: { local: { upstream: "http://127.0.0.1:1234/v1" } }\n');
  const plan = makePlan(loadConfig(dir, undefined, env), { kind: 'agent', args: ['-p', 'hi'] }, GW, 4000, false);
  const a = plan.args.join(' ');
  const sessions = path.join(env.PI_CODING_AGENT_DIR!, 'sessions', sessionFolder(dir));
  for (const s of [
    `type=bind,source=${dir},target=${dir}`,
    `type=bind,source=${dir}/refs,target=${dir}/refs,readonly`,
    `type=bind,source=${dir}/out,target=${dir}/out`,
    `type=bind,source=${sessions},target=/applebox/agent/sessions/${sessionFolder(dir)}`,
    `-w ${dir}`,
    `HTTPS_PROXY=http://${GW}:4000`,
    `NO_PROXY=${GW},127.0.0.1,localhost`,
    `APPLEBOX_PROXY_ADDR=${GW}:4000`,
    `--network applebox-${plan.runId}`,
    'BAR=bar',
    `APPLEBOX_OUTPUTS=${dir}/out`,
    '-e APPLEBOX_TOKEN',
  ]) assert.ok(a.includes(s), s);
  assert.deepEqual(plan.args.slice(-2), ['-p', 'hi']);
  assert.ok(plan.mkdirs.includes(sessions) && plan.mkdirs.includes(path.join(dir, 'out')));
  assert.deepEqual(plan.parentEnv, { APPLEBOX_TOKEN: TOKEN_VALUE });
});

test('sessions: isolated, a path, ephemeral; no workdir means isolated', () => {
  const env = cleanEnv();
  const dir = tmp();
  const plan = (yaml: string) => {
    write(path.join(dir, 'applebox.yaml'), yaml);
    return makePlan(loadConfig(dir, undefined, env), { kind: 'agent', args: [] }, GW, 1, false);
  };
  const iso = plan('sessions: isolated\n');
  assert.ok(iso.spec.binds.some((b) => b.host.startsWith(path.join(env.APPLEBOX_HOME!, iso.spec.name.split('-')[1]!)) || b.host.includes('/sessions/')));
  const p = plan('sessions: ./chat\n');
  assert.ok(p.spec.binds.some((b) => b.host === path.join(dir, 'chat') && b.at === '/applebox/sessions'));
  assert.equal(p.spec.env.PI_CODING_AGENT_SESSION_DIR, '/applebox/sessions');
  const eph = plan('sessions: ephemeral\n');
  assert.equal(eph.spec.binds.filter((b) => b.at.includes('sessions')).length, 0);
  const none = plan('workdir: false\n');
  assert.equal(none.spec.cwd, '/tmp');
  assert.ok(none.spec.binds.some((b) => b.host.startsWith(path.join(env.APPLEBOX_HOME!))));
});

test('services export their proxy URL and the run token; pass_env hands variables by name', () => {
  const env = cleanEnv({ APP_TOKEN: 'app-real', MYAPP_A: '1', MYAPP_SECRET_KEY: 'x' });
  const dir = tmp();
  write(path.join(dir, 'applebox.yaml'), 'pass_env: ["MYAPP_*"]\nservices:\n  app: { url: "http://127.0.0.1:3000", secret: env:APP_TOKEN, export: { url: APP_URL, token: APP_TOKEN } }\n');
  const plan = makePlan(loadConfig(dir, undefined, env), { kind: 'agent', args: [] }, GW, 9, false);
  assert.equal(plan.spec.env.APP_URL, `http://${GW}:9/svc/app`);
  assert.deepEqual(plan.parentEnv, { APPLEBOX_TOKEN: TOKEN_VALUE, APP_TOKEN: TOKEN_VALUE, MYAPP_A: '1', MYAPP_SECRET_KEY: 'x' });
  assert.ok(!plan.args.join(' ').includes('app-real'));
  assert.ok(!plan.args.includes('MYAPP_A=1') && plan.args.includes('MYAPP_A'));
  assert.ok(plan.hints.some((h) => /MYAPP_SECRET_KEY/.test(h)));
  assert.ok(!plan.hints.some((h) => /MYAPP_A\b/.test(h)));
});

test('a git worktree also gets its main .git, at the same path', () => {
  const root = tmp();
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  git('init', '-q', 'repo');
  git('-C', 'repo', 'commit', '-q', '--allow-empty', '-m', 'init');
  git('-C', 'repo', 'worktree', 'add', '-q', path.join(root, 'wt'), '-b', 'feature');
  const plan = makePlan(loadConfig(path.join(root, 'wt'), undefined, cleanEnv()), { kind: 'agent', args: [] }, GW, 1, false);
  assert.ok(plan.spec.binds.some((b) => b.host === path.join(root, 'repo', '.git') && b.at === b.host && b.mode === 'rw'));
  const hooks = path.join(root, 'repo', '.git', 'hooks');
  const i = plan.spec.binds.findIndex((b) => b.host === hooks && b.at === hooks && b.mode === 'ro');
  assert.ok(i > plan.spec.binds.findIndex((b) => b.host === path.join(root, 'repo', '.git')), 'hooks ro, after (over) .git');
  assert.ok(plan.mkdirs.includes(hooks));
});

test('a plain repository gets its .git/hooks read-only, also when the workdir moves; none for a read-only workdir', () => {
  const dir = tmp();
  execFileSync('git', ['init', '-q', dir]);
  const binds = (yaml: string) => {
    write(path.join(dir, 'applebox.yaml'), yaml);
    return makePlan(loadConfig(dir, undefined, cleanEnv()), { kind: 'agent', args: [] }, GW, 1, false).spec.binds;
  };
  assert.ok(binds('').some((b) => b.host === path.join(dir, '.git', 'hooks') && b.at === b.host && b.mode === 'ro'));
  assert.ok(binds('workdir: { at: /work }\n').some((b) => b.host === path.join(dir, '.git', 'hooks') && b.at === '/work/.git/hooks' && b.mode === 'ro'));
  assert.ok(!binds('workdir: { mode: ro }\n').some((b) => b.at.endsWith('/hooks')));
});

test('the notice says what is writable, and goes into pi\'s agent dir after the layers\' own', () => {
  const dir = tmp();
  write(path.join(dir, 'applebox.yaml'), 'workdir: { mode: ro }\noutputs: ./out\n');
  const cfg = loadConfig(dir, undefined, cleanEnv());
  assert.match(notice(cfg), new RegExp(`${dir} is the user's own folder \\(read-only\\)`));
  assert.match(notice(cfg), /Save files the user should get .* in .*\/out/);
  assert.match(notice(cfg), /applebox allow <host>/);
  assert.doesNotMatch(notice(cfg), /gate/);

  const agent = path.join(tmp(), 'agent');
  const plan = pi.plan(cfg, 'http://gw:1', dir, agent);
  plan.write(agent, { token: 't', cwd: dir, notice: notice(cfg) });
  assert.equal(fs.readFileSync(path.join(agent, 'APPEND_SYSTEM.md'), 'utf8'), `${notice(cfg)}\n`);
  const layer = tmp();
  write(path.join(layer, 'APPEND_SYSTEM.md'), 'Be terse.\n');
  const withLayer = { ...cfg, pi: [{ kind: 'dir' as const, dir: layer }] };
  pi.plan(withLayer, 'http://gw:1', dir, agent).write(agent, { token: 't', cwd: dir, notice: notice(cfg) });
  assert.equal(fs.readFileSync(path.join(agent, 'APPEND_SYSTEM.md'), 'utf8'), `Be terse.\n\n${notice(cfg)}\n`);
  plan.write(agent, { token: 't', cwd: dir, notice: null });
  assert.ok(!fs.existsSync(path.join(agent, 'APPEND_SYSTEM.md')));
});

test('commands: the agent (no flags of applebox), bash, or a box that only stays up', () => {
  const cfg = loadConfig(tmp(), undefined, cleanEnv());
  assert.deepEqual(containerCommand(cfg, { kind: 'agent', args: ['-c'] }), ['pi', '-c']);
  assert.deepEqual(containerCommand({ ...cfg, agent: 'claude' }, { kind: 'agent', args: ['-p', 'hi'] }), ['claude', '-p', 'hi']);
  assert.deepEqual(containerCommand(cfg, { kind: 'shell', args: [] }), ['bash']);
  assert.deepEqual(containerCommand(cfg, { kind: 'shell', args: ['ls', '-la'] }), ['ls', '-la']);
  assert.deepEqual(containerCommand(cfg, { kind: 'up' }), ['sleep', 'infinity']);
  const plan = makePlan(loadConfig(tmp(), undefined, cleanEnv()), { kind: 'up' }, GW, 1, false);
  assert.deepEqual(plan.args.slice(-2), ['sleep', 'infinity']);
  assert.ok(!plan.args.includes('-t'));
});

test('attach: container exec into the box that is up, in its working directory', () => {
  const cfg = loadConfig(tmp(), undefined, cleanEnv());
  const up = { container: 'applebox-x-1', cwd: '/Users/alice/shop', pid: process.pid };
  assert.deepEqual(attachArgs(cfg, up, { kind: 'agent', args: ['-p', 'hi'] }, false), ['exec', '-i', '-w', '/Users/alice/shop', 'applebox-x-1', 'pi', '-p', 'hi']);
  assert.deepEqual(attachArgs(cfg, up, { kind: 'shell', args: [] }, true), ['exec', '-i', '-t', '-w', '/Users/alice/shop', 'applebox-x-1', 'bash']);
});

test('up state: read back, stale when its process is gone', () => {
  const cfg = loadConfig(tmp(), undefined, cleanEnv());
  assert.equal(readUpState(cfg), null);
  write(upStatePath(cfg), JSON.stringify({ container: 'c', cwd: '/w', pid: process.pid }));
  assert.deepEqual(readUpState(cfg), { container: 'c', cwd: '/w', pid: process.pid });
  assert.equal(isAlive(process.pid), true);
  assert.equal(isAlive(2 ** 22 + 12345), false);
});

test('freePort gives a port; ensureImage builds only when the tag is missing', async () => {
  assert.ok((await freePort()) > 1024);
  const fake = fakeContainer();
  const cfg = loadConfig(tmp(), undefined, cleanEnv());
  const plan = makePlan(cfg, { kind: 'agent', args: [] }, GW, 1, false);
  const quiet = { write: process.stderr.write };
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    await withEnv({ PATH: `${fake.dir}:${process.env.PATH}` }, async () => {
      assert.equal(await ensureImage(cfg, plan.image), true);
      fake.set(`image-${plan.image.tag}`);
      assert.equal(await ensureImage(cfg, plan.image), false);
    });
  } finally {
    process.stderr.write = quiet.write;
  }
  assert.ok(fake.calls().some((c) => c.startsWith(`build -t ${plan.image.tag} -f ${path.join(cfg.stateDir, 'Dockerfile')}`)));
  assert.equal(fs.readFileSync(path.join(cfg.stateDir, 'Dockerfile'), 'utf8'), plan.image.dockerfile);
});

test('egress: open: the NAT network, no proxy variables, keys still through the proxy routes', () => {
  const dir = tmp();
  write(path.join(dir, 'applebox.yaml'), 'egress: open\nllm: { local: { upstream: "http://127.0.0.1:1234/v1" } }\n');
  const cfg = loadConfig(dir, undefined, cleanEnv());
  const plan = makePlan(cfg, { kind: 'agent', args: [] }, '192.168.65.1', 4000, false);
  assert.equal(plan.spec.network, 'applebox-open');
  for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY']) assert.equal(plan.spec.env[k], undefined, k);
  assert.equal(plan.spec.env.APPLEBOX_PROXY_ADDR, '192.168.65.1:4000');
  assert.equal(plan.agent.upstreams[0]!.id, 'local');
  assert.match(notice(cfg), /network is open/);
  assert.doesNotMatch(notice(cfg), /applebox allow/);
  assert.ok(plan.hints.some((h) => /egress: open/.test(h)));
});
