# Contributing

Issues and pull requests are welcome. For anything larger than a fix, please open an issue first, so we can agree on
the shape before you write it.

## Setup

```sh
git clone https://github.com/pkcpkc/pi-apple-container.git && cd pi-apple-container
npm install          # also builds dist/
npm link             # `applebox` and `pibox` on your PATH, running this checkout
```

A checkout runs `src/` directly (Node ≥ 23.6 strips the types), so there is nothing to rebuild while developing. The
published package has no `src/` and runs the build in `dist/`.

## Checks

```sh
npm run check                     # typecheck, vitest, build, CLI smoke test: what CI runs
node examples/host-app/app.mjs    # end to end against the real container service (no API key needed)
```

The unit and proxy tests need no container. To check that behavior around the container is still right, run the
host-app demo and `applebox shell` with the change. These are macOS-only and not in CI.

## Guidelines

- **Security first.** A change must not let a key, a Mac file or an unlisted host reach the box. If it touches the
  proxy, mounts, the agent dir copy, env handling, networks, the gate or the git guard, say so in the PR and add a test that shows the boundary holds.
- **Defaults first.** A new option should have a default that is right for most people, and `applebox print` should
  show its effect.
- **Generic over specific.** An app integration should work through generic keys (`services:`, `pass_env`,
  `${VAR}`; see `examples/host-app`), not special code.
- **Comments explain why.** The code says what it does; a comment is for the reason, or for the trap someone would
  fall into.
- **One change per PR**, with a line in `CHANGELOG.md` under *Unreleased*.

## Releases

Maintainers: bump the version in `package.json`, move *Unreleased* in `CHANGELOG.md` under that version, tag `vX.Y.Z`,
and `npm publish` (`prepublishOnly` runs the checks).
