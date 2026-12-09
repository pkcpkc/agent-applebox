import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { adapterFor } from './agents.ts';
import { isAllowed } from './allowlist.ts';
import { BoxError, boxConfig, createBox, destroyBox, isBoxId, listBoxes, mustReadBox, pendingCommits, pushBox, readBox, uncommitted, type BoxRecord } from './boxes.ts';
import { AGENTS, appleboxHome, CONFIG_FILE, ConfigError, loadConfig, type AgentName, type Config } from './config.ts';
import * as container from './container.ts';
import { readDenials } from './denials.ts';
import { addAllowEntries, removeAllowEntries } from './edit.ts';
import { anchorRules, firewallStatus, installSteps, PF_CONF, uninstallSteps, type FirewallSpec, type Step } from './firewall.ts';
import { GateError, gatePaths, setupGate } from './gate.ts';
import { dangerousNow } from './gitguard.ts';
import { DockerfileError } from './image.ts';
import { BUILTIN } from './providers.ts';
import { deleteSecret, SecretError, storeSecret } from './secrets.ts';
import { attachArgs, boxUpPath, ensureImage, isAlive, makePlan, PROXY_PORT, readUpFile, readUpState, runSandbox, TOKEN_VALUE, type Command } from './session.ts';

const HELP = `applebox: run a coding agent (pi, Claude Code, Codex or opencode) in an Apple container. Keys stay on the Mac, egress only to
allowlisted hosts, Xcode and the simulator only through a narrow SSH gate.

Usage: applebox [-c applebox.yaml] [--box <id>] <command>

  run [agent args]     Run the agent (the default command: \`applebox\`, \`applebox -p "hi"\`, \`applebox -- --continue\`)
  shell [cmd...]       A shell (or a command) in the same sandbox
  up                   Start a box and keep it up (Ctrl-C stops it); attach terminals to it
  attach [agent args]  The agent in the box that is up for this config; attach shell [cmd...] for a shell
  build [--no-cache]   Build the image now (run builds it when it changed)
  print                Show what run would do: image, routes, allowlist, the container command
  init                 Write a starter applebox.yaml here
  allow <host...>      Add hosts to the egress allowlist (a running sandbox picks it up at once)
  allow --pending      Go through what was blocked and allow it, one by one
  disallow <host...>   Remove hosts from the allowlist
  denied [--all]       What the proxy blocked (this config's sandboxes; last 24 h unless --all)
  secret set <name>    Store a key in the Keychain (service "applebox"), e.g. secret set anthropic
  secret rm <name>     Delete it
  doctor               Check the container service, networks, keys, the firewall and the gate
  shim install|remove [agent]  A \`pi\` (or \`claude\`, \`codex\`, \`opencode\`) command in ~/.applebox/bin that runs it in a box

Boxes: a worktree on its own branch, its own network, and (with gate:) its own gate key, simulator and DerivedData
  create <repo> [--branch <ref>]  Make a box from a repository (branch agent/<id>, from <ref> or HEAD)
  boxes                List the boxes
  run <id> [args]      Run the agent in a box (also: shell <id>, up <id>, attach <id>, or --box <id> before any command)
  push <id> [--remote <r>] [--yes]  Push the box's branch from the Mac, after showing its commits
  destroy <id> [--discard]  Remove the box (refused with uncommitted work unless --discard); its branch stays

Host setup (once per Mac)
  firewall [--install|--uninstall]  Show, install or remove the pf anchor (box networks reach only the proxy and the gate)
  gate setup [--load]  Write the gate's sshd config, host key and LaunchAgent (--load starts it)

Without an applebox.yaml: this folder (read-write, at its own path), this Mac's pi without its keys, no egress.`;

const COMMANDS = new Set(['run', 'shell', 'up', 'attach', 'build', 'print', 'init', 'allow', 'disallow', 'denied', 'secret', 'doctor', 'shim', 'create', 'boxes', 'destroy', 'push', 'firewall', 'gate', 'help']);

const bold = (s: string) => (process.stdout.isTTY ? `\x1b[1m${s}\x1b[0m` : s);
const dim = (s: string) => (process.stdout.isTTY ? `\x1b[2m${s}\x1b[0m` : s);

