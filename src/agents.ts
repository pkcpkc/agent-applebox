import fs from 'node:fs';
import path from 'node:path';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { hostAgentDir, hostClaudeDir, type AgentName, type Bind, type Config } from './config.ts';
import { IN } from './container.ts';
import { BUILTIN, planProviders, serviceUpstreams, TOKEN_ENV, writeAgentDir, type Upstream } from './providers.ts';
import { keychainLookup, resolveRef, type Secret } from './secrets.ts';

/** What one agent needs for one run: its proxy routes, its environment, its sessions, and the files of its config dir. */
export interface AgentPlan {
  upstreams: Upstream[];
  warnings: string[];
  /** Container variables (the values are not secret). */
  env: Record<string, string>;
  /** Variables whose value is the run token; passed by name, never on the command line. */
  tokenEnv: string[];
  /** Session folders of the Mac the agent writes to. */
  binds: Bind[];
  /** Folders to make before the run (host side of the binds, their mount points in the agent dir). */
  mkdirs: string[];
  /** Writes the box's agent dir on the Mac: settings, skills, instructions, the notice. Never credentials. */
  write(dir: string, run: { token: string; cwd: string; notice: string | null }): void;
}

/** One coding agent applebox can run in a box. */
export interface AgentAdapter {
  name: AgentName;
  /** The version the image installs. */
  version(cfg: Config): string;
  /** Dockerfile lines (run as root, in the base stage) that install it. */
  install(cfg: Config): string;
  command(args: string[]): string[];
  /** `agentDir` is the run's agent dir on the Mac, mounted at IN.agent. */
  plan(cfg: Config, proxyBase: string, cwd: string, agentDir: string): AgentPlan;
}

/** pi's folder name for a working directory's sessions (`/Users/a/x` → `--Users-a-x--`). */
export const sessionFolder = (cwd: string): string => `--${cwd.replace(/^[/\\]+/, '').replace(/[/\\:]/g, '-')}--`;

/** Claude Code's folder name for a working directory's sessions (`/Users/a/x` → `-Users-a-x`). */
export const claudeProjectFolder = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, '-');

const appendNotice = (file: string, notice: string | null): void => {
  if (!notice) return;
  const own = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trimEnd() + '\n\n' : '';
  fs.writeFileSync(file, `${own}${notice}\n`);
};

/** pi (earendil-works/pi-coding-agent). */
export const pi: AgentAdapter = {
  name: 'pi',
  version: (cfg) => cfg.piVersion,
  install: (cfg) =>
    `RUN npm install -g --ignore-scripts --no-audit --no-fund @earendil-works/pi-coding-agent@${cfg.piVersion} \\\n && npm cache clean --force`,
  command: (args) => ['pi', ...args],
  plan(cfg, proxyBase, cwd, agentDir) {
    const providers = planProviders(cfg, proxyBase);
    const env: Record<string, string> = { PI_CODING_AGENT_DIR: IN.agent, PI_SKIP_VERSION_CHECK: '1', PI_TELEMETRY: '0' };
    const binds: Bind[] = [];
    const mkdirs: string[] = [];
    // Sessions: pi groups them by working directory under <agent dir>/sessions
    const s = cfg.sessions.kind === 'project' && !cfg.workdir ? { kind: 'isolated' as const } : cfg.sessions;
    if (s.kind === 'project' || s.kind === 'isolated') {
      const root = s.kind === 'project' ? path.join(hostAgentDir(cfg.vars), 'sessions') : path.join(cfg.stateDir, 'sessions');
      const host = path.join(root, sessionFolder(cfg.workdir?.host ?? cwd));
      binds.push({ host, at: `${IN.agent}/sessions/${sessionFolder(cwd)}`, mode: 'rw' });
      mkdirs.push(host, path.join(agentDir, 'sessions', sessionFolder(cwd)));
    } else if (s.kind === 'path') {
      binds.push({ host: s.host, at: IN.sessions, mode: 'rw' });
      mkdirs.push(s.host);
      env.PI_CODING_AGENT_SESSION_DIR = IN.sessions;
    }
    return {
      upstreams: providers.upstreams,
      warnings: providers.warnings,
      env,
      tokenEnv: [],
      binds,
      mkdirs,
      // The notice goes into APPEND_SYSTEM.md after the layers' own, so every pi in the box gets it
      write(dir, run) {
        writeAgentDir(dir, providers);
        appendNotice(path.join(dir, 'APPEND_SYSTEM.md'), run.notice);
      },
    };
  },
};

