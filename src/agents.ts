import fs from 'node:fs';
import path from 'node:path';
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

/** pi (earendil-works/pi-coding-agent): what pibox ran, unchanged. */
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

export const ADAPTERS: Record<AgentName, AgentAdapter> = { pi, claude };

export const adapterFor = (cfg: Config): AgentAdapter => ADAPTERS[cfg.agent];

/** The token variables every run gets, the agent's own included. */
export const tokenVariables = (plan: AgentPlan): string[] => [TOKEN_ENV, ...plan.tokenEnv];
