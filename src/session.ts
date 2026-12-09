import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { adapterFor, tokenVariables, type AgentPlan } from './agents.ts';
import { isAllowed } from './allowlist.ts';
import { snapshot, written, writtenSummary } from './artifacts.ts';
import { appleContainer, deleteNetworkSoon, execArgs } from './backend.ts';
import { boxStateDir, type BoxRecord } from './boxes.ts';
import { readAllowlist, type Bind, type Config } from './config.ts';
import * as container from './container.ts';
import { DenialReporter, type LiveMode } from './denials.ts';
import { restoreGit, snapshotGit, type GuardSnapshot } from './gitguard.ts';
import { planImage, type ImagePlan } from './image.ts';
import { AppleboxProxy, forwardPort } from './proxy.ts';

export { sessionFolder } from './agents.ts';

/**
 * The proxy's port on a box network. Each box has its own network, so its gateway address is its own and one fixed
 * port serves every box (the pf anchor allows only it and the gate port). `egress: open` boxes share a network and
 * take a free port instead.
 */
export const PROXY_PORT = 47100;

/** What the agent is told about its box: where it is, what it can write, how the network works, the gate. */
export function notice(cfg: Config, gate = false): string {
  const lines = ["You run inside applebox: an isolated Linux container on the user's Mac."];
  if (cfg.workdir) lines.push(`The project folder ${cfg.workdir.at} is the user's own folder (${cfg.workdir.mode === 'rw' ? 'read-write: changes are live on their Mac' : 'read-only'}).`);
  if (cfg.outputs) lines.push(`Save files the user should get (reports, exports, generated assets) in ${cfg.outputs.at}: it is a folder on their Mac.`);
  if (cfg.egressOpen) {
    lines.push('Nothing else of the Mac is visible. The network is open: internet and DNS work as usual.');
  } else {
    lines.push('Nothing else of the Mac is visible. There is no direct internet access and no DNS: HTTP(S) goes through a proxy that only lets allowlisted hosts through.');
    lines.push('If a request fails with "403 Blocked by applebox", "CONNECT tunnel failed, response 403" or an applebox message, the host is not allowlisted:');
    lines.push('tell the user to run `applebox allow <host>` on the Mac (it applies at once), then retry. Do not try to get around the proxy.');
  }
  if (gate && cfg.gate) {
    lines.push(`Xcode, the iOS simulator and the Android tools run on the Mac, through a gate: ${cfg.gate.shims.join(', ')} here send the command there and stream back its output.`);
    lines.push('They build this same folder (the same path on the Mac), so your edits count at once. Run `agent-gate --list` to see what the gate allows; it rejects everything else.');
    lines.push('Results like .xcresult bundles and screenshots land in .applebox/out/ in the project folder.');
  }
  return lines.join(' ');
}

/** The agent, a shell, or `up`: a box that stays up for `applebox attach` (its own process only keeps it running). */
export type Command = { kind: 'agent'; args: string[] } | { kind: 'shell'; args: string[] } | { kind: 'up' };

/** Stands for the run token in Plan.parentEnv until the run makes one. */
export const TOKEN_VALUE = '<run token>';

export interface Plan {
  image: ImagePlan;
  agent: AgentPlan;
  gateway: string;
  port: number;
  runId: string;
  name: string;
  runDir: string;
  agentDir: string;
  /** Folders to make on the Mac before the run (mount points of the binds). */
  mkdirs: string[];
  spec: container.RunSpec;
  args: string[];
  /** Values the `container` process gets in its environment, passed on by name (-e NAME). */
  parentEnv: Record<string, string>;
  /** The gate relay, when this run has one: the box reaches it at gateway:port. */
  gate: { port: number; sshdHost: string; sshdPort: number } | null;
  warnings: string[];
  /** For `applebox print` only: things worth a second look. */
  hints: string[];
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

export function containerCommand(cfg: Config, cmd: Command): string[] {
  if (cmd.kind === 'up') return ['sleep', 'infinity'];
  if (cmd.kind === 'shell') return cmd.args.length ? cmd.args : ['bash'];
  return adapterFor(cfg).command(cmd.args);
}

/** What `applebox up` leaves for `applebox attach`: the running box of a config (or of a box). */
export interface UpState {
  container: string;
  cwd: string;
  pid: number;
}

/** A box's state file: it marks the box up (or busy with a run). */
export const boxUpPath = (id: string, env: NodeJS.ProcessEnv = process.env): string => path.join(boxStateDir(id, env), 'up.json');

export const upStatePath = (cfg: Config, box?: BoxRecord | null): string => (box ? boxUpPath(box.id, cfg.origin.env) : path.join(cfg.stateDir, 'up.json'));

export function readUpFile(file: string): UpState | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as UpState;
  } catch {
    return null;
  }
}