/** What of a Claude Code config dir goes into the box: instructions, settings, skills, agents, commands. Nothing else. */
export const CLAUDE_COPY = ['CLAUDE.md', 'settings.json', 'skills', 'agents', 'commands', 'output-styles'] as const;

/** Settings that log in, fetch keys or run host programs for credentials: never copied. */
const CLAUDE_DROP_SETTINGS = ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'otelHeadersHelper', 'forceLoginMethod', 'forceLoginOrgUUID', 'enabledPlugins', 'extraKnownMarketplaces'];
/** settings.json env entries that would point Claude Code past the proxy or carry a key. */
const CLAUDE_DROP_ENV = /^(ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CODE_OAUTH|AWS_|GOOGLE_|VERTEX_|CLOUD_ML_)|API_?KEY|ACCESS_KEY|SECRET|PASSWORD|CREDENTIAL|AUTH_?TOKEN|_TOKEN$/i;

/** A host settings.json made safe for the box: no credential helpers, no provider or key variables. */
export function sanitizeClaudeSettings(settings: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...settings };
  for (const k of CLAUDE_DROP_SETTINGS) delete out[k];
  if (out.env && typeof out.env === 'object') {
    out.env = Object.fromEntries(Object.entries(out.env as Record<string, unknown>).filter(([k]) => !CLAUDE_DROP_ENV.test(k)));
  }
  return out;
}

