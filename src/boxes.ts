import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appleboxHome, ConfigError, loadConfig, type Config } from './config.ts';
import { appleContainer, type BoxBackend } from './backend.ts';
import { NETWORK_PREFIX } from './container.ts';
import { addAuthorizedKey, authorizedLine, gatePaths, removeAuthorizedKey, writeBoxGate } from './gate.ts';
import { restoreGit, snapshotGit, type GuardSnapshot } from './gitguard.ts';

/**
 * A box made with `applebox create`: a worktree of a repository on its own branch, its own network, and (with a gate)
 * its own SSH key, simulator and DerivedData. agent-gate reads this record to bind each request to the box.
 */
export interface BoxRecord {
  id: string;
  /** The main repository (where the branch lives). */
  repo: string;
  worktree: string;
  branch: string;
  /** The commit the branch started at. */
  base: string;
  network: string;
  subnet: string;
  gateway: string;
  /** The box's simulator UDID, cloned from the golden device. */
  simulator: string | null;
  derived_data: string | null;
  /** The folder with the box's gate key, known_hosts and shims (mounted read-only into the box). */
  gate_dir: string | null;
  /** An explicit config (-c) the box was made with. */
  config: string | null;
  created_at: string;
  /** The execution-capable git config keys at creation, put back after every run and before host-side git. */
  git_guard: GuardSnapshot;
}

export class BoxError extends Error {}

export const boxesDir = (env: NodeJS.ProcessEnv = process.env): string => path.join(appleboxHome(env), 'boxes');
export const boxRecordPath = (id: string, env: NodeJS.ProcessEnv = process.env): string => path.join(boxesDir(env), `${id}.json`);
export const boxStateDir = (id: string, env: NodeJS.ProcessEnv = process.env): string => path.join(boxesDir(env), id);

/**
 * Where worktrees go: $APPLEBOX_WORKTREES, else ~/.applebox-worktrees. Not inside ~/.applebox: agent-gate's srt profile
 * denies reads there (keys, box records), and builds must read the worktree.
 */
export const worktreesRoot = (env: NodeJS.ProcessEnv = process.env): string => env.APPLEBOX_WORKTREES ?? path.join(env.HOME || os.homedir(), '.applebox-worktrees');

/** DerivedData per box, where Xcode keeps it anyway (agent-gate's srt profile lets builds write there). */
export const derivedDataDir = (id: string, env: NodeJS.ProcessEnv = process.env): string =>
  path.join(env.HOME || os.homedir(), 'Library', 'Developer', 'Xcode', 'DerivedData', `applebox-${id}`);

export const isBoxId = (s: string | undefined): s is string => !!s && /^[a-f0-9]{6}$/.test(s);

export function readBox(id: string, env: NodeJS.ProcessEnv = process.env): BoxRecord | null {
  try {
    return JSON.parse(fs.readFileSync(boxRecordPath(id, env), 'utf8')) as BoxRecord;
  } catch {
    return null;
  }
}

export function mustReadBox(id: string, env: NodeJS.ProcessEnv = process.env): BoxRecord {
  const box = readBox(id, env);
  if (!box) throw new BoxError(`No box ${id} (applebox boxes lists them)`);
  return box;
}

export function writeBox(box: BoxRecord, env: NodeJS.ProcessEnv = process.env): void {
  fs.mkdirSync(boxesDir(env), { recursive: true, mode: 0o700 });
  fs.writeFileSync(boxRecordPath(box.id, env), JSON.stringify(box, null, 2) + '\n', { mode: 0o600 });
}

