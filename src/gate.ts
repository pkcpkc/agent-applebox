import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GateConfig, GateShim } from './config.ts';
import { IN } from './container.ts';

/**
 * The SSH gate: each box gets an ed25519 key that may run one program on the Mac, `agent-gate --box <id>`, through a
 * dedicated sshd on loopback. applebox relays the box's gateway:<gate port> to that sshd for the box's own address only.
 * agent-gate itself (the allowlist, path confinement, srt) lives in its own repository.
 */

/** The name the shims check the gate's host key under (the gateway address differs per box). */
export const HOST_KEY_ALIAS = 'agent-gate';
export const LAUNCHD_LABEL = 'dev.applebox.gate';

/** Where a shim's command runs on the Mac: `gradle-host` asks the gate for gradle. */
export const SHIM_REMOTE: Record<GateShim, string> = { xcodebuild: 'xcodebuild', xcrun: 'xcrun', adb: 'adb', 'gradle-host': 'gradle' };

export class GateError extends Error {}

export interface GatePaths {
  dir: string;
  hostKey: string;
  authorizedKeys: string;
  sshdConfig: string;
  pidFile: string;
  log: string;
  plist: string;
}

export function gatePaths(home: string, env: NodeJS.ProcessEnv = process.env): GatePaths {
  const dir = path.join(home, 'gate');
  return {
    dir,
    hostKey: path.join(dir, 'ssh_host_ed25519_key'),
    authorizedKeys: path.join(dir, 'authorized_keys'),
    sshdConfig: path.join(dir, 'sshd_config'),
    pidFile: path.join(dir, 'sshd.pid'),
    log: path.join(dir, 'sshd.log'),
    plist: path.join(env.HOME || os.homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`),
  };
}

function keygen(file: string, comment: string): void {
  try {
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', comment, '-f', file], { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (err) {
    throw new GateError(`ssh-keygen failed: ${((err as { stderr?: Buffer }).stderr?.toString() || (err as Error).message).trim()}`);
  }
}

/**
 * The gate's sshd: loopback only, keys only, no TTY, no forwarding, no user environment. It runs as the developer's
 * user (the simulator and Xcode need that session), so it may only log that user in.
 */
export function sshdConfig(gate: GateConfig, p: GatePaths, user: string): string {
  return `# applebox gate sshd: written by \`applebox gate setup\`
Port ${gate.sshdPort}
ListenAddress ${gate.sshdHost}
HostKey ${p.hostKey}
PidFile ${p.pidFile}
AuthorizedKeysFile ${p.authorizedKeys}
AllowUsers ${user}
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
PermitRootLogin no
PermitTTY no
PermitUserEnvironment no
PermitUserRC no
PermitTunnel no
AllowTcpForwarding no
AllowAgentForwarding no
AllowStreamLocalForwarding no
X11Forwarding no
GatewayPorts no
StrictModes yes
MaxSessions 4
LogLevel VERBOSE
`;
}

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A LaunchAgent (the user's session, not a root daemon) that keeps the gate's sshd running. */
export function launchdPlist(p: GatePaths): string {
  const args = ['/usr/sbin/sshd', '-D', '-e', '-f', p.sshdConfig].map((a) => `    <string>${xml(a)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardErrorPath</key>
  <string>${xml(p.log)}</string>
</dict>
</plist>
`;
}

export interface GateSetup {
  paths: GatePaths;
  /** What to run to start it (or what `--load` runs). */
  load: string[][];
}

/** Writes the gate's host key, sshd_config, an empty authorized_keys and the LaunchAgent. Keeps an existing host key. */
export function setupGate(gate: GateConfig, home: string, env: NodeJS.ProcessEnv = process.env): GateSetup {
  const p = gatePaths(home, env);
  fs.mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(p.hostKey)) keygen(p.hostKey, 'applebox-gate-host');
  if (!fs.existsSync(p.authorizedKeys)) fs.writeFileSync(p.authorizedKeys, '', { mode: 0o600 });
  fs.writeFileSync(p.sshdConfig, sshdConfig(gate, p, os.userInfo().username));
  fs.mkdirSync(path.dirname(p.plist), { recursive: true });
  fs.writeFileSync(p.plist, launchdPlist(p));
  const uid = os.userInfo().uid;
  return {
    paths: p,
    load: [
      ['launchctl', 'bootout', `gui/${uid}/${LAUNCHD_LABEL}`],
      ['launchctl', 'bootstrap', `gui/${uid}`, p.plist],
    ],
  };
}

/** The authorized_keys line of a box: its key may run agent-gate for its own id and nothing else. */
export function authorizedLine(command: string, id: string, publicKey: string): string {
  if (!/^[a-z0-9]+$/.test(id)) throw new GateError(`Bad box id: ${id}`);
  if (/["\\\n]/.test(command)) throw new GateError(`The gate command may not hold quotes, backslashes or newlines: ${command}`);
  const [type, key] = publicKey.trim().split(/\s+/);
  if (!type || !key) throw new GateError('Not an SSH public key');
  return `restrict,command="${command} --box ${id}" ${type} ${key} applebox-${id}`;
}

const lineIsFor = (line: string, id: string) => line.trim().endsWith(` applebox-${id}`);

export function addAuthorizedKey(file: string, line: string, id: string): void {
  const kept = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((l) => l && !lineIsFor(l, id)) : [];
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, [...kept, line].join('\n') + '\n', { mode: 0o600 });
}

export function removeAuthorizedKey(file: string, id: string): boolean {
  if (!fs.existsSync(file)) return false;
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const kept = lines.filter((l) => !lineIsFor(l, id));
  if (kept.length === lines.length) return false;
  fs.writeFileSync(file, kept.length ? kept.join('\n') + '\n' : '', { mode: 0o600 });
  return true;
}

/**
 * A shim in the box: quotes every argument for the remote side (agent-gate splits it as shell words, never through a
 * shell), and runs it through the gate. The key is copied to /tmp first: ssh refuses a key file another uid owns,
 * and the mounted one is owned by the Mac's user.
 */
export function shimScript(remote: string | null): string {
  const first = remote === null ? '' : `q ${remote}; `;
  return `#!/bin/bash
# applebox gate shim: runs ${remote ?? 'agent-gate'} on the Mac through agent-gate. \`agent-gate --list\` shows what it allows.
set -euo pipefail
: "\${APPLEBOX_GATE:?not in an applebox box with a gate}"
dir=/tmp/.applebox-gate
if [ ! -f "$dir/key" ]; then
  mkdir -p -m 700 "$dir"
  cp ${IN.gate}/gate_key "$dir/key"
  chmod 600 "$dir/key"
fi
q() { local s=\${1//\\'/\\'\\\\\\'\\'}; printf "'%s' " "$s"; }
line=$(${first}for a in "$@"; do q "$a"; done)
exec ssh -q -T -i "$dir/key" -p "\${APPLEBOX_GATE##*:}" \\
  -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o HostKeyAlias=${HOST_KEY_ALIAS} \\
  -o UserKnownHostsFile=${IN.gate}/known_hosts -o LogLevel=ERROR \\
  "\${APPLEBOX_GATE_USER}@\${APPLEBOX_GATE%:*}" "$line"
`;
}

/** A box's gate folder: its key, the gate's host key as known_hosts, and the shims (mounted read-only). */
export function writeBoxGate(dir: string, id: string, gate: GateConfig, home: string, env: NodeJS.ProcessEnv = process.env): { publicKey: string } {
  const p = gatePaths(home, env);
  if (!fs.existsSync(`${p.hostKey}.pub`)) throw new GateError('The gate is not set up on this Mac: applebox gate setup');
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true, mode: 0o700 });
  const key = path.join(dir, 'gate_key');
  if (!fs.existsSync(key)) keygen(key, `applebox-${id}`);
  const [type, hostKey] = fs.readFileSync(`${p.hostKey}.pub`, 'utf8').trim().split(/\s+/);
  fs.writeFileSync(path.join(dir, 'known_hosts'), `${HOST_KEY_ALIAS} ${type} ${hostKey}\n`);
  for (const shim of gate.shims) fs.writeFileSync(path.join(dir, 'bin', shim), shimScript(SHIM_REMOTE[shim]), { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'bin', 'agent-gate'), shimScript(null), { mode: 0o755 });
  return { publicKey: fs.readFileSync(`${key}.pub`, 'utf8') };
}