/** Managed settings baked into the image: only the custom endpoint (the proxy) may serve models; no phoning home. */
export const CLAUDE_MANAGED_SETTINGS = {
  allowedProviders: ['customEndpoint'],
  env: { DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
};

/** Where the Console API key comes from: llm.anthropic.secret, the Keychain ("applebox"/anthropic), $ANTHROPIC_API_KEY. */
function anthropicKey(cfg: Config): Secret | null {
  const ref = cfg.llm.anthropic?.secret;
  if (ref) return resolveRef(ref, cfg.vars);
  const kc = keychainLookup('anthropic', cfg.vars);
  if (kc) return kc;
  const v = cfg.vars.ANTHROPIC_API_KEY;
  return v ? { value: v, source: 'env ANTHROPIC_API_KEY' } : null;
}

/**
 * Claude Code: a Console API key through the proxy (ANTHROPIC_BASE_URL at the /llm/anthropic route, the run token as
 * ANTHROPIC_API_KEY). Its config dir in the box is a copy of the layers' instructions, settings and skills, never
 * .credentials.json or the OAuth state in .claude.json.
 */
export const claude: AgentAdapter = {
  name: 'claude',
  version: (cfg) => cfg.claudeVersion,
  install(cfg) {
    const managed = Buffer.from(JSON.stringify(CLAUDE_MANAGED_SETTINGS, null, 2) + '\n').toString('base64');
    // Its postinstall picks the native binary for the platform, so scripts stay on
    return (
      `RUN npm install -g --no-audit --no-fund @anthropic-ai/claude-code@${cfg.claudeVersion} \\\n && npm cache clean --force\n` +
      `RUN mkdir -p /etc/claude-code && echo ${managed} | base64 -d > /etc/claude-code/managed-settings.json`
    );
  },
  command: (args) => ['claude', ...args],
  plan(cfg, proxyBase, cwd, agentDir) {
    const warnings: string[] = [];
    for (const id of Object.keys(cfg.llm)) if (id !== 'anthropic') warnings.push(`llm.${id}: Claude Code only talks to the Anthropic API; ${id} is left out`);
    const secret = anthropicKey(cfg);
    if (!secret) warnings.push('no Anthropic key: store a Console API key (applebox secret set anthropic) or set llm.anthropic.secret');
    const upstreams: Upstream[] = [
      { kind: 'llm', id: 'anthropic', provider: 'anthropic', url: cfg.llm.anthropic?.upstream ?? BUILTIN.anthropic!.baseUrl, secret, headers: {} },
      ...serviceUpstreams(cfg),
    ];
    const env: Record<string, string> = {
      CLAUDE_CONFIG_DIR: IN.agent,
      ANTHROPIC_BASE_URL: `${proxyBase}/llm/anthropic`,
      ...CLAUDE_MANAGED_SETTINGS.env,
    };
    const binds: Bind[] = [];
    const mkdirs: string[] = [];
    // Sessions: Claude Code keeps them under <config dir>/projects/<folder>
    const s = cfg.sessions.kind === 'project' && !cfg.workdir ? { kind: 'isolated' as const } : cfg.sessions;
    const at = `${IN.agent}/projects/${claudeProjectFolder(cwd)}`;
    let host: string | null = null;
    if (s.kind === 'project') host = path.join(hostClaudeDir(cfg.vars), 'projects', claudeProjectFolder(cfg.workdir?.host ?? cwd));
    else if (s.kind === 'isolated') host = path.join(cfg.stateDir, 'claude-projects', claudeProjectFolder(cfg.workdir?.host ?? cwd));
    else if (s.kind === 'path') host = s.host;
    if (host) {
      binds.push({ host, at, mode: 'rw' });
      mkdirs.push(host, path.join(agentDir, 'projects', claudeProjectFolder(cwd)));
    }
    return {
      upstreams,
      warnings,
      env,
      tokenEnv: ['ANTHROPIC_API_KEY'],
      binds,
      mkdirs,
      write(dir, run) {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.mkdirSync(dir, { recursive: true });
        let settings: Record<string, unknown> = {};
        for (const src of cfg.claude) {
          if (!fs.existsSync(src)) continue;
          for (const entry of CLAUDE_COPY) {
            const from = path.join(src, entry);
            if (!fs.existsSync(from)) continue;
            if (entry === 'settings.json') {
              try {
                Object.assign(settings, JSON.parse(fs.readFileSync(from, 'utf8')) as Record<string, unknown>);
              } catch (err) {
                throw new Error(`${from}: ${(err as Error).message}`);
              }
              continue;
            }
            fs.cpSync(from, path.join(dir, entry), { recursive: true, dereference: true, force: true });
          }
        }
        settings = sanitizeClaudeSettings(settings);
        fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings, null, 2) + '\n');
        // First-run state: onboarding done, the run token approved as the API key, this folder trusted
        const state = {
          hasCompletedOnboarding: true,
          customApiKeyResponses: { approved: [run.token.slice(-20)], rejected: [] },
          projects: { [run.cwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
        };
        fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify(state, null, 2) + '\n');
        appendNotice(path.join(dir, 'CLAUDE.md'), run.notice);
      },
    };
  },
};

type Json = Record<string, unknown>;

/** Variable names that carry a key: dropped from env maps and headers copied out of a Mac config. */
const SECRET_NAME = /API_?KEY|ACCESS_KEY|SECRET|PASSWORD|CREDENTIAL|AUTH|TOKEN|BEARER|COOKIE/i;

const dropSecrets = (m: unknown): Json | undefined =>
  m && typeof m === 'object' ? Object.fromEntries(Object.entries(m as Json).filter(([k]) => !SECRET_NAME.test(k))) : undefined;

const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

/** Where an API-key agent's sessions live on the Mac: never next to the Mac's own (those are not kept per folder). */
function ownSessions(cfg: Config, folder: string): string | null {
  const s = cfg.sessions;
  if (s.kind === 'ephemeral') return null;
  if (s.kind === 'path') return s.host;
  return path.join(cfg.stateDir, folder);
}

/** Copies the listed entries of each layer dir into `dir`, in order (later layers win). */
function copyLayers(layers: string[], entries: readonly string[], dir: string): void {
  for (const src of layers) {
    if (!fs.existsSync(src)) continue;
    for (const entry of entries) {
      const from = path.join(src, entry);
      if (fs.existsSync(from)) fs.cpSync(from, path.join(dir, entry), { recursive: true, dereference: true, force: true });
    }
  }
}

