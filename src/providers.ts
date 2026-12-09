import fs from 'node:fs';
import path from 'node:path';
import { hostAgentDir, type Config } from './config.ts';
import { keychainLookup, resolvePiKey, resolveRef, type Secret } from './secrets.ts';

/**
 * pi's built-in providers that have one API base URL (from pi-ai 1.6's catalog) and their key variable. Providers with
 * several (openrouter's anthropic route, fireworks, opencode) or with OAuth only are proxied only with `upstream` set.
 */
export const BUILTIN: Record<string, { baseUrl: string; env?: string }> = {
  openai: { baseUrl: 'https://api.openai.com/v1', env: 'OPENAI_API_KEY' },
  anthropic: { baseUrl: 'https://api.anthropic.com', env: 'ANTHROPIC_API_KEY' },
  google: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', env: 'GEMINI_API_KEY' },
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1', env: 'OPENROUTER_API_KEY' },
  deepseek: { baseUrl: 'https://api.deepseek.com', env: 'DEEPSEEK_API_KEY' },
  mistral: { baseUrl: 'https://api.mistral.ai', env: 'MISTRAL_API_KEY' },
  groq: { baseUrl: 'https://api.groq.com/openai/v1', env: 'GROQ_API_KEY' },
  cerebras: { baseUrl: 'https://api.cerebras.ai/v1', env: 'CEREBRAS_API_KEY' },
  xai: { baseUrl: 'https://api.x.ai/v1', env: 'XAI_API_KEY' },
  together: { baseUrl: 'https://api.together.ai/v1', env: 'TOGETHER_API_KEY' },
  huggingface: { baseUrl: 'https://router.huggingface.co/v1', env: 'HF_TOKEN' },
  nvidia: { baseUrl: 'https://integrate.api.nvidia.com/v1', env: 'NVIDIA_API_KEY' },
  moonshotai: { baseUrl: 'https://api.moonshot.ai/v1', env: 'MOONSHOT_API_KEY' },
  zai: { baseUrl: 'https://api.z.ai/api/coding/paas/v4', env: 'ZAI_API_KEY' },
  'kimi-coding': { baseUrl: 'https://api.kimi.com/coding/v1', env: 'KIMI_API_KEY' },
  baseten: { baseUrl: 'https://inference.baseten.co/v1', env: 'BASETEN_API_KEY' },
  xiaomi: { baseUrl: 'https://api.xiaomimimo.com/v1', env: 'XIAOMI_API_KEY' },
};

/** The env var with the per-run token (pi's models.json reads it; services and scripts can use it too). */
export const TOKEN_ENV = 'APPLEBOX_TOKEN';

/** One route the proxy serves at /<kind>/<id>/: an LLM provider or a service on the Mac. */
export interface Upstream {
  kind: 'llm' | 'svc';
  id: string;
  provider: string;
  url: string;
  secret: Secret | null;
  /** Provider headers from models.json, resolved on the host and added by the proxy. */
  headers: Record<string, string>;
}

export const routePath = (u: Pick<Upstream, 'kind' | 'id'>): string => `/${u.kind}/${u.id}`;

export interface ProviderPlan {
  upstreams: Upstream[];
  /** models.json for the container: proxy URLs, the token instead of keys, no headers. */
  models: { providers: Record<string, Record<string, unknown>> };
  /** settings.json for the container: the layers' settings merged. */
  settings: Record<string, unknown>;
  /** The pi dirs whose files are copied in, in order (minus credentials). */
  sourceDirs: string[];
  warnings: string[];
}

type Json = Record<string, unknown>;

const readJson = (file: string): Json | null => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as Json;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`${file}: ${(err as Error).message}`);
  }
};

/**
 * Which providers the container gets, all through the proxy: those of the pi layers' models.json and the config's
 * `llm`; with a `host` layer and no `llm`, also whatever this Mac's pi could use with an API key. Plus the services.
 */
