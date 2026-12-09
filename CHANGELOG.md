# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/),
and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

pibox becomes **applebox** (package `agent-applebox`): any coding agent, one network per box, and a gate to Xcode.

### Added
- Agent adapters: `agent: pi | claude`. Claude Code runs with a Console API key through the proxy
  (`ANTHROPIC_BASE_URL`, the run token as `ANTHROPIC_API_KEY`), its config dir copied from `~/.claude` without
  credentials, OAuth state or credential helpers, and managed settings that allow only the custom endpoint.
- One network per run or box: host-only, its own `/24` from `10.213.0.0/16`, deleted after the run. The proxy listens
  on port 47100 of the box's own gateway.
- `applebox firewall [--install|--uninstall]`: a pf anchor that lets box networks reach only the proxy and gate ports.
- Boxes: `applebox create <repo>`, `boxes`, `run <id>` / `--box <id>`, `push <id>`, `destroy <id> [--discard]`: a
  worktree on `agent/<id>`, its own network and, with `gate:`, a gate key, a cloned simulator and DerivedData.
- The gate hook: `gate:` config, `applebox gate setup [--load]` (a loopback sshd as a LaunchAgent), per-box keys
  restricted to `agent-gate --box <id>`, a relay from the box's gateway, and shims (`xcodebuild`, `xcrun`, `adb`,
  `gradle-host`, `agent-gate`) in the box. agent-gate itself lives in its own repository.
- `.git/hooks` mounted read-only, and the git guard (`git_guard: true`): execution-capable `.git/config` keys the box
  sets are put back after each run.
- A backend interface (`create`, `run`, `exec`, `destroy`, `setSecrets`), with Apple `container` as its first backend.
- `doctor` checks the pf anchor, the gate (sshd, agent-gate, `srt`, golden simulator) and stale box networks.

### Changed
- The command is `applebox`; `pibox` stays as an alias that runs pi. `applebox.yaml`, `~/.applebox`, the Keychain
  service `applebox`, `$APPLEBOX_TOKEN`, `${APPLEBOX_BASE}`; the old names are still read.
- Works with `container` 0.12+ JSON (`configuration`, `status.networks`), tested with 1.7.1.
- The base image includes the OpenSSH client.

## [0.1.0] - 2026-11-25

First release.

- `pibox run|shell|build|print|init|doctor`: run pi in an Apple container. The root filesystem is read-only, the box
  sits on a host-only network, and the image is rebuilt only when its inputs change.
- Host proxy: LLM provider keys and `services:` keys are swapped in on the Mac. The box only gets a per-run token.
- Egress allowlist, reloaded while a box runs. Readable denials: live, in a summary at the end of a run,
  `pibox denied`, `pibox allow --pending`.
- Defaults first: your pi without its keys, this folder read-write at its own path, sessions next to your pi's own.
- Config layering: `~/.pibox/defaults.yaml`, `extends:`, `${VAR}`.
- `outputs:` for artifacts, listed when a run ends; read-only workdirs.
- `services:` with `export:`, and `pass_env`, for apps that embed pi (see `examples/host-app`).
- `pibox shim install`: a `pi` command for apps and scripts that start pi.
- `pibox up` / `pibox attach`: keep a box up and attach terminals to it (pi, or `attach shell`).
- The box notice goes into the agent dir's `APPEND_SYSTEM.md`, so any `pi` started in the box gets it. pibox no longer
  adds `--no-mcp` or `--append-system-prompt` to pi's command line.
- `egress: open`: no limit, on a NAT network with DNS. Keys still go through the proxy.
- Examples, each with its own Dockerfile: minimal, review (artifacts), multi-stage, open egress, host app.
- Port forwarding done by pibox itself (Apple's `-p` reset connections in container 0.11).