/**
 * The LLM providers of an agent that takes an API base URL and a key: the config's `llm`, else the built-in providers
 * whose key variable is set on this Mac, else `fallback`. Each one is a proxy route with its key resolved on the Mac.
 */
export function apiUpstreams(cfg: Config, fallback: string[]): { upstreams: Upstream[]; warnings: string[] } {
  const warnings: string[] = [];
  let ids = Object.keys(cfg.llm);
  if (!ids.length) ids = Object.entries(BUILTIN).filter(([, b]) => b.env && cfg.vars[b.env]).map(([id]) => id);
  if (!ids.length) ids = fallback;
  const upstreams: Upstream[] = [];
  for (const id of ids.sort()) {
    const conf = cfg.llm[id] ?? {};
    const url = conf.upstream ?? BUILTIN[id]?.baseUrl;
    if (!url) {
      warnings.push(`provider "${id}": no API URL known (set llm.${id}.upstream); it is left out`);
      continue;
    }
    let secret: Secret | null = conf.secret ? resolveRef(conf.secret, cfg.vars) : keychainLookup(id, cfg.vars);
    const name = BUILTIN[id]?.env;
    if (!secret && name && cfg.vars[name]) secret = { value: cfg.vars[name]!, source: `env ${name}` };
    if (!secret) warnings.push(`provider "${id}": no key (applebox secret set ${id}, ${name ? `$${name}, ` : ''}or llm.${id}.secret)`);
    upstreams.push({ kind: 'llm', id, provider: id, url, secret, headers: {} });
  }
  if (!upstreams.length) warnings.push('no LLM provider: set an API key (e.g. OPENAI_API_KEY, or applebox secret set openai) or add llm: to applebox.yaml');
  return { upstreams: [...upstreams, ...serviceUpstreams(cfg)], warnings };
}

/** What of a Codex home goes into the box: instructions, prompts, skills, rules. Never auth.json, sessions or history. */
export const CODEX_COPY = ['AGENTS.md', 'AGENTS.override.md', 'prompts', 'skills', 'rules'] as const;

/** config.toml keys that run host programs, carry keys, point past the proxy or name Mac paths: never copied. */
const CODEX_DROP = ['model_providers', 'openai_base_url', 'chatgpt_base_url', 'notify', 'experimental_bearer_token', 'otel', 'projects', 'sqlite_home', 'log_dir', 'forced_login_method', 'forced_chatgpt_workspace_id'];

/** The proxy routes as Codex model providers: `applebox-<id>`, the run token read from $APPLEBOX_TOKEN. */
export const codexProviderId = (id: string): string => `applebox-${id}`;

/**
 * A Mac config.toml made safe for the box: no providers but the proxy's, no notify or credential commands, no
 * telemetry, no Mac paths; MCP servers keep their commands (they run in the box) but lose their keys.
 */
export function sanitizeCodexConfig(config: Json, providers: string[]): Json {
  const out: Json = { ...config };
  for (const k of CODEX_DROP) delete out[k];
  const ours = new Set(providers.map(codexProviderId));
  if (typeof out.model_provider === 'string' && !ours.has(out.model_provider)) delete out.model_provider;
  if (isObject(out.profiles)) {
    out.profiles = Object.fromEntries(
      Object.entries(out.profiles).map(([name, prof]) => {
        if (!isObject(prof)) return [name, prof];
        const { model_provider, ...rest } = prof;
        return [name, typeof model_provider === 'string' && ours.has(model_provider) ? { ...rest, model_provider } : rest];
      }),
    );
  }
  if (isObject(out.mcp_servers)) {
    out.mcp_servers = Object.fromEntries(
      Object.entries(out.mcp_servers).map(([name, srv]) => {
        if (!isObject(srv)) return [name, srv];
        const { env, bearer_token: _b, bearer_token_env_var: _v, http_headers: _h, env_http_headers: _e, ...rest } = srv;
        return [name, env ? { ...rest, env: dropSecrets(env) } : rest];
      }),
    );
  }
  return out;
}

