# Boxes and the gate

A **box** is what an agent gets for one task when nobody watches it: a git worktree on its own branch, its own
network, and with `gate:` its own SSH key, simulator and DerivedData. The agent edits the worktree in the box; Xcode
on the Mac builds the same files (same absolute path, no copy) through the gate.

## Lifecycle

```sh
applebox create ~/src/app [--branch main]   # → box 7f3a9c: worktree on agent/7f3a9c
applebox run 7f3a9c -- --dangerously-skip-permissions   # the agent in the box (also: shell, up, attach)
applebox boxes                              # id, branch, commits, uncommitted changes
applebox push 7f3a9c                        # shows the commits, asks, pushes from the Mac
applebox destroy 7f3a9c [--discard]         # refused while there is uncommitted work
```

| Step | `create` | `destroy` |
|---|---|---|
| Worktree | `git worktree add -b agent/<id>` in `~/.applebox-worktrees/<id>` (`$APPLEBOX_WORKTREES`) | `git worktree remove`; **the branch stays** |
| Network | `applebox-<id>`, host-only, its own `/24` from `10.213.0.0/16` | deleted, with the box's containers |
| Gate key | ed25519 key, added to the gate's `authorized_keys` as `restrict,command="agent-gate --box <id>"` | removed |
| Simulator | `xcrun simctl clone <golden> applebox-<id>` | `xcrun simctl delete` |
| DerivedData | `~/Library/Developer/Xcode/DerivedData/applebox-<id>` | deleted |
| Record | `~/.applebox/boxes/<id>.json`: worktree, simulator UDID, DerivedData, network (agent-gate reads it) | deleted |

A failed `create` undoes the steps it already did. Worktrees live outside `~/.applebox` on purpose: agent-gate's
`srt` profile denies reads in `~/.applebox` (keys, records), and builds must read the worktree.

The box's config is the worktree's own `applebox.yaml` (commit it to the repository), or the one given with
`-c` at `create`. `~/.applebox/defaults.yaml` is a good place for the Mac's `gate:` settings.

### Git, safely

- The worktree's `.git` file points at the main repository's `.git`, which is mounted at its own path, so the agent
  can commit. `.git/hooks` is mounted **read-only** on top, so it cannot plant a hook.
- **git guard:** execution-capable keys in `.git/config` and `config.worktree` (`core.hooksPath`, `core.fsmonitor`,
  `core.sshCommand`, filter/diff/merge drivers, `include.path`, aliases, credential helpers, `url.*.insteadOf`…)
  are snapshotted at `create` and put back after every run and before `push`/`destroy`. Other changes stay.
  This also applies to plain runs in a repository (`git_guard: false` turns it off).
- Host-side git (`push`, `destroy`, `boxes`) puts the guarded config back first (`git status` alone would run a
  filter driver the box defined), skips submodules, runs with `-c core.hooksPath=/dev/null -c core.fsmonitor=false`,
  and does not touch a box while it runs.
- There is no GitHub token in the box: `applebox push` pushes from the Mac, after you have seen the commits.

## The firewall

Without a firewall, a box can probably reach any service on the Mac that listens on all interfaces (unverified).
`applebox firewall` shows a pf anchor, and `--install` installs it with sudo (it shows each step first):

- box networks (`10.213.0.0/16`) may reach the 254 gateway addresses (`10.213.<n>.1`) on the proxy port (`47100`)
  and the gate port (`2222`), and nothing else: not other host ports, not other boxes, not the LAN
- `/etc/pf.anchors/applebox`, plus two lines in `/etc/pf.conf`; `--uninstall` removes both
- `applebox doctor` checks the files; whether pf has the anchor loaded needs `sudo pfctl -a applebox -sr`

Because every box has its own gateway address, one fixed proxy port serves them all, which is what lets the anchor
be static. `$APPLEBOX_SUBNET_POOL` (two octets) moves the block; reinstall the anchor after changing it.

## The gate

The gate lets a box run a short list of commands on the Mac, under the developer's user (the simulator and Xcode
need that session), and nothing else.

```
box: xcodebuild test -scheme App
  └─ shim: ssh -i <box key> -p 2222 <you>@<gateway> 'xcodebuild' 'test' '-scheme' 'App'
       └─ applebox relay on <gateway>:2222 (this box's address only) → 127.0.0.1:2222
            └─ gate sshd: key → restrict,command="agent-gate --box 7f3a9c"
                 └─ agent-gate: allowlist, forced -destination/-derivedDataPath, srt → xcodebuild
```

- **Set it up once:** add `gate: {}` (or the options below) to `~/.applebox/defaults.yaml`, then
  `applebox gate setup --load`. It writes `~/.applebox/gate/` (host key, `sshd_config`, `authorized_keys`) and a
  LaunchAgent `dev.applebox.gate` that keeps `/usr/sbin/sshd -f ~/.applebox/gate/sshd_config` running.
- **sshd:** loopback only, keys only, `PermitTTY no`, no forwarding, no user environment, `AllowUsers <you>`. It is
  not macOS Remote Login. applebox relays each box's gateway to it, which answers the plan's open question about
  sshd's listen address with one network per box.
- **agent-gate** is the security boundary and lives in **its own repository** (not this one). applebox only gives each
  box a key whose `authorized_keys` line can run `<gate.command> --box <id>`, and writes the record the gate reads.
  Until agent-gate is installed at `gate.command`, the shims get an error from ssh.
- **Shims:** `xcodebuild`, `xcrun`, `adb`, `gradle-host` (sent as `gradle`) and `agent-gate` (for `agent-gate --list`)
  are mounted read-only at `/applebox/gate/bin`, first on `PATH`. Each argument is single-quoted, so agent-gate's
  shell-word parser gets exactly what the agent passed. The host key is checked under the alias `agent-gate`.

```yaml
gate:
  port: 2222                     # the box reaches it on its gateway; pf allows it
  sshd: 127.0.0.1:2222           # the gate's own sshd
  command: /usr/local/libexec/agent-gate
  shims: [xcodebuild, xcrun, adb, gradle-host]
  simulator: { clone: "iPhone 17" }   # golden device, cloned per box (must exist and be shut down)
```

`applebox doctor` checks the gate: the setup, that sshd listens, that `gate.command` exists, `srt` on `PATH`, and the
golden simulator.

## Backends

applebox talks to the runtime through a small interface (`src/backend.ts`: `create`, `run`, `exec`, `destroy`,
`setSecrets`). Apple `container` is the one implemented. OpenShell or Docker Sandboxes would be one more backend.

## Checked, and still open

Checked on `container` 1.7.1 (2026-12-09):
- a read-only bind of `.git/hooks` inside the read-write workdir bind works; writes there fail with "Read-only file system"
- the box's writes land on the Mac owned by the Mac's user (uid 502), group `wheel`
- `--subnet` and `--label` on `container network create`; per-run networks are deleted after the run
- Claude Code 2.1.337 installs and starts in the image; it sees only the proxy URL and the run token

Still unverified (Phase 0 of the plan):
- that pf filters traffic from vmnet bridges as the anchor expects
- a running sshd as a non-root LaunchAgent with OpenSSH 10 on macOS
- a full Claude Code session through the proxy with a real Console key, and `allowedProviders` in managed settings
- Codex 0.175.0 and opencode 1.19.6 in the image: install, start, and a session through the proxy with a real key
- `xcodebuild` and SwiftPM under `srt` (agent-gate's side)
- treehouse worktree pooling: not wired in; plain `git worktree` is used
