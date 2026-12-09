# claude

Claude Code in a box. It talks to the Anthropic API only through applebox's proxy: the box gets
`ANTHROPIC_BASE_URL=http://<gateway>:47100/llm/anthropic` and a per-run token as `ANTHROPIC_API_KEY`, and the proxy
swaps in your Console API key on the Mac.

```sh
applebox secret set anthropic                 # a Console API key (billed per token)
cd examples/claude
applebox print                                # the route, where the key comes from, what is copied from ~/.claude
applebox -p "explain this repo"               # headless
applebox -- --dangerously-skip-permissions    # interactive, no permission prompts: the box is the boundary
```

- Your `~/.claude` instructions, settings, skills, agents and commands are copied in. `.credentials.json`, the OAuth
  state in `.claude.json`, `apiKeyHelper` and key variables in `settings.json` are not.
- A subscription login (`claude login`) does not fit: its token would have to live in the box.
- Sessions land next to your Claude Code ones for the folder, so `claude --resume` on the Mac sees them.