/** Takes `--flag value` out of args. */
function takeOption(args: string[], ...names: string[]): string | undefined {
  const i = args.findIndex((a) => names.includes(a));
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (!v) throw new ConfigError(`${args[i]} needs a value`);
  args.splice(i, 2);
  return v;
}

function takeFlag(args: string[], name: string): boolean {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
}

export async function main(argv: string[]): Promise<number> {
  let configFlag: string | undefined;
  let boxFlag: string | undefined;
  const args = [...argv];
  for (;;) {
    if (args[0] === '-c' || args[0] === '--config') {
      args.shift();
      configFlag = args.shift();
      if (!configFlag) throw new ConfigError('-c needs a path');
    } else if (args[0] === '-b' || args[0] === '--box') {
      args.shift();
      boxFlag = args.shift();
      if (!boxFlag) throw new ConfigError('--box needs a box id');
    } else break;
  }
  if (args[0] === '-h' || args[0] === '--help') args[0] = 'help';
  // `applebox`, `applebox -p "…"`, `applebox -- --continue`: all run the agent
  const cmd = args[0] && COMMANDS.has(args[0]) ? args.shift()! : 'run';
  // `applebox run <id>`: a box, when <id> is one
  if (!boxFlag && ['run', 'shell', 'up', 'attach'].includes(cmd) && isBoxId(args[0]) && readBox(args[0])) boxFlag = args.shift();
  if (args[0] === '--' && (cmd === 'run' || cmd === 'shell' || cmd === 'attach')) args.shift();
  const cwd = process.cwd();
  const box: BoxRecord | null = boxFlag ? mustReadBox(boxFlag) : null;
  const cfg = (): Config => (box ? boxConfig(box) : loadConfig(cwd, configFlag));

  switch (cmd) {
    case 'help':
      console.log(HELP);
      return 0;
    case 'run':
      return runSandbox(cfg(), { kind: 'agent', args }, box);
    case 'shell':
      return runSandbox(cfg(), { kind: 'shell', args }, box);
    case 'up':
      return runSandbox(cfg(), { kind: 'up' }, box);
    case 'attach':
      return attach(cfg(), box, args[0] === 'shell' ? { kind: 'shell', args: args.slice(args[1] === '--' ? 2 : 1) } : { kind: 'agent', args });
    case 'build': {
      const c = cfg();
      const plan = makePlan(c, { kind: 'agent', args: [] }, '0.0.0.0', 0, false);
      await ensureImage(c, plan.image, { force: true, noCache: args.includes('--no-cache') });
      console.log(plan.image.tag);
      return 0;
    }
    case 'print':
      return print(cfg(), box);
    case 'init':
      return init(cwd);
    case 'allow':
    case 'disallow': {
      if (cmd === 'allow' && args[0] === '--pending') return allowPending(cfg());
      if (!args.length) throw new ConfigError(`applebox ${cmd} <host...>`);
      const c = cfg();
      const changed = cmd === 'allow' ? addAllowEntries(c.configPath, args) : removeAllowEntries(c.configPath, args);
      console.log(changed.length ? `${cmd === 'allow' ? 'Allowed' : 'Removed'}: ${changed.join(', ')}  ${dim(`(${c.configPath})`)}` : 'Nothing to change');
      return 0;
    }
    case 'denied': {
      const c = cfg();
      const rows = readDenials(c.stateDir, args.includes('--all') ? 0 : Date.now() - 86_400_000);
      if (!rows.length) {
        console.log('Nothing blocked.');
        return 0;
      }
      for (const r of rows) console.log(`${r.entry.padEnd(40)} ${String(r.count).padStart(4)}×  ${dim(new Date(r.last).toLocaleString())}`);
      console.log(`\nAllow: applebox allow ${rows.map((r) => r.entry).join(' ')}`);
      return 0;
    }
    case 'secret': {
      const [sub, name] = args;
      if (!name || (sub !== 'set' && sub !== 'rm')) throw new ConfigError('applebox secret set|rm <name>');
      if (sub === 'set') {
        console.log(`Enter the key for "${name}" (hidden; it goes straight into the Keychain):`);
        return storeSecret(name) ? (console.log(`Stored as keychain:${name}`), 0) : 1;
      }
      return deleteSecret(name) ? (console.log('Deleted'), 0) : (console.log('No such item'), 1);
    }
    case 'doctor':
      return doctor(cfg);
    case 'shim':
      return shim(args[0], args[1]);
    case 'create': {
      const base = takeOption(args, '--branch', '-B');
      const repo = args[0];
      if (!repo) throw new ConfigError('applebox create <repo> [--branch <ref>]');
      const b = await createBox({ repo, ...(base ? { base } : {}), ...(configFlag ? { config: path.resolve(cwd, configFlag) } : {}) });
      console.log(`Box ${bold(b.id)}: ${b.worktree} on ${b.branch} (network ${b.network}, ${b.subnet})`);
      if (b.simulator) console.log(dim(`  simulator ${b.simulator}, DerivedData ${b.derived_data}`));
      if (b.gate_dir) console.log(dim(`  gate key ${b.gate_dir}/gate_key (in authorized_keys for agent-gate --box ${b.id})`));
      console.log(`Next: applebox run ${b.id}`);
      return 0;
    }
    case 'boxes':
      return boxes();
    case 'destroy': {
      const discard = takeFlag(args, '--discard');
      const id = args[0];
      if (!id) throw new ConfigError('applebox destroy <id> [--discard]');
      // Not through the box's config: its worktree may be gone, and destroy has to work then too
      const up = readUpFile(boxUpPath(mustReadBox(id).id));
      if (up && isAlive(up.pid)) throw new BoxError(`Box ${id} is running (${up.container}); stop it first`);
      await destroyBox(id, { discard });
      return 0;
    }
    case 'push':
      return push(args);
    case 'firewall':
      return firewall(args);
    case 'gate': {
      if (args[0] !== 'setup') throw new ConfigError('applebox gate setup [--load]');
      return gateSetup(cfg(), args.includes('--load'));
    }
  }
  return 2;
}

