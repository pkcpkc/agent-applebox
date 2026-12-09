# Security policy

applebox is a sandbox, so a flaw in it can expose your keys or your files. Please report one privately.

## Reporting a vulnerability

Use GitHub's **private vulnerability reporting** for this repository: the *Security* tab, then *Report a vulnerability*.
Please don't open a public issue for a vulnerability.

Include what you need to reproduce it: the applebox and `container` versions, the config, and what crosses a boundary
that it shouldn't. Expect a first answer within a week.

## In scope

- A key, or the real value behind `$APPLEBOX_TOKEN`, reaching the box
- The box reaching a host, port or Mac service that the allowlist or `services:` does not permit
- Another process on the network or the LAN using a run's proxy
- The box reading or writing Mac files outside what was mounted
- Credentials copied into the box's agent dir (`auth.json`, `mcp.json`, keys in `models.json`, Claude Code's
  `.credentials.json` or OAuth state)
- One box reaching another box, or a box key running anything but `agent-gate --box <its id>`
- A box making git on the Mac run a program (hooks, execution-capable `.git/config` keys)

## Out of scope

Limits that are documented in [docs/how-it-works.md](docs/how-it-works.md#not-covered):
- data sent to allowed hosts
- values passed with `pass_env` or `env`
- changes inside read-write mounts
- escape from Apple's container VM (report that to Apple)

## Supported versions

Only the latest release gets security fixes while the project is at 0.x.
