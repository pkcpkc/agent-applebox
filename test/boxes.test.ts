import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test, vi } from 'vitest';
import { boxConfig, boxRecordPath, createBox, destroyBox, listBoxes, pendingCommits, pushBox, readBox, restoreBoxGit, uncommitted } from '../src/boxes.ts';
import { loadConfig } from '../src/config.ts';
import { gatePaths, setupGate } from '../src/gate.ts';
import { makePlan, notice } from '../src/session.ts';
import { cleanEnv, fakeContainer, tmp, withEnv, write } from './helpers.ts';

const UDID = '0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0';
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv });

/** A stand-in for xcrun: `simctl clone` prints a UDID, everything is logged. */
function fakeXcrun(dir: string, log: string): void {
  write(path.join(dir, 'xcrun'), `#!/bin/bash\necho "$*" >> "${log}"\n[ "$2" = clone ] && echo ${UDID}\n[ "$2" = clone ] && [ "$3" = missing ] && exit 1\nexit 0\n`);
  fs.chmodSync(path.join(dir, 'xcrun'), 0o755);
}

let env: NodeJS.ProcessEnv;
let fake: ReturnType<typeof fakeContainer>;
let xlog: string;
let repo: string;
let restore: () => void;

beforeEach(() => {
  env = cleanEnv();
  fake = fakeContainer();
  xlog = path.join(fake.dir, 'xcrun.log');
  fakeXcrun(fake.dir, xlog);
  repo = tmp();
  git(repo, 'init', '-q', '-b', 'main');
  write(path.join(repo, 'README.md'), 'hi\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  restore = () => spy.mockRestore();
});

afterEach(() => restore());

const onPath = <T>(fn: () => Promise<T> | T) => withEnv({ PATH: `${fake.dir}:${process.env.PATH}`, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }, fn);

test('create: a worktree on agent/<id>, its own network, a record; destroy removes all but the branch', async () => {
  const box = await onPath(() => createBox({ repo, env }));
  assert.match(box.id, /^[a-f0-9]{6}$/);
  assert.equal(box.branch, `agent/${box.id}`);
  assert.equal(box.worktree, path.join(fs.realpathSync(env.APPLEBOX_WORKTREES!), box.id));
  assert.equal(git(box.worktree, 'branch', '--show-current').trim(), box.branch);
  assert.deepEqual([box.network, box.subnet, box.gateway], [`applebox-${box.id}`, '10.213.1.0/24', '10.213.1.1']);
  assert.deepEqual([box.gate_dir, box.simulator, box.derived_data], [null, null, null]);
  assert.deepEqual(readBox(box.id, env), box);
  assert.deepEqual(listBoxes(env).map((b) => b.id), [box.id]);

  // The box's config: the worktree's own, with the worktree as workdir
  const cfg = boxConfig(box, env);
  assert.deepEqual(cfg.workdir, { host: box.worktree, at: box.worktree, mode: 'rw' });
  const plan = makePlan(cfg, { kind: 'agent', args: [] }, box.gateway, 47100, false, { box });
  assert.equal(plan.spec.network, box.network);
  assert.ok(plan.name.startsWith(`applebox-${box.id}-`));

  // Work: one commit, then an uncommitted file
  write(path.join(box.worktree, 'a.txt'), 'a\n');
  git(box.worktree, 'add', 'a.txt');
  git(box.worktree, 'commit', '-q', '-m', 'agent work');
  assert.equal(pendingCommits(box).length, 1);
  write(path.join(box.worktree, 'b.txt'), 'b\n');
  assert.deepEqual(uncommitted(box), ['?? b.txt']);
  await onPath(() => assert.rejects(destroyBox(box.id, { env }), /uncommitted changes[\s\S]*b\.txt[\s\S]*--discard/));

  fake.set('containers', `applebox-${box.id}-run1\nother\n`);
  await onPath(() => destroyBox(box.id, { env, discard: true }));
  assert.ok(!fs.existsSync(box.worktree));
  assert.ok(!fs.existsSync(boxRecordPath(box.id, env)));
  assert.match(git(repo, 'branch', '--list', box.branch), new RegExp(box.branch), 'the branch stays');
  const calls = fake.calls();
  assert.ok(calls.includes(`delete --force applebox-${box.id}-run1`));
  assert.ok(!calls.includes('delete --force other'));
  assert.ok(calls.includes(`network delete ${box.network}`));
});

test('with a gate: key in authorized_keys, a cloned simulator, DerivedData; the plan mounts the gate and its shims', async () => {
  write(path.join(repo, 'applebox.yaml'), 'gate: { simulator: { clone: "iPhone 17" } }\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'config');
  const gate = loadConfig(repo, undefined, env).gate!;
  await onPath(() => assert.rejects(createBox({ repo, env }), /gate is not set up/));
  assert.deepEqual(listBoxes(env), [], 'a failed create is undone');
  assert.deepEqual(git(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)!.length, 1);

  setupGate(gate, env.APPLEBOX_HOME!, env);
  const box = await onPath(() => createBox({ repo, env }));
  assert.equal(box.simulator, UDID);
  assert.ok(fs.readFileSync(xlog, 'utf8').includes(`simctl clone iPhone 17 applebox-${box.id}`));
  assert.ok(box.derived_data!.endsWith(path.join('DerivedData', `applebox-${box.id}`)) && fs.existsSync(box.derived_data!));
  const keys = fs.readFileSync(gatePaths(env.APPLEBOX_HOME!, env).authorizedKeys, 'utf8');
  assert.match(keys, new RegExp(`^restrict,command="/usr/local/libexec/agent-gate --box ${box.id}" ssh-ed25519 \\S+ applebox-${box.id}$`, 'm'));

  const cfg = boxConfig(box, env);
  const plan = makePlan(cfg, { kind: 'agent', args: [] }, box.gateway, 47100, false, { box });
  assert.ok(plan.spec.binds.some((b) => b.host === box.gate_dir && b.at === '/applebox/gate' && b.mode === 'ro'));
  assert.equal(plan.spec.env.APPLEBOX_GATE, `${box.gateway}:2222`);
  assert.match(plan.spec.env.PATH!, /^\/applebox\/gate\/bin:/);
  assert.deepEqual(plan.gate, { port: 2222, sshdHost: '127.0.0.1', sshdPort: 2222 });
  assert.match(notice(cfg, true), /agent-gate --list/);
  // The same config without a box: no gate, and print says why
  const plain = makePlan(loadConfig(repo, undefined, env), { kind: 'agent', args: [] }, '10.213.9.1', 47100, false);
  assert.equal(plain.gate, null);
  assert.ok(plain.hints.some((h) => /applebox create/.test(h)));

  await onPath(() => destroyBox(box.id, { env }));
  assert.ok(!fs.readFileSync(gatePaths(env.APPLEBOX_HOME!, env).authorizedKeys, 'utf8').includes(box.id));
  assert.ok(fs.readFileSync(xlog, 'utf8').includes(`simctl delete ${UDID}`));
  assert.ok(!fs.existsSync(box.derived_data!));
});

test('a simulator that cannot be cloned undoes the box', async () => {
  write(path.join(repo, 'applebox.yaml'), 'gate: { simulator: { clone: missing } }\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'config');
  setupGate(loadConfig(repo, undefined, env).gate!, env.APPLEBOX_HOME!, env);
  await onPath(() => assert.rejects(createBox({ repo, env }), /simctl clone missing failed/));
  assert.deepEqual(listBoxes(env), []);
  assert.equal(fs.readFileSync(gatePaths(env.APPLEBOX_HOME!, env).authorizedKeys, 'utf8'), '');
});

test('push: puts back git config the box planted, then pushes the branch from the Mac without its hooks', async () => {
  const remote = tmp();
  git(remote, 'init', '-q', '--bare');
  git(repo, 'remote', 'add', 'origin', remote);
  const box = await onPath(() => createBox({ repo, env }));
  write(path.join(box.worktree, 'a.txt'), 'a\n');
  git(box.worktree, 'add', 'a.txt');
  git(box.worktree, 'commit', '-q', '-m', 'agent work');
  // What a box could do: a hook path and a pre-push hook
  git(box.worktree, 'config', 'core.hooksPath', path.join(box.worktree, 'evil'));
  const marker = path.join(tmp(), 'ran');
  write(path.join(repo, '.git', 'hooks', 'pre-push'), `#!/bin/sh\ntouch ${marker}\n`);
  fs.chmodSync(path.join(repo, '.git', 'hooks', 'pre-push'), 0o755);
  const reverted = await onPath(() => pushBox(box));
  assert.deepEqual(reverted, ['core.hookspath']);
  assert.ok(!fs.existsSync(marker), 'no hook ran on the Mac');
  assert.match(git(remote, 'branch', '--list', box.branch), new RegExp(box.branch));
  assert.throws(() => pushBox(box, 'bad;remote'), /Bad remote/);
  await onPath(() => destroyBox(box.id, { env }));
});

test('create refuses a folder that is not a repository', async () => {
  await onPath(() => assert.rejects(createBox({ repo: tmp(), env }), /Not a git repository/));
});

test('host-side git never runs what a box planted: filter drivers, while listing, pushing or destroying', async () => {
  const box = await onPath(() => createBox({ repo, env }));
  const marker = path.join(tmp(), 'ran');
  // What a box could do: a clean filter for every file, and a tracked file that changed
  git(box.worktree, 'config', 'filter.evil.clean', `touch ${marker}; cat`);
  write(path.join(box.worktree, '.gitattributes'), '* filter=evil\n');
  // Same size, newer mtime: git status has to hash it, which is when it runs the clean filter
  write(path.join(box.worktree, 'README.md'), 'ho\n');
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(box.worktree, 'README.md'), later, later);
  assert.ok(uncommitted(box)!.length > 0);
  assert.ok(!fs.existsSync(marker), 'git status ran the filter');
  git(box.worktree, 'config', 'push.recurseSubmodules', 'on-demand');
  assert.deepEqual(restoreBoxGit(box), ['push.recursesubmodules']);
  await onPath(() => destroyBox(box.id, { env, discard: true }));
  assert.ok(!fs.existsSync(marker));
});
