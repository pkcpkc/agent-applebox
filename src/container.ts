import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import type { Bind, Config } from './config.ts';

const run = promisify(execFile);

/** Every box network's name starts with this; each box (and each one-off run) gets its own. */
export const NETWORK_PREFIX = 'applebox-';
/** For `egress: open`: one shared NAT network (internet and DNS, no proxy in between). */
export const OPEN_NETWORK = 'applebox-open';
/** The label on the networks applebox makes, with the box or run id as its value. */
export const NETWORK_LABEL = 'applebox.box';
export const IN = { agent: '/applebox/agent', sessions: '/applebox/sessions', gate: '/applebox/gate' } as const;

/**
 * The address block box networks come from, one /24 each: `10.213.<n>.0/24`, its gateway `.1`. One fixed block lets
 * the pf anchor name every box at once. $APPLEBOX_SUBNET_POOL (two octets, e.g. `10.99`) moves it.
 */
export const subnetPool = (env: NodeJS.ProcessEnv = process.env): string => {
  const p = env.APPLEBOX_SUBNET_POOL ?? '10.213';
  if (!/^\d{1,3}\.\d{1,3}$/.test(p)) throw new ContainerError(`APPLEBOX_SUBNET_POOL=${p}: give two octets, e.g. 10.213`);
  return p;
};

export class ContainerError extends Error {}

async function cli(args: string[], timeout = 30_000): Promise<string> {
  try {
    return (await run('container', args, { timeout, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })).stdout;
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string };
    if (e.code === 'ENOENT') throw new ContainerError("Apple's container CLI is not installed: https://github.com/apple/container");
    const msg = (e.stderr || e.message || String(err)).trim();
    if (/apiserver|XPC connection|not running/i.test(msg)) throw new ContainerError("Apple's container service is not running: container system start");
    throw new ContainerError(msg);
  }
}

export async function version(): Promise<string> {
  return (await cli(['--version'])).trim();
}

export interface Network {
  gateway: string;
  subnet: string;
  hostOnly: boolean;
  nat: boolean;
}

/** `container network inspect/list` JSON: `configuration` since container 0.12, `config` before. */
interface RawNetwork {
  id?: string;
  config?: { mode?: string; name?: string; labels?: Record<string, string> };
  configuration?: { mode?: string; name?: string; labels?: Record<string, string> };
  status?: { ipv4Gateway?: string; ipv4Subnet?: string };
}

export interface NetworkInfo extends Network {
  name: string;
  labels: Record<string, string>;
}

function toNetwork(raw: RawNetwork): NetworkInfo | null {
  if (!raw?.status?.ipv4Gateway) return null;
  const conf = raw.configuration ?? raw.config ?? {};
  return {
    name: conf.name ?? raw.id ?? '',
    gateway: raw.status.ipv4Gateway,
    subnet: raw.status.ipv4Subnet ?? '',
    hostOnly: conf.mode === 'hostOnly',
    nat: conf.mode === 'nat',
    labels: conf.labels ?? {},
  };
}

export async function inspectNetwork(name: string): Promise<NetworkInfo | null> {
  let out: string;
  try {
    out = await cli(['network', 'inspect', name]);
  } catch (err) {
    if (/not running|not installed/.test((err as Error).message)) throw err;
    return null;
  }
  const [net] = JSON.parse(out || '[]') as RawNetwork[];
  return net ? toNetwork(net) : null;
}

export async function listNetworks(): Promise<NetworkInfo[]> {
  const out = await cli(['network', 'list', '--format', 'json']);
  return (JSON.parse(out || '[]') as RawNetwork[]).map(toNetwork).filter((n): n is NetworkInfo => n !== null);
}

/** The first `<pool>.<n>.0/24` no network uses yet. */
export function freeSubnet(used: string[], pool = subnetPool()): string {
  const taken = new Set(used);
  for (let n = 1; n < 255; n++) {
    const s = `${pool}.${n}.0/24`;
    if (!taken.has(s)) return s;
  }
  throw new ContainerError(`No free /24 left in ${pool}.0.0/16: delete old box networks (applebox doctor lists them)`);
}

/** Refuses a network that would let the box bypass the proxy (or, for `egress: open`, one without internet). */
function checkMode(net: NetworkInfo, open: boolean): NetworkInfo {
  const { name } = net;
  if (!open && !net.hostOnly) throw new ContainerError(`The network "${name}" is not host-only, so the container would bypass the proxy. Delete it (container network delete ${name}); applebox makes it again with --internal.`);
  if (open && !net.nat) throw new ContainerError(`The network "${name}" is not a NAT network, so the box would have no internet. Delete it (container network delete ${name}); applebox makes it again.`);
  return net;
}

/**
 * A box's own host-only network, `applebox-<id>`, made when missing: its own /24 from the pool (`subnet` keeps the one
 * it had), so no two boxes share a subnet. Labelled with the id, so stale ones can be found.
 */
