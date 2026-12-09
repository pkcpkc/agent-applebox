import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const tmp = (): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'applebox-test-')));

/** An environment without the developer's own pi, Claude Code, keys, Keychain or applebox defaults. */
export function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const home = tmp();
  return {
    APPLEBOX_HOME: path.join(home, 'applebox'),
    APPLEBOX_WORKTREES: path.join(home, 'worktrees'),
    PI_CODING_AGENT_DIR: path.join(home, 'agent'),
    CLAUDE_CONFIG_DIR: path.join(home, 'claude'),
    CODEX_HOME: path.join(home, 'codex'),
    XDG_CONFIG_HOME: path.join(home, 'xdg'),
    APPLEBOX_KEYCHAIN: 'off',
    HOME: home,
    PATH: process.env.PATH,
    ...extra,
  };
}

export function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/**
 * A stand-in for Apple's `container` CLI on PATH: it logs each call to `log` and answers from `state` (a folder of
 * flags and network files), so the container functions can be tested without the container service. Networks are
 * JSON files `net-<name>` in container 0.12+'s shape; `fake.net()` adds one.
 */
export function fakeContainer(): {
  dir: string;
  log: string;
  state: string;
  calls: () => string[];
  set: (flag: string, value?: string) => void;
  net: (name: string, opts?: { mode?: 'hostOnly' | 'nat'; subnet?: string; legacy?: boolean }) => void;
} {
  const dir = tmp();
  const log = path.join(dir, 'calls.log');
  const state = path.join(dir, 'state');
  fs.mkdirSync(state);
  write(
    path.join(dir, 'container'),
    `#!/bin/bash
echo "$*" >> "${log}"
S="${state}"
[ -f "$S/down" ] && { echo 'Error: interrupted: "XPC connection error: Connection invalid"' >&2; exit 1; }
case "$1 $2" in
  "--version "*) echo "container CLI version 0.11.0 (fake)" ;;
  "network inspect")
    [ -f "$S/net-$3" ] || { echo "Error: network $3 not found" >&2; exit 1; }
    printf '[%s]' "$(cat "$S/net-$3")" ;;
  "network list")
    first=1; printf '['
    for f in "$S"/net-*; do [ -f "$f" ] || continue; [ $first = 1 ] || printf ','; first=0; cat "$f"; done
    printf ']' ;;
  "network create")
    shift 2; mode=nat; subnet=192.168.65.0/24; label=""
    while [ $# -gt 1 ]; do
      case "$1" in --internal) mode=hostOnly ;; --subnet) subnet="$2"; shift ;; --label) label="$2"; shift ;; esac; shift
    done
    name="$1"
    [ -f "$S/net-$name" ] && { echo "Error: network $name exists" >&2; exit 1; }
    grep -qs "\\"ipv4Subnet\\":\\"$subnet\\"" "$S"/net-* && { echo "Error: subnet $subnet overlaps" >&2; exit 1; }
    gw="\${subnet%.0/24}.1"
    printf '{"id":"%s","configuration":{"name":"%s","mode":"%s","labels":{"%s":"%s"}},"status":{"ipv4Gateway":"%s","ipv4Subnet":"%s"}}' "$name" "$name" "$mode" "\${label%%=*}" "\${label#*=}" "$gw" "$subnet" > "$S/net-$name" ;;
  "network delete") rm -f "$S/net-$3" ;;
  "image inspect") t="\${3//[\\/:]/_}"; [ -f "$S/image-$t" ] || { echo "Error: image $3 not found" >&2; exit 1; } ; echo "[{}]" ;;
  "inspect "*)
    if [ -f "$S/legacy-inspect" ]; then echo "[{\\"networks\\":[{\\"ipv4Address\\":\\"192.168.99.7/24\\"}]}]"
    else echo "[{\\"status\\":{\\"networks\\":[{\\"ipv4Address\\":\\"192.168.99.8/24\\"}]}}]"; fi ;;
  "list "*) [ -f "$S/containers" ] && cat "$S/containers"; true ;;
  "delete "*) ;;
  "stop "*) ;;
  "build "*) echo "built" ;;
  *) echo "fake container: unexpected $*" >&2; exit 2 ;;
esac
`,
  );
  fs.chmodSync(path.join(dir, 'container'), 0o755);
  return {
    dir,
    log,
    state,
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []),
    // An image tag's / and : become _ (as the script does)
    set: (flag, value = '') => fs.writeFileSync(path.join(state, flag.replace(/[/:]/g, '_')), value),
    net: (name, opts = {}) => {
      const subnet = opts.subnet ?? '192.168.99.0/24';
      const conf = { name, mode: opts.mode ?? 'hostOnly', labels: {} };
      const status = { ipv4Gateway: subnet.replace(/\.0\/24$/, '.1'), ipv4Subnet: subnet };
      fs.writeFileSync(path.join(state, `net-${name}`), JSON.stringify(opts.legacy ? { config: conf, status } : { id: name, configuration: conf, status }));
    },
  };
}

/** Runs `fn` with `vars` set in process.env (the container functions read PATH from it), then restores them. */
export async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  for (const [k, v] of Object.entries(vars)) if (v === undefined) delete process.env[k];
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}
