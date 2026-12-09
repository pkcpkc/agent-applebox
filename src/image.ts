import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { adapterFor } from './agents.ts';
import type { Config } from './config.ts';

export const BASE_STAGE = 'applebox';
export const NODE_IMAGE = 'docker.io/library/node:24-bookworm-slim';

/**
 * Runs before the command: waits for the host proxy (it binds once the container is on the network), so a `pi -p` that
 * calls the model at once does not race it.
 */
export const ENTRY_SCRIPT = `#!/bin/bash
wait_tcp() {
  local h="\${1%:*}" p="\${1##*:}"
  for _ in $(seq 150); do (exec 3<>"/dev/tcp/$h/$p") 2>/dev/null && return 0; sleep 0.1; done
  return 1
}
[ -n "$APPLEBOX_PROXY_ADDR" ] && wait_tcp "$APPLEBOX_PROXY_ADDR"
exec "$@"
`;

/** The agent an image is for: its name and version (the label), the lines that install it, its command. */
export interface AgentImage {
  name: string;
  version: string;
  install: string;
}

export const agentImage = (cfg: Config): AgentImage => {
  const a = adapterFor(cfg);
  return { name: a.name, version: a.version(cfg), install: a.install(cfg) };
};

/**
 * The stage every applebox image is built on: node, the agent, the tools its built-in tools call, the OpenSSH client
 * (for the gate shims), and the entry script.
 */
export function baseStage(agent: AgentImage): string {
  const entry = Buffer.from(ENTRY_SCRIPT).toString('base64');
  return `# applebox base: node + ${agent.name} ${agent.version}
FROM ${NODE_IMAGE} AS ${BASE_STAGE}
RUN apt-get update \\
 && apt-get install -y --no-install-recommends bash ca-certificates git ripgrep fd-find curl openssh-client \\
 && ln -s /usr/bin/fdfind /usr/local/bin/fd \\
 && rm -rf /var/lib/apt/lists/*
${agent.install}
RUN echo ${entry} | base64 -d > /usr/local/bin/applebox-entry && chmod 755 /usr/local/bin/applebox-entry \\
 && mkdir -p /work /applebox && chown node:node /work /applebox
ENV HOME=/tmp
USER node
WORKDIR /work
ENTRYPOINT ["/usr/local/bin/applebox-entry"]
CMD ["${agent.name}"]
`;
}

/** `${APPLEBOX_BASE}`, and pibox's `${PIBOX_BASE}`. */
const BASE_REF = /\$\{(?:APPLEBOX|PIBOX)_BASE\}|\$(?:APPLEBOX|PIBOX)_BASE\b/g;
const HAS_BASE_REF = /\$\{(?:APPLEBOX|PIBOX)_BASE\}|\$(?:APPLEBOX|PIBOX)_BASE\b/;

export class DockerfileError extends Error {}

/**
 * The user's Dockerfile on top of the base stage: its `ARG APPLEBOX_BASE` lines go (the base is a stage of this build,
 * not a pulled image) and `${APPLEBOX_BASE}` becomes that stage. Its last stage must start from the base, or the agent
 * is missing. `PIBOX_BASE` works the same.
 */
export function composeDockerfile(agent: AgentImage, user: string | null): string {
  const base = baseStage(agent);
  if (user === null) return base;
  const froms = [...user.matchAll(/^\s*FROM\s+(\S+)/gim)].map((m) => m[1]!);
  if (froms.length === 0) throw new DockerfileError('The Dockerfile has no FROM');
  const stages = new Set([...user.matchAll(/^\s*FROM\s+\S+\s+AS\s+(\S+)/gim)].map((m) => m[1]!.toLowerCase()));
  const last = froms[froms.length - 1]!;
  const lastIsBase = HAS_BASE_REF.test(last) || last.toLowerCase() === BASE_STAGE || stages.has(last.toLowerCase());
  if (!lastIsBase) throw new DockerfileError(`The Dockerfile's last stage starts FROM ${last}: start it FROM \${APPLEBOX_BASE} (with ARG APPLEBOX_BASE above), so the agent is in the image`);
  const body = user.replace(/^\s*ARG\s+(?:APPLEBOX|PIBOX)_BASE\b.*$/gim, '').replace(BASE_REF, BASE_STAGE);
  return `${base}\n# ---- user Dockerfile ----\n${body.trimStart()}`;
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.applebox', '.pibox', '.venv', '__pycache__']);

/**
 * The context paths the Dockerfile copies from (COPY/ADD without --from, relative to the context); null when one is a
 * glob, a URL or the whole context, which then counts in full.
 */
export function copySources(dockerfile: string): string[] | null {
  const joined = dockerfile.replace(/\\\r?\n/g, ' ');
  const sources: string[] = [];
  for (const m of joined.matchAll(/^\s*(COPY|ADD)\s+(.+)$/gim)) {
    const rest = m[2]!.trim();
    if (/--from[= ]/i.test(rest)) continue;
    let parts: string[];
    if (rest.includes('[')) {
      try {
        parts = JSON.parse(rest.slice(rest.indexOf('['))) as string[];
      } catch {
        return null;
      }
    } else parts = rest.split(/\s+/).filter((t) => !t.startsWith('--'));
    for (const src of parts.slice(0, -1)) {
      if (/[*?[]|:\/\//.test(src) || /^\.?\/?$/.test(src)) return null;
      sources.push(src);
    }
  }
  return sources;
}

/** Size and mtime of the files under `paths` of the context (a change rebuilds); capped so a huge folder stays quick. */
export function contextFingerprint(dir: string, paths: string[] | null, limit = 20_000): string {
  const hash = crypto.createHash('sha256');
  let n = 0;
  const visit = (p: string) => {
    if (n++ > limit) return;
    const st = fs.statSync(p, { throwIfNoEntry: false });
    if (!st) return void hash.update(`${path.relative(dir, p)}\0missing\n`);
    if (st.isDirectory()) {
      for (const e of fs.readdirSync(p).sort()) if (!SKIP_DIRS.has(e)) visit(path.join(p, e));
    } else if (st.isFile()) hash.update(`${path.relative(dir, p)}\0${st.size}\0${st.mtimeMs}\n`);
  };
  for (const p of paths ?? ['.']) visit(path.resolve(dir, p));
  return hash.digest('hex');
}

export interface ImagePlan {
  tag: string;
  dockerfile: string;
  /** The build context: the Dockerfile's folder, or an empty one. */
  context: string;
}

export function planImage(cfg: Config): ImagePlan {
  const user = cfg.dockerfile ? fs.readFileSync(cfg.dockerfile, 'utf8') : null;
  const agent = agentImage(cfg);
  const dockerfile = composeDockerfile(agent, user);
  const context = cfg.dockerfile ? path.dirname(cfg.dockerfile) : path.join(cfg.stateDir, 'empty-context');
  const h = crypto.createHash('sha256').update(dockerfile);
  if (user !== null) h.update(contextFingerprint(context, copySources(user)));
  const digest = h.digest('hex').slice(0, 12);
  const tag = cfg.dockerfile ? `applebox/${cfg.name}:${digest}` : `applebox/base:${agent.name}-${agent.version}-${digest}`;
  return { tag, dockerfile, context };
}
