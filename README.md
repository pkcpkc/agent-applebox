# applebox

[![CI](https://github.com/pkcpkc/pi-apple-container/actions/workflows/ci.yml/badge.svg)](https://github.com/pkcpkc/pi-apple-container/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Run a coding agent ([pi](https://pi.dev) or [Claude Code](https://code.claude.com)) in an Apple container. Your API
keys stay on the Mac, the network is locked down, and Xcode is reachable only through a narrow SSH gate.**

applebox is the generalized successor of `pibox`. The `pibox` command still works: it is applebox with `agent: pi`.

```mermaid
flowchart LR
  subgraph mac["Your Mac"]
    keys[("Keychain · env · agent config")]
    proxy["applebox proxy"]
    gate["gate: sshd → agent-gate → srt"]
    files["worktree · outputs"]
    xcode[("Xcode · simulator")]
  end
  subgraph box["Apple container · own network · read-only root · no DNS"]
    agent["pi / claude"]
    shims["xcodebuild · xcrun · adb shims"]
  end
  agent -->|"run token"| proxy
  keys -.->|"real key"| proxy
  proxy -->|"real key"| llm[("LLM provider")]
  proxy -->|"allowlist only"| web[("allowed hosts")]
  shims -->|"ssh, box key"| gate --> xcode
  files <-->|"mounted, same path"| agent
```

- **No keys in the box:** the agent gets a token made fresh for each run, and the proxy on the Mac swaps in the real
  key. Claude Code runs with a Console API key through `ANTHROPIC_BASE_URL`; its OAuth login never enters the box.
- **One network per box:** each run (or box) gets its own host-only `/24`, so boxes cannot see each other. A pf
  anchor (`applebox firewall --install`) limits box networks to the proxy and the gate on the Mac.
- **Allowlisted egress:** blocked requests say how to allow them; `egress: open` removes the limit.
- **Boxes for unattended work:** `applebox create <repo>` makes a worktree on its own branch, with its own network,
  gate key, simulator and DerivedData. `push` sends the branch from the Mac after review; `destroy` cleans it all up.
- **The Xcode gate:** shims in the box send `xcodebuild`, `xcrun simctl`, `adb` and `gradle` over SSH to
  [agent-gate](docs/boxes-and-gate.md#the-gate) on the Mac, which checks each command and runs it under `srt`.
- **Git stays safe on the Mac:** `.git/hooks` is mounted read-only, and execution-capable `.git/config` keys the box
  sets (`core.hooksPath`, `core.fsmonitor`, filter drivers…) are put back after each run.
- **Defaults first:** `applebox` with no config runs *your* pi, without its keys, on the current folder.

## Quick start

Needs an Apple silicon Mac, Apple's [`container`](https://github.com/apple/container) CLI (tested with 0.11 and
1.7) and Node.js 22 or later.

```sh
npm install -g agent-applebox       # the `applebox` and `pibox` commands (until it is published: npm link in a checkout)
container system start
cd your-project && applebox         # pi, in a box
```

With Claude Code:

```sh
applebox secret set anthropic       # a Console API key, into the Keychain
echo 'agent: claude' > applebox.yaml
applebox                            # claude, in a box
```

## Docs

| | |
|---|---|
| [Getting started](docs/getting-started.md) | Install, first run, keys, allowing hosts |
| [Usage](docs/usage.md) | Commands, `applebox.yaml` reference, keys, egress, apps |
| [Boxes and the gate](docs/boxes-and-gate.md) | `create`/`push`/`destroy`, the pf anchor, the SSH gate to Xcode |
| [How it works](docs/how-it-works.md) | A run step by step, threat model, limits |

## Examples

Each one has its own Dockerfile, built on applebox's base image.

| | |
|---|---|
| [minimal](examples/minimal) | Your pi, in a box |
| [claude](examples/claude) | Claude Code with a Console API key |
| [review](examples/review) | The project read-only, results in `./out` |
| [multistage](examples/multistage) | A tool taken out of another image |
| [open](examples/open) | No egress limit |
| [host-app](examples/host-app) | An app embeds pi over RPC; runs without keys |

## Moving from pibox

- `pibox.yaml` is still read; `applebox init` writes `applebox.yaml`.
- `~/.pibox` is still used when there is no `~/.applebox` (or set `APPLEBOX_HOME`).
- Keys stored under the Keychain service `pibox` are still found; new ones go to `applebox`.
- In Dockerfiles, `ARG PIBOX_BASE` / `FROM ${PIBOX_BASE}` still work; `APPLEBOX_BASE` is the new name.
- In the box, the run token is `$APPLEBOX_TOKEN` (was `$PIBOX_TOKEN`) and outputs are in `$APPLEBOX_OUTPUTS`
  (`$PIBOX_OUTPUTS` is still set).
- The shared `pibox` network is no longer used: `container network delete pibox`.

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE).
applebox is not affiliated with Apple, Anthropic or pi.
