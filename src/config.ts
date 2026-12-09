import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';

/** The config file `applebox init` writes; `pibox.yaml` (the old name) is still read. */
export const CONFIG_FILE = 'applebox.yaml';
export const CONFIG_FILES = [CONFIG_FILE, 'pibox.yaml'] as const;
export const DEFAULT_PI_VERSION = '1.6.0';
export const DEFAULT_CLAUDE_VERSION = '2.1.337';
export const AGENTS = ['pi', 'claude'] as const;
export type AgentName = (typeof AGENTS)[number];

/** What a gate shim is called in the box. */
export const GATE_SHIMS = ['xcodebuild', 'xcrun', 'adb', 'gradle-host'] as const;
export type GateShim = (typeof GATE_SHIMS)[number];
export const DEFAULT_GATE_COMMAND = '/usr/local/libexec/agent-gate';

const mount = z
  .object({
    src: z.string().min(1),
    /** Where it shows in the container; default: the same path as on the Mac. */
    dst: z.string().startsWith('/', 'dst must be an absolute path in the container').optional(),
    mode: z.enum(['ro', 'rw']).default('ro'),
  })
  .strict();

const llmProvider = z
  .object({
    /** Where the real key comes from: keychain:<account>, keychain:<service>/<account>, env:<NAME> or cmd:<shell command>. */
    secret: z.string().optional(),
    /** The real API base URL; default: the provider's baseUrl in models.json, else pi's built-in one. */
    upstream: z.string().url().optional(),
  })
  .strict();

/** A service on the Mac the box may call, through the proxy (its key swapped in like the LLM keys). */
const service = z
  .object({
    url: z.string().url(),
    secret: z.string().optional(),
    /** Container variables applebox sets: the service's URL as the box reaches it, and the run token to use as its key. */
    export: z.object({ url: z.string().optional(), token: z.string().optional() }).strict().optional(),
  })
  .strict();

/** `[hostAddress:]hostPort:containerPort`; the host address defaults to 127.0.0.1. */
const PORT_RE = /^(?:(\d{1,3}(?:\.\d{1,3}){3}):)?(\d{1,5}):(\d{1,5})$/;
const port = z.string().regex(PORT_RE, 'expected [hostAddress:]hostPort:containerPort');

const where = z.union([z.literal('mirror'), z.string().startsWith('/')]);

/** The SSH gate to the Mac's Xcode, simulator and emulator (agent-gate), for boxes made with `applebox create`. */
const gate = z
  .object({
    /** The port the box reaches the gate on, at its network's gateway (pf allows it). */
    port: z.coerce.number().int().min(1).max(65535).optional(),
    /** The dedicated sshd on the Mac: `[address:]port`, default 127.0.0.1:2222. */
    sshd: z.string().regex(/^(?:\d{1,3}(?:\.\d{1,3}){3}:)?\d{1,5}$/, 'expected [address:]port').optional(),
    /** The program each box key may run (agent-gate); it gets `--box <id>`. */
    command: z.string().startsWith('/', 'command must be an absolute path').optional(),
    shims: z.array(z.enum(GATE_SHIMS)).optional(),
    /** A golden simulator, cloned per box. */
    simulator: z.object({ clone: z.string().min(1) }).strict().optional(),
  })
  .strict();

