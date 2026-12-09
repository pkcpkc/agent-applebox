import { spawn, type ChildProcess } from 'node:child_process';
import * as container from './container.ts';
import type { Upstream } from './providers.ts';

/**
 * What applebox needs from a box runtime. Apple `container` is the one there is; OpenShell or Docker Sandboxes would
 * each be one more of these, not a rewrite (see the plan's Phase 0b bake-off).
 */
export interface BoxBackend {
  name: string;
  /** The box's network: its own host-only one (`subnet` keeps the one it had), or the shared NAT one for `egress: open`. */
  create(id: string, opts: { open: boolean; subnet?: string }): Promise<container.NetworkInfo>;
  /** Starts a box with the arguments from runArgs; variables named in it come from `env`. */
  run(args: string[], env: NodeJS.ProcessEnv, stdio?: 'inherit' | 'pipe'): ChildProcess;
  /** A command in a running box. */
  exec(name: string, cwd: string, command: string[], tty: boolean): ChildProcess;
  /** Removes a box's containers (names starting with `prefix`) and, when given, its network. */
  destroy(prefix: string, network?: string): Promise<void>;
  /** Hands the real keys to the runtime. Apple `container` needs nothing: applebox's own proxy holds them. */
  setSecrets(upstreams: Upstream[]): Promise<void>;
}

export const execArgs = (name: string, cwd: string, command: string[], tty: boolean): string[] => ['exec', '-i', ...(tty ? ['-t'] : []), '-w', cwd, name, ...command];

export const appleContainer: BoxBackend = {
  name: 'apple-container',
  create: (id, opts) => (opts.open ? container.ensureOpenNetwork() : container.ensureBoxNetwork(id, opts.subnet)),
  run: (args, env, stdio = 'inherit') => container.spawnRun(args, env, stdio),
  exec: (name, cwd, command, tty) => spawn('container', execArgs(name, cwd, command, tty), { stdio: 'inherit' }),
  async destroy(prefix, network) {
    for (const c of await container.listContainers().catch(() => [] as string[])) if (c.startsWith(prefix)) await container.removeContainer(c);
    if (network) await deleteNetworkSoon(network);
  },
  setSecrets: async () => undefined,
};

/** Deletes a network, retrying a little: a `--rm` container can still be attached for a moment after it exits. */
export async function deleteNetworkSoon(name: string, tries = 10): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    await container.deleteNetwork(name);
    if (!(await container.inspectNetwork(name).catch(() => null))) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}