export function listBoxes(env: NodeJS.ProcessEnv = process.env): BoxRecord[] {
  const dir = boxesDir(env);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => readBox(f.slice(0, -5), env))
    .filter((b): b is BoxRecord => b !== null)
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/** git on the Mac in a repository a box can write: never its hooks or fsmonitor. */
export function hostGit(dir: string, args: string[], opts: { inherit?: boolean } = {}): string {
  const argv = ['-C', dir, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args];
  try {
    return execFileSync('git', argv, { encoding: 'utf8', stdio: opts.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'] }) ?? '';
  } catch (err) {
    const msg = ((err as { stderr?: string }).stderr || (err as Error).message).trim();
    throw new BoxError(`git ${args[0]}: ${msg}`);
  }
}

/** A box's config: the worktree's own applebox.yaml (or the one it was made with), with the worktree as its workdir. */
export function boxConfig(box: BoxRecord, env: NodeJS.ProcessEnv = process.env): Config {
  const cfg = loadConfig(box.worktree, box.config ?? undefined, env);
  return { ...cfg, workdir: { host: box.worktree, at: box.worktree, mode: 'rw' } };
}

const say = (msg: string) => process.stderr.write(`applebox: ${msg}\n`);

export interface CreateOptions {
  repo: string;
  /** The ref the branch starts from (default HEAD). */
  base?: string;
  config?: string;
  env?: NodeJS.ProcessEnv;
  backend?: BoxBackend;
}

/**
 * `applebox create`: a worktree on branch agent/<id>, the box's network, and with a gate: its key in authorized_keys,
 * a simulator cloned from the golden one, its DerivedData. Undone again if a step fails.
 */
export async function createBox(opts: CreateOptions): Promise<BoxRecord> {
  const env = opts.env ?? process.env;
  const backend = opts.backend ?? appleContainer;
  const repoDir = path.resolve(opts.repo);
  let top: string;
  try {
    top = execFileSync('git', ['-C', repoDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    throw new BoxError(`Not a git repository: ${repoDir}`);
  }
  const id = crypto.randomBytes(3).toString('hex');
  const branch = `agent/${id}`;
  const worktree = path.join(worktreesRoot(env), id);
  const base = hostGit(top, ['rev-parse', '--verify', `${opts.base ?? 'HEAD'}^{commit}`]).trim();
  const config = opts.config ? path.resolve(opts.config) : null;

  fs.mkdirSync(worktreesRoot(env), { recursive: true });
  hostGit(top, ['worktree', 'add', '-q', '-b', branch, worktree, base]);
  const partial: BoxRecord = {
    id,
    repo: top,
    worktree: fs.realpathSync(worktree),
    branch,
    base,
    network: `${NETWORK_PREFIX}${id}`,
    subnet: '',
    gateway: '',
    simulator: null,
    derived_data: null,
    gate_dir: null,
    config,
    created_at: new Date().toISOString(),
    git_guard: { files: [] },
  };
  try {
    const cfg = boxConfig(partial, env);
    partial.git_guard = snapshotGit(partial.worktree);
    const net = await backend.create(id, { open: false });
    Object.assign(partial, { network: net.name, subnet: net.subnet, gateway: net.gateway });
    if (cfg.gate) {
      const home = appleboxHome(env);
      partial.gate_dir = path.join(boxStateDir(id, env), 'gate');
      const { publicKey } = writeBoxGate(partial.gate_dir, id, cfg.gate, home, env);
      addAuthorizedKey(gatePaths(home, env).authorizedKeys, authorizedLine(cfg.gate.command, id, publicKey), id);
      partial.derived_data = derivedDataDir(id, env);
      fs.mkdirSync(partial.derived_data, { recursive: true });
      if (cfg.gate.simulator) partial.simulator = cloneSimulator(cfg.gate.simulator.clone, `applebox-${id}`);
    }
    writeBox(partial, env);
    return partial;
  } catch (err) {
    say(`could not make the box, undoing: ${(err as Error).message}`);
    writeBox(partial, env);
    await destroyBox(id, { discard: true, env, backend, quiet: true }).catch(() => undefined);
    throw err;
  }
}

function cloneSimulator(golden: string, name: string): string {
  const r = spawnSync('xcrun', ['simctl', 'clone', golden, name], { encoding: 'utf8' });
  const udid = r.stdout?.trim();
  if (r.status !== 0 || !/^[0-9A-F-]{36}$/i.test(udid ?? '')) {
    throw new BoxError(`xcrun simctl clone ${golden} failed (is it there and shut down? xcrun simctl list devices): ${(r.stderr || r.error?.message || '').trim()}`);
  }
  return udid!;
}

/**
 * Puts back the execution-capable git config the box set since `create`. Every host-side git call on a box goes after
 * this: `git status` alone runs filter drivers the box may have defined (`filter.x.clean` + .gitattributes).
 */
export function restoreBoxGit(box: BoxRecord): string[] {
  return restoreGit(box.git_guard);
}

/** Uncommitted changes in a box's worktree (`git status --porcelain`), or null when it is gone. Not while it runs. */
export function uncommitted(box: BoxRecord): string[] | null {
  if (!fs.existsSync(box.worktree)) return null;
  restoreBoxGit(box);
  // Submodules have config of their own that the guard does not cover: git on the Mac stays out of them
  return hostGit(box.worktree, ['status', '--porcelain', '--ignore-submodules=all']).split('\n').filter(Boolean);
}

export interface DestroyOptions {
  discard?: boolean;
  env?: NodeJS.ProcessEnv;
  backend?: BoxBackend;
  quiet?: boolean;
}

/**
 * `applebox destroy`: refuses while the worktree has uncommitted work (unless `discard`), then removes the containers,
 * the network, the gate key, the simulator, DerivedData and the worktree. The branch stays: it is the box's work.
 */
export async function destroyBox(id: string, opts: DestroyOptions = {}): Promise<BoxRecord> {
  const env = opts.env ?? process.env;
  const backend = opts.backend ?? appleContainer;
  const box = mustReadBox(id, env);
  const dirty = uncommitted(box);
  if (dirty?.length && !opts.discard) {
    throw new BoxError(`Box ${id} has uncommitted changes in ${box.worktree}:\n${dirty.slice(0, 10).map((l) => `  ${l}`).join('\n')}\nCommit them, or destroy with --discard.`);
  }
  await backend.destroy(`applebox-${id}-`, box.network);
  removeAuthorizedKey(gatePaths(appleboxHome(env), env).authorizedKeys, id);
  if (box.simulator) spawnSync('xcrun', ['simctl', 'delete', box.simulator], { stdio: 'ignore' });
  if (box.derived_data) fs.rmSync(box.derived_data, { recursive: true, force: true });
  if (fs.existsSync(box.worktree)) {
    try {
      hostGit(box.repo, ['worktree', 'remove', '--force', box.worktree]);
    } catch {
      fs.rmSync(box.worktree, { recursive: true, force: true });
    }
  }
  try {
    hostGit(box.repo, ['worktree', 'prune']);
  } catch {
    // the repository may be gone
  }
  fs.rmSync(boxStateDir(id, env), { recursive: true, force: true });
  fs.rmSync(boxRecordPath(id, env), { force: true });
  if (!opts.quiet) say(`destroyed box ${id}; its branch ${box.branch} stays in ${box.repo}`);
  return box;
}

/** The commits a push would send: `git log` from the base to the box's branch. */
export function pendingCommits(box: BoxRecord): string[] {
  restoreBoxGit(box);
  return hostGit(box.repo, ['log', '--oneline', '--no-decorate', '--no-show-signature', `${box.base}..${box.branch}`]).split('\n').filter(Boolean);
}

/** `applebox push`: puts back git config the box changed, then pushes its branch from the Mac. */
export function pushBox(box: BoxRecord, remote = 'origin'): string[] {
  const reverted = restoreBoxGit(box);
  if (!/^[A-Za-z0-9_.-]+$/.test(remote)) throw new ConfigError(`Bad remote name: ${remote}`);
  hostGit(box.repo, ['push', '--no-recurse-submodules', remote, `${box.branch}:${box.branch}`], { inherit: true });
  return reverted;
}