async function print(c: Config, box: BoxRecord | null): Promise<number> {
  const gateway = box?.gateway || (c.egressOpen ? ((await container.inspectNetwork(container.OPEN_NETWORK).catch(() => null))?.gateway ?? '<gateway>') : '<gateway>');
  const plan = makePlan(c, { kind: 'agent', args: [] }, gateway, c.egressOpen ? 0 : PROXY_PORT, true, { box });
  const built = await container.imageExists(plan.image.tag).catch(() => false);
  console.log(bold('Config '), c.sources.length ? c.sources.join(dim(' + ')) : dim('none: defaults'));
  console.log(bold('Name   '), c.name, dim(`(state ${c.stateDir})`));
  if (box) console.log(bold('Box    '), `${box.id} ${dim(`(${box.branch}, network ${box.network} ${box.subnet})`)}`);
  console.log(bold('Agent  '), `${c.agent} ${adapterFor(c).version(c)}`);
  console.log(bold('Image  '), plan.image.tag, built ? dim('(built)') : dim('(built on first run)'));
  const layers = (dirs: string[], what: string) => (dirs.length ? dirs.join(' + ') + dim(` (${what}; never credentials)`) : dim('none'));
  if (c.agent === 'pi') console.log(bold('pi     '), c.pi.length ? c.pi.map((l) => (l.kind === 'host' ? `host ${dim(`(${l.dir}, without its keys)`)}` : l.dir)).join(' + ') : dim('none'));
  else if (c.agent === 'claude') console.log(bold('claude '), layers(c.claude, 'settings, skills, agents, commands, CLAUDE.md'));
  else if (c.agent === 'codex') console.log(bold('codex  '), layers(c.codex, 'config.toml, AGENTS.md, prompts, skills, rules'));
  else console.log(bold('opencode'), layers(c.opencode, 'opencode.json, AGENTS.md, agents, commands, plugins, skills'));
  console.log(bold('\nFolders the box sees'));
  for (const b of plan.spec.binds) console.log(`  ${b.host}${b.at === b.host ? '' : ` → ${b.at}`}  ${dim(b.mode)}`);
  console.log(dim(`  working directory ${plan.spec.cwd}`));
  console.log(bold('\nRoutes'), dim('(the box gets proxy URLs and a per-run token, never these keys)'));
  for (const u of plan.agent.upstreams) console.log(`  /${u.kind}/${u.id}`.padEnd(22) + ` ${u.url.padEnd(44)} key: ${u.secret ? u.secret.source : dim('none')}`);
  for (const sv of c.services) {
    const parts = [sv.export.url ? `$${sv.export.url}` : '', sv.export.token ? `$${sv.export.token}=token` : ''].filter(Boolean);
    if (parts.length) console.log(dim(`    ${sv.name}: ${parts.join(', ')}`));
  }
  for (const w of plan.warnings) console.log(`  warning: ${w}`);
  for (const h of plan.hints) console.log(`  note: ${h}`);
  if (c.egressOpen) console.log(bold('\nEgress'), 'open: internet and DNS, not through the proxy', dim(`(network ${container.OPEN_NETWORK})`));
  else {
    console.log(bold('\nEgress allowlist'), c.allow.length ? '' : dim('empty: nothing outside reachable'));
    for (const a of c.allow) console.log(`  ${a}`);
  }
  if (plan.gate) console.log(bold('\nGate'), `${gateway}:${plan.gate.port} → sshd ${plan.gate.sshdHost}:${plan.gate.sshdPort}`, dim(`(shims: ${c.gate!.shims.join(', ')})`));
  if (c.ports.length) console.log(bold('\nPorts'));
  for (const p of c.ports) console.log(`  ${p.hostAddress}:${p.hostPort} → box :${p.containerPort}`);
  const tokens = new Set(Object.entries(plan.parentEnv).filter(([, v]) => v === TOKEN_VALUE).map(([k]) => k));
  const passed = Object.keys(plan.parentEnv).filter((k) => !tokens.has(k));
  console.log(bold('\nRun token in'), [...tokens].join(', '));
  if (passed.length) console.log(bold('Passed by name'), passed.join(', '));
  console.log(bold('\nContainer command'), dim('(names-only -e values come from the environment, never the command line)'));
  console.log('  container ' + plan.args.map((a) => (/^[\w./:=,@%+-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' '));
  return 0;
}

const TEMPLATE = (providers: string[]) => `# applebox: a coding agent in an Apple container. Every key is optional; defaults in the comments.
# extends: [../shared.yaml]   # other files first; ~/.applebox/defaults.yaml applies to every project
# name: my-agent              # default: this folder's name
# agent: pi                   # claude (Claude Code, a Console API key), codex (Codex CLI, OpenAI API key) or opencode
# pi_version: 1.6.0
# claude_version: 2.1.337
# codex_version: 0.175.0
# opencode_version: 1.19.6

# A normal Dockerfile for extra tools. Start it with:
#   ARG APPLEBOX_BASE
#   FROM \${APPLEBOX_BASE}
# dockerfile: ./Dockerfile

# Agent config layered into the box (host = this Mac's; never its keys or logins)
# pi: [host]                  # or ./pi, or [host, ./pi], or none
# claude: [host]              # ~/.claude: CLAUDE.md, settings, skills, agents, commands
# codex: [host]               # ~/.codex: config.toml (cleaned), AGENTS.md, prompts, skills, rules
# opencode: [host]            # ~/.config/opencode: opencode.json (cleaned), AGENTS.md, agents, commands, plugins

# workdir: .                  # read-write at its own path; { path: ., at: /work, mode: ro } or false
# outputs: ./applebox-out     # a folder for results; listed when the run ends
mounts: []
#  - { src: ~/refs, mode: ro }          # at the same path; dst: /refs to move it
# sessions: project           # next to this Mac's sessions (codex, opencode: in ~/.applebox); isolated | ephemeral | <path>

# The proxy adds the real key; the box only gets a per-run token.
# A key is looked up in: secret below, Keychain "applebox"/<provider>, models.json apiKey, pi's auth.json, <PROVIDER>_API_KEY.
llm:${providers.length ? '' : ' {}'}
${providers.map((p) => `  ${p}: {}                  # secret: keychain:${p} | env:NAME | cmd:<command>`).join('\n')}
#  omlx: { upstream: http://192.168.1.20:8000/v1, secret: keychain:omlx }

# services:                   # services on this Mac the box may call, key swapped in like the LLM keys
#   api: { url: http://127.0.0.1:3000, secret: env:API_TOKEN, export: { url: API_URL, token: API_TOKEN } }

egress:
  allow: []                   # e.g. registry.npmjs.org, pypi.org, files.pythonhosted.org, "*.github.com"
# egress: open                # no limit: internet and DNS (keys still stay on the Mac)

ports: []                     # "[hostAddress:]hostPort:containerPort", e.g. "5173:5173"
# env: { NODE_ENV: development }
# pass_env: [MY_VAR, "MYAPP_*"]
# resources: { memory: 4g, cpus: 4 }

# The Xcode gate, for boxes made with \`applebox create\` (needs \`applebox gate setup\` and agent-gate on this Mac)
# gate:
#   port: 2222                # the box reaches it on its gateway; pf allows it
#   sshd: 127.0.0.1:2222      # the gate's own sshd
#   command: /usr/local/libexec/agent-gate
#   shims: [xcodebuild, xcrun, adb, gradle-host]
#   simulator: { clone: "iPhone 17" }   # golden device, cloned per box
# git_guard: true             # put back execution-capable .git/config keys the box changed
`;

/** The agent (or a shell) in the box `applebox up` keeps running for this config. */
async function attach(c: Config, box: BoxRecord | null, cmd: Command): Promise<number> {
  const up = readUpState(c, box);
  if (!up || !isAlive(up.pid)) throw new ConfigError(`No box is up for ${box ? `box ${box.id}` : c.name}: start one with applebox up${box ? ` ${box.id}` : ''} (in another terminal)`);
  const tty = !!(process.stdin.isTTY && process.stdout.isTTY);
  const child = spawn('container', attachArgs(c, up, cmd, tty), { stdio: 'inherit' });
  return new Promise((resolve) => {
    child.on('error', (err) => {
      process.stderr.write(`applebox: ${err.message}\n`);
      resolve(127);
    });
    child.on('exit', (code, sig) => resolve(code ?? (sig ? 128 : 1)));
  });
}

async function allowPending(c: Config): Promise<number> {
  const pending = readDenials(c.stateDir, Date.now() - 7 * 86_400_000).filter((r) => {
    const i = r.entry.lastIndexOf(':');
    return !(i > 0 ? isAllowed(c.allow, r.entry.slice(0, i), Number(r.entry.slice(i + 1))) : isAllowed(c.allow, r.entry, 443));
  });
  if (!pending.length) {
    console.log('Nothing blocked that is not allowed by now.');
    return 0;
  }
  if (!process.stdin.isTTY) {
    for (const r of pending) console.log(r.entry);
    console.log(`\nAllow: applebox allow ${pending.map((r) => r.entry).join(' ')}`);
    return 0;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const yes: string[] = [];
  for (const r of pending) {
    const a = (await rl.question(`Allow ${bold(r.entry)}? ${dim(`blocked ${r.count}×, last ${new Date(r.last).toLocaleString()}`)} [y/N/q] `)).trim().toLowerCase();
    if (a === 'q') break;
    if (a === 'y' || a === 'yes') yes.push(r.entry);
  }
  rl.close();
  if (yes.length) console.log(`Allowed: ${addAllowEntries(c.configPath, yes).join(', ')}  ${dim(`(${c.configPath})`)}`);
  return 0;
}

const SHIM = (agent: AgentName, node: string, bin: string) => `#!/bin/bash
# applebox shim: \`${agent}\` runs in an applebox sandbox. APPLEBOX_DISABLE=1 runs the real ${agent} instead.
if [ -n "\${APPLEBOX_DISABLE:-}" ]; then
  self="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
  IFS=: read -ra dirs <<< "$PATH"
  for d in "\${dirs[@]}"; do [ "$d" != "$self" ] && [ -x "$d/${agent}" ] && exec "$d/${agent}" "$@"; done
  echo "applebox shim: no other ${agent} on PATH" >&2; exit 127
fi
APPLEBOX_AGENT=${agent} exec "${node}" "${bin}" run -- "$@"
`;

function shim(sub: string | undefined, agentArg: string | undefined): number {
  const agent = (agentArg ?? 'pi') as AgentName;
  if (!AGENTS.includes(agent)) throw new ConfigError(`applebox shim install|remove [${AGENTS.join('|')}]`);
  const dir = path.join(appleboxHome(), 'bin');
  const file = path.join(dir, agent);
  if (sub === 'remove') {
    fs.rmSync(file, { force: true });
    console.log(`Removed ${file}`);
    return 0;
  }
  if (sub !== 'install') throw new ConfigError(`applebox shim install|remove [${AGENTS.join('|')}]`);
  fs.mkdirSync(dir, { recursive: true });
  const bin = fs.realpathSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'applebox.js'));
  fs.writeFileSync(file, SHIM(agent, process.execPath, bin), { mode: 0o755 });
  console.log(`Wrote ${file}\nPoint an app that starts ${agent} at it, or put ${dir} first on PATH to box every ${agent}.`);
  return 0;
}

function init(cwd: string): number {
  const file = path.join(cwd, CONFIG_FILE);
  if (fs.existsSync(file)) {
    console.log(`${file} exists`);
    return 1;
  }
  const detected = Object.entries(BUILTIN).filter(([, b]) => b.env && process.env[b.env]).map(([id]) => id);
  fs.writeFileSync(file, TEMPLATE(detected));
  console.log(`Wrote ${file}${detected.length ? ` (providers from your environment: ${detected.join(', ')})` : ''}\nNext: applebox print, then applebox`);
  return 0;
}

function boxes(): number {
  const all = listBoxes();
  if (!all.length) {
    console.log('No boxes. Make one: applebox create <repo>');
    return 0;
  }
  for (const b of all) {
    // A running box could re-plant git config between the guard and git: no host-side git on it until it stops
    const up = readUpFile(boxUpPath(b.id));
    const running = !!up && isAlive(up.pid);
    let state = 'running';
    if (!running) {
      const dirty = uncommitted(b);
      let commits = 0;
      try {
        commits = pendingCommits(b).length;
      } catch {
        // the repository may have moved
      }
      state = dirty === null ? 'worktree missing' : `${commits} commit${commits === 1 ? '' : 's'}${dirty.length ? `, ${dirty.length} uncommitted` : ''}`;
    }
    console.log(`${bold(b.id)}  ${b.branch.padEnd(16)} ${state.padEnd(28)} ${dim(`${b.worktree}  ${b.subnet}${b.simulator ? `  sim ${b.simulator}` : ''}`)}`);
  }
  return 0;
}

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
  rl.close();
  return a === 'y' || a === 'yes';
}

async function push(args: string[]): Promise<number> {
  const remote = takeOption(args, '--remote') ?? 'origin';
  const yes = takeFlag(args, '--yes') || takeFlag(args, '-y');
  const id = args[0];
  if (!id) throw new ConfigError('applebox push <id> [--remote <name>] [--yes]');
  const box = mustReadBox(id);
  const up = readUpFile(boxUpPath(box.id));
  if (up && isAlive(up.pid)) throw new BoxError(`Box ${id} is running (${up.container}); stop it before pushing`);
  const commits = pendingCommits(box);
  if (!commits.length) {
    console.log(`Box ${id}: nothing to push (${box.branch} is at its base)`);
    return 0;
  }
  console.log(`${bold(box.branch)} → ${remote}: ${commits.length} commit${commits.length === 1 ? '' : 's'}`);
  for (const c of commits.slice(0, 30)) console.log(`  ${c}`);
  if (commits.length > 30) console.log(dim(`  … and ${commits.length - 30} more`));
  const dirty = uncommitted(box);
  if (dirty?.length) console.log(dim(`  (${dirty.length} uncommitted change${dirty.length === 1 ? '' : 's'} stay behind)`));
  if (!yes && !(await confirm('Push it?'))) {
    console.log(process.stdin.isTTY ? 'Not pushed.' : 'Not pushed: review the commits, then push with --yes');
    return 1;
  }
  const reverted = pushBox(box, remote);
  if (reverted.length) console.log(dim(`(put back git config the box changed: ${reverted.join(', ')})`));
  return 0;
}

const firewallSpec = (c: Config | null): FirewallSpec => ({ pool: container.subnetPool(), proxyPort: PROXY_PORT, gatePort: c?.gate?.port ?? 2222 });

async function runSteps(steps: Step[]): Promise<number> {
  console.log('This runs, with sudo:');
  for (const s of steps) console.log(`  ${s.argv.join(' ')}  ${dim(`# ${s.title}`)}`);
  if (!(await confirm('Go on?'))) return 1;
  for (const s of steps) {
    const r = spawnSync(s.argv[0]!, s.argv.slice(1), { input: s.stdin, stdio: [s.stdin === undefined ? 'inherit' : 'pipe', 'ignore', 'inherit'] });
    if (r.status !== 0) {
      console.log(`Failed: ${s.argv.join(' ')}`);
      return 1;
    }
  }
  return 0;
}

async function firewall(args: string[]): Promise<number> {
  let c: Config | null = null;
  try {
    c = loadConfig(process.cwd());
  } catch {
    // the defaults are fine for the anchor
  }
  const spec = firewallSpec(c);
  const pfConf = fs.existsSync(PF_CONF) ? fs.readFileSync(PF_CONF, 'utf8') : '';
  if (args.includes('--install')) return runSteps(installSteps(spec, pfConf));
  if (args.includes('--uninstall')) return runSteps(uninstallSteps(pfConf));
  const st = firewallStatus(spec);
  console.log(bold('pf anchor'), `${st.anchorFile}${st.inPfConf ? '' : ', not in /etc/pf.conf'}`, dim('(install: applebox firewall --install)'));
  console.log();
  console.log(anchorRules(spec));
  return 0;
}

function gateSetup(c: Config, load: boolean): number {
  if (!c.gate) throw new ConfigError('No gate: in the config (add gate: {} to ~/.applebox/defaults.yaml or applebox.yaml)');
  const s = setupGate(c.gate, appleboxHome());
  console.log(`Wrote ${s.paths.sshdConfig}, ${s.paths.plist}${dim(` (host key ${s.paths.hostKey})`)}`);
  if (!fs.existsSync(c.gate.command)) console.log(`note: ${c.gate.command} is not there yet: install agent-gate (its own repository) before boxes use the gate`);
  if (!load) {
    console.log(`Start it:\n${s.load.map((a) => `  ${a.join(' ')}`).join('\n')}`);
    return 0;
  }
  for (const [i, argv] of s.load.entries()) {
    const r = spawnSync(argv[0]!, argv.slice(1), { stdio: i === 0 ? 'ignore' : 'inherit' });
    if (i > 0 && r.status !== 0) return 1;
  }
  console.log(`Loaded ${s.paths.plist}`);
  return 0;
}

const tcpOpen = (host: string, port: number, timeoutMs = 1000): Promise<boolean> =>
  new Promise((resolve) => {
    const s = net.connect(port, host);
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });

async function doctor(cfg: () => Config): Promise<number> {
  let bad = 0;
  const ok = (m: string) => console.log(`  ok    ${m}`);
  const fail = (m: string) => (bad++, console.log(`  FAIL  ${m}`));
  const warn = (m: string) => console.log(`  warn  ${m}`);
  try {
    ok(await container.version());
  } catch (e) {
    fail((e as Error).message);
    return 1;
  }
  let c: Config;
  try {
    c = cfg();
    ok(c.configExists ? `config ${c.configPath}` : 'no applebox.yaml: defaults');
    ok(`agent ${c.agent} ${adapterFor(c).version(c)}`);
  } catch (e) {
    fail((e as Error).message);
    return 1;
  }
  try {
    if (c.egressOpen) {
      const n = await container.ensureOpenNetwork();
      ok(`network "${container.OPEN_NETWORK}" is NAT, for egress: open (host ${n.gateway}, ${n.subnet})`);
    } else {
      const nets = await container.listNetworks();
      ok(`box networks: one per box, host-only, from ${container.subnetPool()}.0.0/16 (proxy on :${PROXY_PORT})`);
      const ids = new Set(listBoxes().map((b) => b.id));
      const running = await container.listContainers().catch(() => [] as string[]);
      for (const n of nets) {
        if (!n.name.startsWith(container.NETWORK_PREFIX) || n.name === container.OPEN_NETWORK) continue;
        const id = n.name.slice(container.NETWORK_PREFIX.length);
        if (ids.has(id) || running.some((r) => r.startsWith(`applebox-${id}-`) || r.endsWith(`-${id}`))) continue;
        if (!n.hostOnly) fail(`network "${n.name}" is not host-only (container network delete ${n.name})`);
        else warn(`network "${n.name}" belongs to no box or run: container network delete ${n.name}`);
      }
    }
  } catch (e) {
    fail((e as Error).message);
  }
  try {
    const p = adapterFor(c).plan(c, 'http://proxy', c.workdir?.at ?? '/tmp', '/nonexistent');
    for (const u of p.upstreams) (u.secret ? ok : warn)(`${u.id}: ${u.url} key ${u.secret ? `from ${u.secret.source}` : 'none (fine for a local server)'}`);
    for (const w of p.warnings) warn(w);
  } catch (e) {
    fail((e as Error).message);
  }
  try {
    const plan = makePlan(c, { kind: 'agent', args: [] }, '0.0.0.0', 0, false);
    (await container.imageExists(plan.image.tag)) ? ok(`image ${plan.image.tag}`) : warn(`image ${plan.image.tag} not built yet (run builds it)`);
  } catch (e) {
    fail((e as Error).message);
  }
  if (!c.egressOpen) {
    const st = firewallStatus(firewallSpec(c));
    if (st.anchorFile === 'current' && st.inPfConf) ok('pf anchor installed (whether pf has it loaded: sudo pfctl -a applebox -sr)');
    else warn(`pf anchor ${st.anchorFile}${st.inPfConf ? '' : ', not in /etc/pf.conf'}: without it a box may reach services listening on all of this Mac's interfaces (applebox firewall --install)`);
  }
  if (c.workdir?.mode === 'rw' && c.gitGuard) {
    const keys = dangerousNow(c.workdir.host);
    if (keys.length) warn(`.git/config runs programs on this Mac: ${keys.map((k) => k.key).join(', ')} (fine if you set them; boxes may not)`);
  }
  if (c.gate) await doctorGate(c, ok, warn, fail);
  return bad ? 1 : 0;
}