export async function ensureBoxNetwork(id: string, subnet?: string): Promise<NetworkInfo> {
  const name = `${NETWORK_PREFIX}${id}`;
  const have = await inspectNetwork(name);
  if (have) return checkMode(have, false);
  for (let attempt = 0; ; attempt++) {
    const s = subnet ?? freeSubnet((await listNetworks()).map((n) => n.subnet));
    try {
      await cli(['network', 'create', '--internal', '--subnet', s, '--label', `${NETWORK_LABEL}=${id}`, name]);
      break;
    } catch (err) {
      // Another box took the subnet in between: try the next one
      if (subnet || attempt >= 4 || /not running|not installed/.test((err as Error).message)) throw err;
    }
  }
  const net = await inspectNetwork(name);
  if (!net) throw new ContainerError(`Could not make the container network "${name}"`);
  return checkMode(net, false);
}

/** The shared NAT network for `egress: open`. */
export async function ensureOpenNetwork(): Promise<NetworkInfo> {
  let net = await inspectNetwork(OPEN_NETWORK);
  if (!net) {
    await cli(['network', 'create', OPEN_NETWORK]);
    net = await inspectNetwork(OPEN_NETWORK);
  }
  if (!net) throw new ContainerError(`Could not make the container network "${OPEN_NETWORK}"`);
  return checkMode(net, true);
}

export async function deleteNetwork(name: string): Promise<void> {
  await cli(['network', 'delete', name]).catch(() => undefined);
}

/** Every container id (running or not). */
export async function listContainers(): Promise<string[]> {
  return (await cli(['list', '--all', '--quiet'])).split('\n').map((l) => l.trim()).filter(Boolean);
}

export async function removeContainer(name: string): Promise<void> {
  await cli(['delete', '--force', name], 30_000).catch(() => undefined);
}

export async function imageExists(tag: string): Promise<boolean> {
  try {
    await cli(['image', 'inspect', tag]);
    return true;
  } catch (err) {
    if (/not running|not installed/.test((err as Error).message)) throw err;
    return false;
  }
}

export function build(tag: string, dockerfile: string, context: string, noCache = false): Promise<void> {
  const args = ['build', '-t', tag, '-f', dockerfile, ...(noCache ? ['--no-cache'] : []), context];
  return new Promise((resolve, reject) => {
    // Build output goes to stderr: stdout belongs to pi (its RPC stream)
    const child = spawn('container', args, { stdio: ['ignore', 2, 2] });
    child.on('error', (err) => reject(new ContainerError(`container build: ${err.message}`)));
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new ContainerError(`container build failed (exit ${code})`))));
  });
}

/** The container's address on its network, once it has one. */
export async function containerAddress(name: string, timeoutMs = 30_000): Promise<string> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      // container 0.12+ puts the networks under status; 0.11 at the top
      const [c] = JSON.parse(await cli(['inspect', name])) as { networks?: { ipv4Address?: string }[]; status?: { networks?: { ipv4Address?: string }[] } }[];
      const addr = (c?.status?.networks ?? c?.networks)?.[0]?.ipv4Address?.split('/')[0];
      if (addr) return addr;
    } catch {
      // not there yet
    }
    if (Date.now() > end) throw new ContainerError(`The container ${name} got no address`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

export async function stop(name: string): Promise<void> {
  await cli(['stop', name], 15_000).catch(() => undefined);
}

export interface RunSpec {
  name: string;
  image: string;
  network: string;
  tty: boolean;
  /** Every folder of the Mac the box sees: agent dir, sessions, workdir, outputs, mounts. */
  binds: Bind[];
  cwd: string;
  /** Shown in the container (the values are not secret); the token goes by name only. */
  env: Record<string, string>;
  /** Variable names whose values come from the `container` process's own environment, off its command line. */
  envFromParent: string[];
  command: string[];
}

/**
 * `container run` for a sandbox: root read-only, /tmp in memory, the binds and nothing else of the Mac. No -p:
 * published ports are forwarded by applebox itself.
 */
export function runArgs(cfg: Config, spec: RunSpec): string[] {
  const args = ['run', '--rm', '-i', ...(spec.tty ? ['-t'] : []), '--name', spec.name, '--network', spec.network];
  args.push('--read-only', '--tmpfs', '/tmp', '--memory', cfg.memory, '--cpus', String(cfg.cpus));
  for (const b of spec.binds) args.push('--mount', `type=bind,source=${b.host},target=${b.at}${b.mode === 'ro' ? ',readonly' : ''}`);
  args.push('-w', spec.cwd);
  for (const [k, v] of Object.entries(spec.env)) args.push('-e', `${k}=${v}`);
  for (const k of spec.envFromParent) args.push('-e', k);
  args.push(spec.image, ...spec.command);
  return args;
}

export function spawnRun(args: string[], env: NodeJS.ProcessEnv, stdio: 'inherit' | 'pipe' = 'inherit'): ChildProcess {
  return spawn('container', args, { stdio, env });
}
