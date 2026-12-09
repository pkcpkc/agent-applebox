# Usage

## Commands

| Command | What it does |
|---|---|
| `applebox [agent args]` | Runs the agent (pi or claude) in a box (the same as `applebox run`) |
| `applebox shell [cmd…]` | Opens bash (or runs a command) in a box; `pi` typed there works the same |
| `applebox up` | Keeps a box up; Ctrl-C stops it |
| `applebox attach [agent args]` | Runs the agent in the box that is up; `attach shell` gives bash |
| `applebox print` | Shows what a run would do |
| `applebox doctor` | Checks the service, networks, providers and keys, the pf anchor and the gate |
| `applebox allow <host…>` / `disallow` | Edits the allowlist; a running box picks the change up at once |
| `applebox allow --pending` | Goes through what was blocked, asking about each host |
| `applebox denied` | Lists what was blocked in the last 24 hours (`--all` for everything) |
| `applebox secret set\|rm <name>` | Stores or deletes a key in the Keychain |
| `applebox build [--no-cache]` | Builds the image now |
| `applebox init` | Writes a starter `applebox.yaml` |
| `applebox shim install\|remove [pi\|claude]` | Installs or removes `~/.applebox/bin/pi` (or `claude`), which runs it in a box, for apps and scripts that start it |
| `applebox create <repo> [--branch <ref>]` | Makes a box: worktree, branch, network, gate key, simulator ([Boxes and the gate](boxes-and-gate.md)) |
| `applebox boxes` | Lists the boxes |
| `applebox run <id>` / `--box <id> <command>` | Runs in a box (also `shell`, `up`, `attach`, `print`) |
| `applebox push <id> [--remote r] [--yes]` | Shows the box's commits and pushes its branch from the Mac |
| `applebox destroy <id> [--discard]` | Removes the box; its branch stays |
| `applebox firewall [--install\|--uninstall]` | Shows, installs or removes the pf anchor |
| `applebox gate setup [--load]` | Writes the gate's sshd config and LaunchAgent |

`-c <file>` picks a config instead of the nearest `applebox.yaml` (or `pibox.yaml`). `pibox` is the same command
with `agent: pi`.

```mermaid
flowchart LR
  t1["terminal 1: applebox up"] -->|starts| box["box + proxy"]
  t2["terminal 2: applebox attach"] -->|container exec| box
  t3["terminal 3: applebox attach shell"] -->|container exec| box
```

## applebox.yaml

Everything is optional. Files merge in this order: `~/.applebox/defaults.yaml`, then the files it `extends`, then the
nearest `applebox.yaml`. Later files win, and lists add up. `${VAR}` and `${VAR:-default}` read the environment.

| Key | Default | |
|---|---|---|
| `agent` | `pi` | `pi` or `claude` (Claude Code). `$APPLEBOX_AGENT` wins |
| `pi_version` / `claude_version` | `1.6.0` / `2.1.337` | The version the image installs |
| `dockerfile` | none | A normal Dockerfile. Start it with `ARG APPLEBOX_BASE` / `FROM ${APPLEBOX_BASE}` |
| `pi` | `host` | pi dirs, layered: `host` (your pi, without its keys), paths, or `none` |
| `claude` | `host` | Claude Code dirs, layered: `host` (`~/.claude`: CLAUDE.md, settings, skills, agents, commands; never credentials), paths, or `none` |
| `workdir` | `.`, `rw`, at its own path | `{ path, at, mode }`, or `false` for none |
| `outputs` | none | A read-write folder for results, listed when the run ends |
| `mounts` | none | `{ src, dst?, mode: ro\|rw }` |
| `sessions` | `project` | `project` (next to your pi's sessions), `isolated`, `ephemeral`, or a path |
| `llm` | your pi's providers | `<provider>: { secret, upstream }` |
| `services` | none | `<name>: { url, secret, export: { url, token } }`: a service on the Mac, its key swapped in |
| `egress` | `{ allow: [] }` | Allowlist entries, or `open` |
| `ports` | none | `"[addr:]hostPort:boxPort"` |
| `env` / `pass_env` | none | Variables set in the box / passed in by name (globs work) |
| `resources` | `{ memory: 4g, cpus: 4 }` | |
| `notice` | `true` | Tells the agent about the box: its paths, `outputs`, how to get a host allowed, the gate |
| `gate` | none | The Xcode gate for boxes: `{ port, sshd, command, shims, simulator: { clone } }` ([details](boxes-and-gate.md#the-gate)) |
| `git_guard` | `true` | Puts back execution-capable `.git/config` keys the box set |

## Keys

The box only ever sees the run token (`$APPLEBOX_TOKEN`; Claude Code gets it as `$ANTHROPIC_API_KEY`). For each pi
provider, the proxy takes the first key it finds:

1. `secret:` in the config: `keychain:<name>`, `env:NAME` or `cmd:<command>`
2. the Keychain item `applebox` / `<provider>`
3. `apiKey` in `models.json`
4. your pi's `auth.json`
5. `<PROVIDER>_API_KEY`

For Claude Code: `llm.anthropic.secret`, the Keychain item `applebox` / `anthropic`, then `$ANTHROPIC_API_KEY`. It must
be a Console API key, billed per token: a subscription login would have to live in the box. `llm.anthropic.upstream`
points the route at a gateway (LiteLLM, for example) instead of `https://api.anthropic.com`.

Keys stored by pibox (Keychain service `pibox`) are still found.

## Egress

| | `allow: [hosts]` (default `[]`) | `allow: ["*"]` | `egress: open` |
|---|---|---|---|
| HTTP(S) | listed hosts | any public name | everything |
| ssh, `git@`, DNS, raw TCP | no | no | yes |
| LAN, the Mac's services | only listed | no | yes |
| Logged, denials explained | yes | yes | no |
| Keys stay on the Mac | yes | yes | yes |

Allowlist entries can be `host`, `*.domain` (its subdomains only), `host:port` or `*`.

## Files

- **Project:** mounted read-write at its own path. `workdir: { mode: ro }` makes it read-only; then use `outputs`.
- **Outputs:** pi is told the folder's path, `$APPLEBOX_OUTPUTS` holds it, and the run ends with a list of new files.
- **Sessions:** with `project`, sessions land where your pi on the Mac looks, so `pi --resume` on the Mac sees them.
- **Git worktrees:** the main repository's `.git` is mounted too, so git works inside the box.
- **Git hooks:** `.git/hooks` is mounted read-only, and the git guard puts back execution-capable config keys after
  each run, so nothing the box writes makes git on the Mac run a program.

## Apps that embed pi

- **RPC:** `applebox run -- --mode rpc` passes stdin and stdout straight through.
- **Services:** `services:` gives pi your app's API through the proxy, with the app's token swapped in.
  `export` sets the URL and token variables in the box.
- **Per-run settings:** `${VAR}` in `applebox.yaml` takes values that change per run, e.g. `sessions: ${CHAT_DIR}`.
- **Example:** [examples/host-app](../examples/host-app).
