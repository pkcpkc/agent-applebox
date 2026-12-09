# Getting started

## 1. Install

You need an Apple silicon Mac, Apple's [`container`](https://github.com/apple/container) CLI and Node.js 22 or
later.

```sh
npm install -g agent-applebox       # the `applebox` command (and `applebox`)
container system start              # once per boot
applebox doctor                        # checks the service, the network, providers and keys
```

## 2. Give the agent a key

applebox uses the providers your pi on the Mac already has. If it has none, store a key in the Keychain:

```sh
applebox secret set openai             # hidden input, straight into the Keychain
```

The key never enters the box. applebox also finds keys in the standard variables (`OPENAI_API_KEY` and so on) and in
your pi's `auth.json`.

For Claude Code, store a Console API key and pick the agent:

```sh
applebox secret set anthropic
echo 'agent: claude' > applebox.yaml
```

For Codex, store an OpenAI API key and use `agent: codex`. For opencode, store a key for each provider you use
(`applebox secret set anthropic`, `… openai`) and use `agent: opencode`.

## 3. Run the agent

```sh
cd your-project
applebox                               # pi's TUI; the first run builds the image
applebox -p "list the TODOs"           # any pi arguments
```

The project is mounted read-write at its own path. pi has your skills, extensions and settings.

## 4. Allow what pi needs

The box can't reach anything outside by default. When pi tries, you see this, and so does pi:

```
applebox: Blocked registry.npmjs.org:443. Allow it: applebox allow registry.npmjs.org
```

```sh
applebox allow registry.npmjs.org      # takes effect at once, even in a running box
applebox allow --pending               # go through everything that was blocked
```

## 5. See what the box gets

```sh
applebox print                         # folders, routes, where each key comes from, the container command
```

## Next

- [Usage](usage.md): commands and the `applebox.yaml` reference
- [Boxes and the gate](boxes-and-gate.md): unattended runs in their own worktree, the pf anchor, Xcode through the gate
- [Examples](../examples): a Dockerfile with extra tools, read-only review, open egress, an app that embeds pi