/**
 * Codex (openai/codex): every provider is a custom one at its proxy route, speaking the Responses API with the run
 * token as its key. Its home in the box is a copy of the layers' instructions and a cleaned config.toml; Codex's own
 * sandbox is off by default (the box is the sandbox).
 */
export const codex: AgentAdapter = {
  name: 'codex',
  version: (cfg) => cfg.codexVersion,
  install: (cfg) => `RUN npm install -g --ignore-scripts --no-audit --no-fund @openai/codex@${cfg.codexVersion} \\\n && npm cache clean --force`,
  command: (args) => ['codex', ...args],
  plan(cfg, proxyBase, cwd, agentDir) {
    const { upstreams, warnings } = apiUpstreams(cfg, ['openai']);
    const llms = upstreams.filter((u) => u.kind === 'llm').map((u) => u.id);
    for (const id of llms) if (id !== 'openai') warnings.push(`llm.${id}: Codex speaks the OpenAI Responses API; ${id} must serve it`);
    const binds: Bind[] = [];
    const mkdirs: string[] = [];
    // Sessions: Codex files them by date under <home>/sessions, not by folder, so never the Mac's own
    const host = ownSessions(cfg, 'codex-sessions');
    if (host) {
      binds.push({ host, at: `${IN.agent}/sessions`, mode: 'rw' });
      mkdirs.push(host, path.join(agentDir, 'sessions'));
    }
    return {
      upstreams,
      warnings,
      env: { CODEX_HOME: IN.agent },
      tokenEnv: [],
      binds,
      mkdirs,
      write(dir, run) {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.mkdirSync(dir, { recursive: true });
        copyLayers(cfg.codex, CODEX_COPY, dir);
        let config: Json = {};
        for (const src of cfg.codex) {
          const file = path.join(src, 'config.toml');
          if (!fs.existsSync(file)) continue;
          try {
            Object.assign(config, parseToml(fs.readFileSync(file, 'utf8')) as Json);
          } catch (err) {
            throw new Error(`${file}: ${(err as Error).message}`);
          }
        }
        config = sanitizeCodexConfig(config, llms);
        const providers = Object.fromEntries(
          llms.map((id) => [codexProviderId(id), { name: `${id} (applebox proxy)`, base_url: `${proxyBase}/llm/${id}`, env_key: TOKEN_ENV, wire_api: 'responses' }]),
        );
        const first = llms.includes('openai') ? 'openai' : llms[0];
        const out: Json = {
          ...(first ? { model_provider: codexProviderId(first) } : {}),
          sandbox_mode: 'danger-full-access',
          ...config,
          check_for_update_on_startup: false,
          analytics: { enabled: false },
          feedback: { enabled: false },
          otel: { exporter: 'none', metrics_exporter: 'none', trace_exporter: 'none' },
          model_providers: providers,
          projects: { [run.cwd]: { trust_level: 'trusted' } },
        };
        fs.writeFileSync(path.join(dir, 'config.toml'), stringifyToml(out) + '\n');
        appendNotice(path.join(dir, 'AGENTS.md'), run.notice);
      },
    };
  },
};

/** What of an opencode config dir goes into the box: rules, agents, commands, modes, plugins, skills, themes, tools. */
export const OPENCODE_COPY = ['AGENTS.md', 'agent', 'agents', 'command', 'commands', 'mode', 'modes', 'plugin', 'plugins', 'skills', 'themes', 'tool', 'tools'] as const;

/** opencode.json keys that point past the proxy, carry keys or reach the Mac's services: never copied. */
const OPENCODE_DROP = ['provider', 'providers', 'enterprise', 'server', 'autoshare'];

/** The path the AI SDK puts after the provider's API root (our routes end at the root). */
const OPENCODE_URL_SUFFIX: Record<string, string> = { anthropic: '/v1', mistral: '/v1', deepseek: '/v1' };

/** JSON with comments and trailing commas (opencode.jsonc) as plain JSON. */
export function stripJsonc(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
      out += text.slice(start, i + 1);
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2);
      if (i < 0) break;
      i++;
    } else out += c;
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

