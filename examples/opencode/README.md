# opencode

opencode in a box. Each provider in `llm:` gets a proxy route, and opencode's config in the box points the provider
there (`providers.<id>.settings.baseURL`) with the per-run token as its key (`{env:APPLEBOX_TOKEN}`). The proxy swaps
in your real key on the Mac.

```sh
applebox secret set anthropic                 # or openai, google, openrouter…
cd examples/opencode
applebox print                                # the routes, where the keys come from, what is copied from ~/.config/opencode
applebox -- run "explain this repo"           # headless (-- because run is also an applebox command)
applebox                                      # the TUI
```

- Your `~/.config/opencode` `opencode.json` (or `.jsonc`) is copied in, cleaned: no `provider`/`providers` entries of
  your own, and no keys in MCP `environment` or `headers`. `AGENTS.md`, agents, commands, modes, plugins, skills and
  themes come along. Your data dir (`~/.local/share/opencode`, with `auth.json`) never does.
- Only the providers in `llm:` are enabled (`enabled_providers`). Without `llm:`, it is every provider whose key
  variable is set on the Mac (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`…).
- Sessions go to `~/.applebox/opencode/opencode-data`.