/** One applebox.yaml or defaults.yaml: everything optional, nothing defaulted (that happens once all are merged). */
const fragment = z
  .object({
    extends: z.array(z.string()).optional(),
    name: z.string().regex(/^[a-z0-9][a-z0-9_.-]*$/, 'lowercase letters, digits, _ . - only').optional(),
    /** The coding agent in the box: pi (the default) or claude (Claude Code). */
    agent: z.enum(AGENTS).optional(),
    pi_version: z.string().optional(),
    claude_version: z.string().optional(),
    /** Claude Code config dirs, layered like pi's: `host` (this Mac's ~/.claude, never its credentials), a path, or `none`. */
    claude: z.union([z.string(), z.array(z.string())]).optional(),
    dockerfile: z.string().optional(),
    /** pi agent dirs, layered in order: `host` (this Mac's pi, or the launcher's), a path, or `none`. */
    pi: z.union([z.string(), z.array(z.string())]).optional(),
    workdir: z
      .union([z.literal(false), z.string(), z.object({ path: z.string().optional(), at: where.optional(), mode: z.enum(['ro', 'rw']).optional() }).strict()])
      .optional(),
    /** A folder pi writes its results to (read-write), listed at the end of the run. */
    outputs: z.union([z.literal(false), z.string(), z.object({ path: z.string(), at: where.optional() }).strict()]).optional(),
    mounts: z.array(mount).optional(),
    /** project: next to this Mac's pi sessions for the folder; isolated: ~/.applebox/<name>; ephemeral; or a path. */
    sessions: z.string().optional(),
    llm: z.record(z.string(), llmProvider).optional(),
    services: z.record(z.string().regex(/^[a-z0-9][a-z0-9_-]*$/), service).optional(),
    /** An allowlist through the proxy (default: nothing), or `open`: a normal network with DNS and no egress limit. */
    egress: z.union([z.literal('open'), z.object({ allow: z.array(z.string()).optional() }).strict()]).optional(),
    ports: z.array(port).optional(),
    env: z.record(z.string(), z.string()).optional(),
    /** Launcher variables handed through by name (globs allowed: MYAPP_*). */
    pass_env: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*\*?$/)).optional(),
    resources: z.object({ memory: z.string().optional(), cpus: z.coerce.number().int().positive().optional() }).strict().optional(),
    notice: z.boolean().optional(),
    gate: gate.optional(),
    /** Reverts execution-capable keys (core.hooksPath, core.fsmonitor, filter drivers…) the box wrote into .git/config. */
    git_guard: z.boolean().optional(),
  })
  .strict();

export type Fragment = z.infer<typeof fragment>;

export interface PortMap {
  hostAddress: string;
  hostPort: number;
  containerPort: number;
}

export interface Bind {
  host: string;
  at: string;
  mode: 'ro' | 'rw';
}

export type PiLayer = { kind: 'host'; dir: string } | { kind: 'dir'; dir: string };

export type Sessions = { kind: 'project' | 'isolated' | 'ephemeral' } | { kind: 'path'; host: string };

export interface Service {
  name: string;
  url: string;
  secret?: string;
  export: { url?: string; token?: string };
}

export interface GateConfig {
  port: number;
  sshdHost: string;
  sshdPort: number;
  command: string;
  shims: GateShim[];
  simulator: { clone: string } | null;
}

export interface Config {
  name: string;
  agent: AgentName;
  piVersion: string;
  claudeVersion: string;
  /** The project's applebox.yaml (or pibox.yaml), or where `applebox allow` creates one. */
  configPath: string;
  configExists: boolean;
  /** Every file merged, in order (defaults, extends, the project file). */
  sources: string[];
  baseDir: string;
  dockerfile: string | null;
  pi: PiLayer[];
  /** Claude Code config dirs, layered (host = this Mac's ~/.claude). */
  claude: string[];
  workdir: Bind | null;
  outputs: Bind | null;
  mounts: Bind[];
  sessions: Sessions;
  llm: Record<string, { secret?: string; upstream?: string }>;
  services: Service[];
  allow: string[];
  /** `egress: open`: the box is on a NAT network with DNS, its traffic does not go through the proxy. */
  egressOpen: boolean;
  ports: PortMap[];
  env: Record<string, string>;
  passEnv: string[];
  memory: string;
  cpus: number;
  notice: boolean;
  gate: GateConfig | null;
  gitGuard: boolean;
  /** The environment ${VAR} and env: secrets read: the launcher's. */
  vars: NodeJS.ProcessEnv;
  /** ~/.applebox/<name>: images' Dockerfiles, per-run agent dirs, sessions, egress log. */
  stateDir: string;
  /** How it was loaded, to load it again (the allowlist is re-read while a run goes on). */
  origin: { cwd: string; explicit?: string; env: NodeJS.ProcessEnv };
}

/**
 * applebox's state folder: $APPLEBOX_HOME, else $PIBOX_HOME, else ~/.applebox (or ~/.pibox, when only that one exists:
 * a Mac that ran pibox keeps its defaults, sessions and egress log).
 */