export const readUpState = (cfg: Config, box?: BoxRecord | null): UpState | null => readUpFile(upStatePath(cfg, box));

/** Whether the process that wrote the state still runs (a crashed `applebox up` leaves a stale file). */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** `container exec` into a box that is up: the agent (or a shell) in the box's working directory. */
export function attachArgs(cfg: Config, up: UpState, cmd: Command, tty: boolean): string[] {
  return execArgs(up.container, up.cwd, containerCommand(cfg, cmd), tty);
}

/** The repository's git dir shared by its worktrees, absolute; null outside a repository. */
function gitCommonDir(dir: string): string | null {
  try {
    return execFileSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
}

/** Where a host path shows in the box, when it is under the workdir (or the workdir is mirrored); null otherwise. */
function inBox(workdir: Bind, host: string): string | null {
  const rel = path.relative(workdir.host, host);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return path.join(workdir.at, rel);
}

const SECRETISH = /(API_?KEY|ACCESS_KEY|SECRET|PASSWORD|CREDENTIAL|AUTH_?TOKEN|_TOKEN$)/i;

/** The PATH in the box when the gate's shims are on it (first, so they win over anything in the image). */
const GATE_PATH = `${container.IN.gate}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;

export interface PlanOptions {
  runId?: string;
  /** A box made with `applebox create`: its network, its gate. */
  box?: BoxRecord | null;
}

export const newRunId = (): string => `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;

/** Everything a run needs, without starting anything (print shows it as is). */
export function makePlan(cfg: Config, cmd: Command, gateway: string, port: number, tty: boolean, opts: PlanOptions = {}): Plan {
  const runId = opts.runId ?? newRunId();
  const box = opts.box ?? null;
  const proxy = `http://${gateway}:${port}`;
  const image = planImage(cfg);
  const runDir = path.join(cfg.stateDir, 'runs', runId);
  const agentDir = path.join(runDir, 'agent');
  const name = (box ? `applebox-${box.id}-${runId}` : `applebox-${cfg.name}-${runId}`).replace(/[^a-zA-Z0-9_.-]/g, '-');
  const cwd = cfg.workdir?.at ?? '/tmp';
  const agent = adapterFor(cfg).plan(cfg, proxy, cwd, agentDir);
  const warnings = [...agent.warnings];
  const hints: string[] = [];

  const binds: Bind[] = [{ host: agentDir, at: container.IN.agent, mode: 'rw' }, ...agent.binds];
  const mkdirs: string[] = [...agent.mkdirs];
  const env: Record<string, string> = {
    APPLEBOX: '1',
    PIBOX: '1',
    APPLEBOX_AGENT: cfg.agent,
    APPLEBOX_PROXY_ADDR: `${gateway}:${port}`,
    ...agent.env,
    // With an allowlist, every HTTP(S) request goes through the proxy (Node's own fetch too: extensions, npx);
    // with `egress: open` only the LLM and service routes do, at their proxy URLs
    ...(cfg.egressOpen
      ? {}
      : {
          HTTPS_PROXY: proxy,
          HTTP_PROXY: proxy,
          https_proxy: proxy,
          http_proxy: proxy,
          NO_PROXY: `${gateway},127.0.0.1,localhost`,
          no_proxy: `${gateway},127.0.0.1,localhost`,
          NODE_USE_ENV_PROXY: '1',
        }),
    LANG: process.env.LANG ?? 'C.UTF-8',
    ...(process.env.TERM ? { TERM: process.env.TERM } : {}),
    ...(process.env.COLORTERM ? { COLORTERM: process.env.COLORTERM } : {}),
  };

  if (cfg.workdir) {
    const wd = cfg.workdir;
    binds.push({ host: wd.host, at: wd.at, mode: wd.mode });
    const common = gitCommonDir(wd.host);
    if (common) {
      const commonAt = inBox(wd, common);
      // A worktree's main .git is outside the workdir: git in the box needs it at the same path
      if (!commonAt && wd.at === wd.host) binds.push({ host: common, at: common, mode: wd.mode });
      const hooksAt = commonAt ? path.join(commonAt, 'hooks') : wd.at === wd.host ? path.join(common, 'hooks') : null;
      // Read-only hooks over the writable .git: the box cannot plant a hook that git on the Mac would run
      if (hooksAt && wd.mode === 'rw') {
        binds.push({ host: path.join(common, 'hooks'), at: hooksAt, mode: 'ro' });
        mkdirs.push(path.join(common, 'hooks'));
      }
    }
  }
  if (cfg.outputs) {
    binds.push(cfg.outputs);
    mkdirs.push(cfg.outputs.host);
    env.APPLEBOX_OUTPUTS = cfg.outputs.at;
    env.PIBOX_OUTPUTS = cfg.outputs.at;
  }
  binds.push(...cfg.mounts);

  // The gate: only for boxes made with `applebox create`, which have a key and a record agent-gate reads
  let gate: Plan['gate'] = null;
  if (cfg.gate && box?.gate_dir) {
    gate = { port: cfg.gate.port, sshdHost: cfg.gate.sshdHost, sshdPort: cfg.gate.sshdPort };
    binds.push({ host: box.gate_dir, at: container.IN.gate, mode: 'ro' });
    Object.assign(env, { APPLEBOX_GATE: `${gateway}:${cfg.gate.port}`, APPLEBOX_GATE_USER: os.userInfo().username, PATH: GATE_PATH });
  } else if (cfg.gate) {
    hints.push('gate: is set, but only boxes made with `applebox create <repo>` get the gate (they have a key and a record agent-gate reads)');
  }

  // Services: reached through the proxy, their key swapped in
  const parentEnv: Record<string, string> = Object.fromEntries(tokenVariables(agent).map((k) => [k, TOKEN_VALUE]));
  for (const svc of cfg.services) {
    if (svc.export.url) env[svc.export.url] = `${proxy}/svc/${svc.name}`;
    if (svc.export.token) parentEnv[svc.export.token] = TOKEN_VALUE;
  }

  // Launcher variables handed through by name, so their values stay off the command line
  for (const pattern of cfg.passEnv) {
    const re = new RegExp(`^${pattern.replace('*', '.*')}$`);
    for (const [k, v] of Object.entries(cfg.vars)) {
      if (!re.test(k) || v === undefined || k in parentEnv) continue;
      parentEnv[k] = v;
      if (SECRETISH.test(k)) hints.push(`pass_env hands ${k} into the box as is; if it is a key, a service with secret: keeps it on the Mac`);
    }
  }
  Object.assign(env, cfg.env);
  if (cfg.egressOpen) hints.push('egress: open: the box reaches the internet, your LAN and services listening on all interfaces of this Mac; only the keys stay protected');
  for (const k of Object.keys(parentEnv)) delete env[k];

  const network = cfg.egressOpen ? container.OPEN_NETWORK : (box?.network ?? `${container.NETWORK_PREFIX}${runId}`);
  const spec: container.RunSpec = { name, image: image.tag, network, tty, binds, cwd, env, envFromParent: Object.keys(parentEnv), command: containerCommand(cfg, cmd) };
  return { image, agent, gateway, port, runId, name, runDir, agentDir, mkdirs, spec, args: container.runArgs(cfg, spec), parentEnv, gate, warnings, hints };
}

export async function ensureImage(cfg: Config, image: ImagePlan, opts: { force?: boolean; noCache?: boolean } = {}): Promise<boolean> {
  if (!opts.force && (await container.imageExists(image.tag))) return false;
  const file = path.join(cfg.stateDir, 'Dockerfile');
  fs.mkdirSync(image.context, { recursive: true });
  fs.mkdirSync(cfg.stateDir, { recursive: true });
  fs.writeFileSync(file, image.dockerfile);
  process.stderr.write(`applebox: building ${image.tag}${cfg.dockerfile ? ` from ${cfg.dockerfile}` : ''}\n`);
  await container.build(image.tag, file, image.context, opts.noCache);
  return true;
}

const say = (msg: string) => process.stderr.write(`applebox: ${msg}\n`);

/** Builds if needed, starts the proxy, runs the container, and cleans up; resolves with the command's exit code. */
export async function runSandbox(cfg: Config, cmd: Command, box: BoxRecord | null = null): Promise<number> {
  const up = cmd.kind === 'up';
  const existing = readUpState(cfg, box);
  if (existing && isAlive(existing.pid)) {
    if (up) throw new container.ContainerError(`A box is up for ${box ? `box ${box.id}` : cfg.name} already (${existing.container}): applebox attach`);
    // A box's network has one proxy port: a second run would fight the first for it
    if (box) throw new container.ContainerError(`Box ${box.id} is running already (${existing.container}): applebox attach --box ${box.id}`);
  }
  // `up` keeps the box running in the background of its terminal: no TTY for it, Ctrl-C stops it
  const tty = !up && !!(process.stdin.isTTY && process.stdout.isTTY);
  const backend = appleContainer;
  const runId = newRunId();
  const network = await backend.create(box ? box.id : runId, { open: cfg.egressOpen, ...(box?.subnet ? { subnet: box.subnet } : {}) });
  const ownNetwork = !cfg.egressOpen && !box;
  try {
    const port = cfg.egressOpen ? await freePort() : PROXY_PORT;
    const plan = makePlan(cfg, cmd, network.gateway, port, tty, { runId, box });
    for (const w of plan.warnings) say(`warning: ${w}`);
    await ensureImage(cfg, plan.image);
    return await runPlan(cfg, cmd, plan, tty, box);
  } finally {
    if (ownNetwork && !(await deleteNetworkSoon(network.name))) say(`could not delete the network ${network.name} (container network delete ${network.name})`);
  }
}

async function runPlan(cfg: Config, cmd: Command, plan: Plan, tty: boolean, box: BoxRecord | null): Promise<number> {
  const up = cmd.kind === 'up';
  const token = crypto.randomBytes(32).toString('hex');
  const notes = notice(cfg, !!plan.gate);
  plan.agent.write(plan.agentDir, { token, cwd: plan.spec.cwd, notice: cfg.notice ? notes : null });
  for (const d of plan.mkdirs) fs.mkdirSync(d, { recursive: true });
  const before = cfg.outputs ? snapshot(cfg.outputs.host) : null;
  const guard: GuardSnapshot | null = cfg.gitGuard && cfg.workdir?.mode === 'rw' ? (box?.git_guard ?? snapshotGit(cfg.workdir.host)) : null;

  let allow = cfg.allow;
  const reload = () => {
    const next = readAllowlist(cfg);
    if (next && next.join('\n') !== allow.join('\n')) {
      allow = next;
      if (!tty || cmd.kind === 'shell') say(`allowlist reloaded (${allow.length} entr${allow.length === 1 ? 'y' : 'ies'})`);
    }
  };
  const watched = [...new Set([cfg.configPath, ...cfg.sources])];
  for (const f of watched) fs.watchFile(f, { interval: 750 }, reload);

  const live: LiveMode = tty && cmd.kind === 'agent' ? 'notify' : 'stderr';
  const reporter = new DenialReporter(cfg.stateDir, live);
  let setClient!: (ip: string) => void;
  const client = new Promise<string>((r) => (setClient = r));
  const parentEnv = Object.fromEntries(Object.entries(plan.parentEnv).map(([k, v]) => [k, v === TOKEN_VALUE ? token : v]));
  const proxy = new AppleboxProxy({ host: plan.gateway, port: plan.port, token, upstreams: plan.agent.upstreams, allow: () => allow, client, onEvent: reporter.record });

  const child = appleContainer.run(plan.args, { ...process.env, ...parentEnv });
  let address: string | null = null;
  const forwarders: net.Server[] = [];
  const upFile = upStatePath(cfg, box);
  // A box's state file also marks it busy, so a second run of the same box is refused
  if (box) {
    fs.mkdirSync(path.dirname(upFile), { recursive: true });
    fs.writeFileSync(upFile, JSON.stringify({ container: plan.name, cwd: plan.spec.cwd, pid: process.pid } satisfies UpState));
  }
  const started = (async () => {
    address = await container.containerAddress(plan.name);
    setClient(address);
    await proxy.listen();
    if (plan.gate) {
      const g = plan.gate;
      forwarders.push(await forwardPort(plan.gateway, g.port, () => g.sshdHost, g.sshdPort, (remote) => remote === address));
    }
    for (const p of cfg.ports) {
      forwarders.push(await forwardPort(p.hostAddress, p.hostPort, () => address, p.containerPort));
      if (!tty || cmd.kind === 'shell') say(`forwarding ${p.hostAddress}:${p.hostPort} → container :${p.containerPort}`);
    }
    if (up) {
      fs.mkdirSync(path.dirname(upFile), { recursive: true });
      fs.writeFileSync(upFile, JSON.stringify({ container: plan.name, cwd: plan.spec.cwd, pid: process.pid } satisfies UpState));
      const flag = box ? ` --box ${box.id}` : '';
      say(`box ${plan.name} is up. In another terminal here: applebox attach${flag} (${cfg.agent}), applebox attach${flag} shell. Ctrl-C stops it.`);
    }
  })();
  started.catch((err: Error) => {
    say(`could not start the proxy: ${err.message}`);
    void container.stop(plan.name);
  });

  // With a TTY, Ctrl-C belongs to the agent inside the container
  const onInt = () => (tty ? undefined : void container.stop(plan.name));
  const onTerm = () => void container.stop(plan.name);
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  process.on('SIGHUP', onTerm);

  const code = await new Promise<number>((resolve) => {
    child.on('error', (err) => {
      say(err.message);
      resolve(127);
    });
    child.on('exit', (c, sig) => resolve(c ?? (sig ? 128 : 1)));
  });

  if (readUpState(cfg, box)?.container === plan.name) fs.rmSync(upFile, { force: true });
  process.off('SIGINT', onInt);
  process.off('SIGTERM', onTerm);
  process.off('SIGHUP', onTerm);
  for (const f of watched) fs.unwatchFile(f, reload);
  await Promise.allSettled([started]);
  await Promise.allSettled([proxy.close(), ...forwarders.map((f) => new Promise((r) => f.close(r)))]);
  fs.rmSync(plan.runDir, { recursive: true, force: true });
  const out: string[] = [];
  if (guard) {
    const reverted = restoreGit(guard);
    if (reverted.length) out.push(`applebox: put back git config the box changed (it could run programs on this Mac): ${reverted.join(', ')}\n`);
  }
  if (cfg.outputs && before) out.push(writtenSummary(cfg.outputs.host, written(cfg.outputs.host, before)));
  out.push(
    reporter.summary((entry) => {
      const i = entry.lastIndexOf(':');
      return i > 0 ? isAllowed(allow, entry.slice(0, i), Number(entry.slice(i + 1))) : isAllowed(allow, entry, 443);
    }),
  );
  const text = out.filter(Boolean).join('\n');
  if (text) process.stderr.write(`\n${text}`);
  return code;
}