async function doctorGate(c: Config, ok: (m: string) => void, warn: (m: string) => void, fail: (m: string) => void): Promise<void> {
  const g = c.gate!;
  const p = gatePaths(appleboxHome());
  if (!fs.existsSync(`${p.hostKey}.pub`) || !fs.existsSync(p.sshdConfig)) return void fail('the gate is not set up: applebox gate setup');
  ok(`gate sshd config ${p.sshdConfig}`);
  (await tcpOpen(g.sshdHost, g.sshdPort)) ? ok(`gate sshd listens on ${g.sshdHost}:${g.sshdPort}`) : fail(`no gate sshd on ${g.sshdHost}:${g.sshdPort}: applebox gate setup --load (log: ${p.log})`);
  fs.existsSync(g.command) ? ok(`gate command ${g.command}`) : fail(`no gate command at ${g.command}: install agent-gate`);
  const srt = spawnSync('srt', ['--version'], { encoding: 'utf8' });
  srt.status === 0 ? ok(`srt ${srt.stdout.trim()}`) : warn('srt (anthropics/sandbox-runtime) not on PATH: agent-gate runs every command under it');
  if (g.simulator) {
    const r = spawnSync('xcrun', ['simctl', 'list', 'devices', '--json'], { encoding: 'utf8' });
    if (r.status !== 0) return void fail('xcrun simctl does not run: install Xcode and its command line tools');
    const devices = Object.values((JSON.parse(r.stdout) as { devices: Record<string, { name: string; udid: string; isAvailable?: boolean }[]> }).devices).flat();
    const golden = devices.find((d) => d.name === g.simulator!.clone || d.udid === g.simulator!.clone);
    golden ? ok(`golden simulator ${golden.name} (${golden.udid})`) : fail(`no simulator "${g.simulator.clone}" (xcrun simctl list devices; make it in Xcode)`);
  }
  for (const b of listBoxes()) {
    if (!fs.existsSync(b.worktree)) warn(`box ${b.id}: its worktree ${b.worktree} is gone (applebox destroy ${b.id} --discard)`);
  }
}

export function reportError(err: unknown): number {
  if (err instanceof ConfigError || err instanceof SecretError || err instanceof DockerfileError || err instanceof container.ContainerError || err instanceof BoxError || err instanceof GateError) {
    process.stderr.write(`applebox: ${err.message}\n`);
    return 1;
  }
  process.stderr.write(`applebox: ${(err as Error)?.stack ?? String(err)}\n`);
  return 1;
}