export function appleboxHome(env: NodeJS.ProcessEnv = process.env): string {
  if (env.APPLEBOX_HOME) return env.APPLEBOX_HOME;
  if (env.PIBOX_HOME) return env.PIBOX_HOME;
  const home = env.HOME || os.homedir();
  const next = path.join(home, '.applebox');
  const old = path.join(home, '.pibox');
  return !fs.existsSync(next) && fs.existsSync(old) ? old : next;
}

export function expandHome(p: string): string {
  return p === '~' ? os.homedir() : p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
}

/** The nearest applebox.yaml (or pibox.yaml) from `start` upwards. */
export function findConfig(start: string): string | null {
  let dir = path.resolve(start);
  for (;;) {
    for (const f of CONFIG_FILES) {
      const candidate = path.join(dir, f);
      if (fs.existsSync(candidate)) return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export const sanitizeName = (s: string): string =>
  s.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 48) || 'applebox';

export class ConfigError extends Error {}

/** `${VAR}` and `${VAR:-default}` in every string; `$$` is a literal `$`. */
export function interpolate<T>(value: T, vars: NodeJS.ProcessEnv, file: string): T {
  if (typeof value === 'string') {
    return value.replace(/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (m, name: string | undefined, def: string | undefined) => {
      if (m === '$$') return '$';
      const v = vars[name!];
      if (v !== undefined && v !== '') return v;
      if (def !== undefined) return def;
      throw new ConfigError(`${file}: \${${name}} is not set (give a default: \${${name}:-…})`);
    }) as T;
  }
  if (Array.isArray(value)) return value.map((v) => interpolate(v, vars, file)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolate(v, vars, file)])) as T;
  return value;
}

function parseFile(file: string): unknown {
  try {
    return YAML.parse(fs.readFileSync(file, 'utf8')) ?? {};
  } catch (err) {
    throw new ConfigError(`${file}: ${(err as Error).message}`);
  }
}

/** `egress:` with nothing under it is null in YAML: the same as leaving the key out. */
const dropNulls = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(dropNulls) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, dropNulls(x)])) : v;

