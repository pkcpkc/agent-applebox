# codex

OpenAI's Codex CLI in a box. It talks to the model only through applebox's proxy: its `config.toml` in the box has a
provider `applebox-openai` with `base_url = "http://<gateway>:47100/llm/openai"` that reads the per-run token from
`$APPLEBOX_TOKEN`, and the proxy swaps in your OpenAI API key on the Mac.

```sh
applebox secret set openai                    # an OpenAI API key (billed per token)
cd examples/codex
applebox print                                # the route, where the key comes from, what is copied from ~/.codex
applebox -- exec "explain this repo"          # headless
applebox                                      # interactive
```

- Your `~/.codex` `config.toml` is copied in, cleaned: no other model providers, `notify`, bearer tokens, OTel
  exporters, project entries or keys in MCP server `env`. `AGENTS.md`, `prompts/`, `skills/` and `rules/` come along.
  `auth.json`, `history.jsonl` and `sessions/` do not.
- A ChatGPT login (`codex login`) does not fit: its token would have to live in the box.
- Codex's own sandbox is off (`sandbox_mode = "danger-full-access"`): the box is the sandbox. Set `sandbox_mode` in
  your `config.toml` to turn it back on.
- Every `llm:` entry becomes a provider `applebox-<id>`; it has to serve the OpenAI Responses API.
- Sessions go to `~/.applebox/codex/codex-sessions`, not `~/.codex/sessions`: Codex files them by date, not by folder,
  so the box would see every other project's.