export function planProviders(cfg: Config, proxyBase: string, env: NodeJS.ProcessEnv = cfg.vars): ProviderPlan {
  const warnings: string[] = [];
  const models: Record<string, Json> = {};
  const settings: Json = {};
  for (const layer of cfg.pi) {
    Object.assign(models, (readJson(path.join(layer.dir, 'models.json'))?.providers ?? {}) as Record<string, Json>);
    Object.assign(settings, readJson(path.join(layer.dir, 'settings.json')) ?? {});
  }
  const hostAuth = (readJson(path.join(hostAgentDir(env), 'auth.json')) ?? {}) as Record<string, Json>;

  const ids = new Set<string>([...Object.keys(cfg.llm), ...Object.keys(models)]);
  if (Object.keys(cfg.llm).length === 0 && cfg.pi.some((l) => l.kind === 'host')) {
    // Defaults first: whatever pi on this Mac could use with an API key
    for (const [id, info] of Object.entries(BUILTIN)) if (info.env && env[info.env]) ids.add(id);
    for (const [id, a] of Object.entries(hostAuth)) if (a?.type === 'api_key') ids.add(id);
    if (typeof settings.defaultProvider === 'string') ids.add(settings.defaultProvider);
  }

  const upstreams: Upstream[] = [];
  const out: Record<string, Json> = {};
  for (const id of [...ids].sort()) {
    const src = models[id] ?? {};
    const conf = cfg.llm[id] ?? {};
    const url = conf.upstream ?? (src.baseUrl as string | undefined) ?? BUILTIN[id]?.baseUrl;
    if (!url) {
      warnings.push(`provider "${id}": no API URL known (set llm.${id}.upstream); it is left out`);
      continue;
    }
    const secret = findSecret(id, conf.secret, src, hostAuth, env);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((src.headers ?? {}) as Record<string, string>)) {
      const r = resolvePiKey(String(v), `models.json header ${k}`, env);
      if (r) headers[k] = r.value;
    }
    upstreams.push({ kind: 'llm', id, provider: id, url, secret, headers });

    const { apiKey: _k, headers: _h, oauth: _o, baseUrl: _b, models: srcModels, ...rest } = src;
    const entry: Json = { ...rest, baseUrl: `${proxyBase}/llm/${id}`, apiKey: `$${TOKEN_ENV}` };
    if (Array.isArray(srcModels)) {
      // A model with its own baseUrl gets its own route
      entry.models = srcModels.map((m: Json, n: number) => {
        if (typeof m.baseUrl !== 'string' || m.baseUrl === url) return { ...m, baseUrl: undefined };
        const routeId = `${id}~${n}`;
        upstreams.push({ kind: 'llm', id: routeId, provider: id, url: m.baseUrl, secret, headers });
        return { ...m, baseUrl: `${proxyBase}/llm/${routeId}`, headers: undefined };
      });
    }
    out[id] = JSON.parse(JSON.stringify(entry)) as Json;
  }
  if (!upstreams.length) warnings.push('no LLM provider: set an API key (e.g. OPENAI_API_KEY, or applebox secret set openai) or add llm: to applebox.yaml');
  upstreams.push(...serviceUpstreams(cfg, env));
  return { upstreams, models: { providers: out }, settings, sourceDirs: cfg.pi.map((l) => l.dir), warnings };
}

/** The config's services, each a /svc/<name> route with its key resolved on the host. */
export function serviceUpstreams(cfg: Config, env: NodeJS.ProcessEnv = cfg.vars): Upstream[] {
  return cfg.services.map((s) => ({ kind: 'svc', id: s.name, provider: s.name, url: s.url, secret: s.secret ? resolveRef(s.secret, env) : null, headers: {} }));
}

function findSecret(id: string, ref: string | undefined, src: Json, hostAuth: Record<string, Json>, env: NodeJS.ProcessEnv): Secret | null {
  if (ref) return resolveRef(ref, env);
  const kc = keychainLookup(id, env);
  if (kc) return kc;
  if (typeof src.apiKey === 'string') {
    const r = resolvePiKey(src.apiKey, 'models.json apiKey', env);
    if (r) return r;
  }
  const auth = hostAuth[id];
  if (auth?.type === 'api_key' && typeof auth.key === 'string') {
    const r = resolvePiKey(auth.key, 'host pi auth.json', env);
    if (r) return r;
  }
  const name = BUILTIN[id]?.env;
  if (name && env[name]) return { value: env[name]!, source: `env ${name}` };
  return null;
}

/** Files of a pi dir never copied into the container: credentials, MCP, host installs, sessions. */
const NEVER_COPY = new Set(['auth.json', 'models.json', 'mcp.json', 'models-store.json', 'trust.json', 'sessions', 'bin', 'install', 'settings.json']);

/** Writes the container's agent dir: the layers' files in order (skills, extensions, prompts, AGENTS.md…), then the plan. */
export function writeAgentDir(dir: string, plan: ProviderPlan): void {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const src of plan.sourceDirs) {
    if (!fs.existsSync(src)) continue;
    for (const entry of fs.readdirSync(src)) {
      if (NEVER_COPY.has(entry) || entry.startsWith('.')) continue;
      fs.cpSync(path.join(src, entry), path.join(dir, entry), { recursive: true, dereference: true, force: true });
    }
  }
  fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify(plan.models, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(plan.settings, null, 2) + '\n');
}