/** A Mac opencode.json made safe for the box: no providers but the proxy's; MCP servers lose their keys. */
export function sanitizeOpencodeConfig(config: Json): Json {
  const out: Json = { ...config };
  for (const k of OPENCODE_DROP) delete out[k];
  delete out.$schema;
  if (isObject(out.mcp)) {
    out.mcp = Object.fromEntries(
      Object.entries(out.mcp).map(([name, srv]) => {
        if (!isObject(srv)) return [name, srv];
        const { environment, headers, oauth: _o, ...rest } = srv;
        return [name, { ...rest, ...(environment ? { environment: dropSecrets(environment) } : {}), ...(headers ? { headers: dropSecrets(headers) } : {}) }];
      }),
    );
  }
  return out;
}

/**
 * opencode (sst/opencode): each provider at its proxy route (`providers.<id>.settings.baseURL`), its key the run token
 * (`{env:APPLEBOX_TOKEN}`). Its XDG dirs are in the agent dir: config from the layers, cleaned; data (sessions) bound
 * from ~/.applebox, never the Mac's own (that has auth.json).
 */
export const opencode: AgentAdapter = {
  name: 'opencode',
  version: (cfg) => cfg.opencodeVersion,
  // Its postinstall picks the native binary for the platform, so scripts stay on
  install: (cfg) => `RUN npm install -g --no-audit --no-fund opencode-ai@${cfg.opencodeVersion} \\\n && npm cache clean --force`,
  command: (args) => ['opencode', ...args],
  plan(cfg, proxyBase, _cwd, agentDir) {
    const { upstreams, warnings } = apiUpstreams(cfg, []);
    const llms = upstreams.filter((u) => u.kind === 'llm');
    const binds: Bind[] = [];
    const mkdirs: string[] = [];
    const host = ownSessions(cfg, 'opencode-data');
    if (host) {
      binds.push({ host, at: `${IN.agent}/data/opencode`, mode: 'rw' });
      mkdirs.push(host, path.join(agentDir, 'data', 'opencode'));
    }
    return {
      upstreams,
      warnings,
      env: { XDG_CONFIG_HOME: IN.agent, XDG_DATA_HOME: `${IN.agent}/data`, XDG_STATE_HOME: `${IN.agent}/state` },
      tokenEnv: [],
      binds,
      mkdirs,
      write(dir, run) {
        fs.rmSync(dir, { recursive: true, force: true });
        const conf = path.join(dir, 'opencode');
        fs.mkdirSync(conf, { recursive: true });
        copyLayers(cfg.opencode, OPENCODE_COPY, conf);
        let config: Json = {};
        for (const src of cfg.opencode) {
          for (const name of ['opencode.json', 'opencode.jsonc']) {
            const file = path.join(src, name);
            if (!fs.existsSync(file)) continue;
            try {
              Object.assign(config, JSON.parse(stripJsonc(fs.readFileSync(file, 'utf8'))) as Json);
            } catch (err) {
              throw new Error(`${file}: ${(err as Error).message}`);
            }
          }
        }
        const providers = Object.fromEntries(
          llms.map((u) => {
            const suffix = u.url === BUILTIN[u.id]?.baseUrl ? (OPENCODE_URL_SUFFIX[u.id] ?? '') : '';
            return [u.id, { settings: { baseURL: `${proxyBase}/llm/${u.id}${suffix}`, apiKey: `{env:${TOKEN_ENV}}` } }];
          }),
        );
        const out: Json = {
          $schema: 'https://opencode.ai/config.json',
          ...sanitizeOpencodeConfig(config),
          providers,
          enabled_providers: llms.map((u) => u.id),
          update: 'disable',
          share: 'disabled',
        };
        fs.writeFileSync(path.join(conf, 'opencode.json'), JSON.stringify(out, null, 2) + '\n');
        appendNotice(path.join(conf, 'AGENTS.md'), run.notice);
      },
    };
  },
};

export const ADAPTERS: Record<AgentName, AgentAdapter> = { pi, claude, codex, opencode };

export const adapterFor = (cfg: Config): AgentAdapter => ADAPTERS[cfg.agent];

/** The token variables every run gets, the agent's own included. */
export const tokenVariables = (plan: AgentPlan): string[] => [TOKEN_ENV, ...plan.tokenEnv];