function validate(data: unknown, file: string): Fragment {
  const parsed = fragment.safeParse(dropNulls(data));
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`).join('\n');
    throw new ConfigError(`${file} is not valid:\n${issues}`);
  }
  return parsed.data;
}

/** Back-compat helper for tests and callers with YAML text. */
export function parseConfig(text: string, file: string): Fragment {
  let data: unknown;
  try {
    data = YAML.parse(text) ?? {};
  } catch (err) {
    throw new ConfigError(`${file}: ${(err as Error).message}`);
  }
  return validate(data, file);
}

const resolveFrom = (base: string, p: string): string => path.resolve(base, expandHome(p));

/** Makes a fragment's relative paths absolute (from its own file's folder), so fragments merge cleanly. */
function absolutize(f: Fragment, base: string): Fragment {
  const r = (p: string) => resolveFrom(base, p);
  const out: Fragment = { ...f };
  if (f.dockerfile) out.dockerfile = r(f.dockerfile);
  if (f.pi !== undefined) out.pi = (Array.isArray(f.pi) ? f.pi : [f.pi]).map((p) => (p === 'host' || p === 'none' ? p : r(p)));
  if (f.claude !== undefined) out.claude = (Array.isArray(f.claude) ? f.claude : [f.claude]).map((p) => (p === 'host' || p === 'none' ? p : r(p)));
  if (typeof f.workdir === 'string') out.workdir = { path: r(f.workdir) };
  else if (f.workdir && typeof f.workdir === 'object' && f.workdir.path) out.workdir = { ...f.workdir, path: r(f.workdir.path) };
  if (typeof f.outputs === 'string') out.outputs = { path: r(f.outputs) };
  else if (f.outputs && typeof f.outputs === 'object') out.outputs = { ...f.outputs, path: r(f.outputs.path) };
  if (f.mounts) out.mounts = f.mounts.map((m) => ({ ...m, src: r(m.src) }));
  if (f.sessions && !['project', 'isolated', 'ephemeral'].includes(f.sessions)) out.sessions = r(f.sessions);
  return out;
}

/** Later wins; lists add up (allow, mounts, ports, pass_env), except `pi` and `claude`, which a later file replaces. */
function merge(a: Fragment, b: Fragment): Fragment {
  const out: Record<string, unknown> = { ...a };
  for (const [k, v] of Object.entries(b)) {
    const prev = out[k];
    if (k === 'pi' || k === 'claude' || k === 'extends') out[k] = v;
    else if (Array.isArray(prev) && Array.isArray(v)) out[k] = [...new Set([...prev, ...v].map((x) => JSON.stringify(x)))].map((x) => JSON.parse(x));
    else if (prev && v && typeof prev === 'object' && typeof v === 'object' && !Array.isArray(v)) out[k] = merge(prev as Fragment, v as Fragment);
    else out[k] = v;
  }
  return out as Fragment;
}

/** Loads one file and what it extends, in order (an extended file comes before the file that extends it). */
function loadChain(file: string, vars: NodeJS.ProcessEnv, seen: Set<string>, sources: string[]): Fragment {
  if (seen.has(file)) throw new ConfigError(`${file}: extends itself`);
  seen.add(file);
  const raw = parseFile(file);
  const base = path.dirname(file);
  const f = absolutize(validate(interpolate(raw, vars, file), file), base);
  let merged: Fragment = {};
  for (const ext of f.extends ?? []) {
    const target = resolveFrom(base, ext);
    if (!fs.existsSync(target)) throw new ConfigError(`${file}: extends ${ext}: no such file (${target})`);
    merged = merge(merged, loadChain(target, vars, seen, sources));
  }
  sources.push(file);
  const { extends: _e, ...own } = f;
  return merge(merged, own);
}

export const hostAgentDir = (env: NodeJS.ProcessEnv = process.env): string =>
  path.resolve(expandHome(env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), '.pi', 'agent')));

/** This Mac's Claude Code config dir. */
export const hostClaudeDir = (env: NodeJS.ProcessEnv = process.env): string =>
  path.resolve(expandHome(env.CLAUDE_CONFIG_DIR ?? path.join(env.HOME || os.homedir(), '.claude')));

/**
 * The config for a run in `cwd`: ~/.applebox/defaults.yaml, then the nearest applebox.yaml (or `explicit`), each with
 * what it extends. With neither: this folder, read-write at its own path, this Mac's pi without its keys, no egress.
 * $APPLEBOX_AGENT (the `pibox` command sets it to pi) wins over `agent:`.
 */
export function loadConfig(cwd: string, explicit?: string, env: NodeJS.ProcessEnv = process.env): Config {
  const found = explicit ? path.resolve(cwd, explicit) : findConfig(cwd);
  if (explicit && !fs.existsSync(found!)) throw new ConfigError(`No such config: ${found}`);
  const configPath = found ?? path.join(cwd, CONFIG_FILE);
  const baseDir = found ? path.dirname(configPath) : path.resolve(cwd);
  const vars: NodeJS.ProcessEnv = { ...env };
  const sources: string[] = [];
  const seen = new Set<string>();
  let f: Fragment = {};
  const defaults = path.join(appleboxHome(env), 'defaults.yaml');
  if (fs.existsSync(defaults)) f = merge(f, loadChain(defaults, vars, seen, sources));
  if (found) f = merge(f, loadChain(configPath, vars, seen, sources));

  const name = f.name ?? sanitizeName(path.basename(baseDir));
  const mustExist = (label: string, p: string, kind: 'file' | 'dir' | 'any'): string => {
    const st = fs.statSync(p, { throwIfNoEntry: false });
    const ok = st && (kind === 'any' || (kind === 'dir' ? st.isDirectory() : st.isFile()));
    if (!ok) throw new ConfigError(`${label}: no such ${kind === 'any' ? 'path' : kind}: ${p}`);
    if (p.includes(',')) throw new ConfigError(`${label}: paths with a comma cannot be mounted: ${p}`);
    return p;
  };
  const at = (w: string | undefined, host: string) => (w === undefined || w === 'mirror' ? host : w);

  let workdir: Bind | null = null;
  if (f.workdir !== false) {
    const w = typeof f.workdir === 'object' ? f.workdir : {};
    const host = mustExist('workdir', w.path ?? baseDir, 'dir');
    workdir = { host, at: at(w.at, host), mode: w.mode ?? 'rw' };
  }
  let outputs: Bind | null = null;
  if (f.outputs && typeof f.outputs === 'object') {
    outputs = { host: f.outputs.path, at: at(f.outputs.at, f.outputs.path), mode: 'rw' };
  }

  const piList = f.pi === undefined ? ['host'] : (f.pi as string[]);
  const pi: PiLayer[] = piList.includes('none')
    ? []
    : piList.map((p) => (p === 'host' ? { kind: 'host', dir: hostAgentDir(vars) } : { kind: 'dir', dir: mustExist('pi', p, 'dir') }));

  const claudeList = f.claude === undefined ? ['host'] : (f.claude as string[]);
  const claude = claudeList.includes('none') ? [] : claudeList.map((p) => (p === 'host' ? hostClaudeDir(vars) : mustExist('claude', p, 'dir')));

  const agentEnv = env.APPLEBOX_AGENT;
  if (agentEnv !== undefined && !(AGENTS as readonly string[]).includes(agentEnv)) throw new ConfigError(`APPLEBOX_AGENT=${agentEnv}: use ${AGENTS.join(' or ')}`);
  const agent = (agentEnv as AgentName | undefined) ?? f.agent ?? 'pi';

  let gateCfg: GateConfig | null = null;
  if (f.gate) {
    const sshd = f.gate.sshd ?? '2222';
    const [h, p] = sshd.includes(':') ? sshd.split(':') : ['127.0.0.1', sshd];
    gateCfg = {
      port: f.gate.port ?? 2222,
      sshdHost: h!,
      sshdPort: Number(p),
      command: f.gate.command ?? DEFAULT_GATE_COMMAND,
      shims: f.gate.shims ?? [...GATE_SHIMS],
      simulator: f.gate.simulator ?? null,
    };
  }

  const s = f.sessions ?? 'project';
  const sessions: Sessions = s === 'project' || s === 'isolated' || s === 'ephemeral' ? { kind: s } : { kind: 'path', host: s };

  const services: Service[] = Object.entries(f.services ?? {}).map(([n, sv]) => {
    return { name: n, url: sv.url, ...(sv.secret ? { secret: sv.secret } : {}), export: sv.export ?? {} };
  });

  return {
    name,
    agent,
    piVersion: f.pi_version ?? DEFAULT_PI_VERSION,
    claudeVersion: f.claude_version ?? DEFAULT_CLAUDE_VERSION,
    configPath,
    configExists: !!found,
    sources,
    baseDir,
    dockerfile: f.dockerfile ? mustExist('dockerfile', f.dockerfile, 'file') : null,
    pi,
    claude,
    workdir,
    outputs,
    mounts: (f.mounts ?? []).map((m, i) => {
      const host = mustExist(`mounts[${i}].src`, m.src!, 'any');
      return { host, at: m.dst ?? host, mode: m.mode ?? 'ro' };
    }),
    sessions,
    llm: f.llm ?? {},
    services,
    allow: typeof f.egress === 'object' ? (f.egress.allow ?? []) : [],
    egressOpen: f.egress === 'open',
    ports: (f.ports ?? []).map((p): PortMap => {
      const m = PORT_RE.exec(p)!;
      return { hostAddress: m[1] ?? '127.0.0.1', hostPort: Number(m[2]), containerPort: Number(m[3]) };
    }),
    env: f.env ?? {},
    passEnv: f.pass_env ?? [],
    memory: f.resources?.memory ?? '4g',
    cpus: f.resources?.cpus ?? 4,
    notice: f.notice ?? true,
    gate: gateCfg,
    gitGuard: f.git_guard ?? true,
    vars,
    stateDir: path.join(appleboxHome(env), name),
    origin: { cwd, ...(explicit ? { explicit } : {}), env },
  };
}

/** Re-reads the egress allowlist of a run (the proxy reloads it while running). */
export function readAllowlist(cfg: Config): string[] | null {
  try {
    return loadConfig(cfg.origin.cwd, cfg.origin.explicit, cfg.origin.env).allow;
  } catch {
    return null;
  }
}
