# How it works

## A run

```mermaid
sequenceDiagram
  participant H as applebox (Mac)
  participant P as proxy (Mac)
  participant B as box: agent
  participant L as LLM provider
  H->>H: merge config, build the image if its hash is new
  H->>H: its own network applebox-<id>, a /24 from 10.213.0.0/16
  H->>H: copy the agent's config (no keys), point it at the proxy
  H->>B: container run: that network, read-only root, token by name
  B->>B: entry script waits for the proxy
  H->>P: bind on the network's gateway, serve this box only
  B->>P: /llm/openai + run token
  P->>L: same request + real key
  L-->>B: streamed answer
  B->>P: CONNECT pypi.org:443
  P-->>B: 200 if allowed, else 403 "applebox allow pypi.org"
  B-->>H: exit
  H->>H: put back git config the box changed, delete the network
  H->>H: list new outputs, summarize blocked hosts
```

- **Agent:** an adapter (`src/agents.ts`) gives each agent its install lines, command, environment, sessions and
  config dir. pi gets `models.json` pointed at the proxy; Claude Code gets `ANTHROPIC_BASE_URL`, the token as
  `ANTHROPIC_API_KEY`, and managed settings that allow only the custom endpoint. Codex gets a `config.toml` whose only
  model providers are the proxy routes (the token read from `$APPLEBOX_TOKEN`), with update checks, analytics and OTel
  off and its own sandbox off (the box is the sandbox). opencode gets an `opencode.json` whose providers point at the
  proxy with `{env:APPLEBOX_TOKEN}` as the key, updates and sharing off, its XDG dirs in the agent dir.
- **Image:** applebox generates a base stage (node, the agent, git, rg, fd, curl, ssh, the entry script) in front of your
  Dockerfile; `FROM ${APPLEBOX_BASE}` refers to it. The tag hashes the Dockerfile, the agent and its version, and the files it
  COPYs. The combined file is in `~/.applebox/<name>/Dockerfile`.
- **Network:** each run gets its own host-only network `applebox-<run>` (deleted afterwards), each box made with
  `create` its own `applebox-<id>`, each with its own `/24`. The proxy listens on that network's gateway, port 47100,
  and serves only the box's address. `egress: open` uses the shared NAT network `applebox-open`. Either way the LLM and
  service routes go through the proxy.
- **Ports:** applebox forwards `ports:` itself, because Apple's `-p` reset connections in container 0.11.
- **`applebox up`:** runs the box with `sleep infinity` and records it in `~/.applebox/<name>/up.json`; `attach` runs
  `container exec` into it.

## Threat model

The agent may be wrong or manipulated, by a prompt injection or a malicious package. It should damage only what you
handed it, and never get your keys.

| Asset | Protection |
|---|---|
| Keys | Never in the box. The proxy swaps the run token for the real key, only on that key's own route. |
| Mac files | Only what's mounted is visible. The root filesystem is read-only; `/tmp` is in memory. |
| Agent credentials | pi's `auth.json`, keys in `models.json`, `mcp.json` and other sessions; Claude Code's `.credentials.json`, `.claude.json`, `apiKeyHelper` and key variables in `settings.json`; Codex's `auth.json`, history, sessions, other model providers, `notify` and bearer tokens; opencode's data dir (`auth.json`), its own providers and keys in MCP environments: never copied. |
| Other boxes | One network and one `/24` per box; the proxy serves only its own box's address; the pf anchor drops box-to-box traffic. |
| Git on the Mac | `.git/hooks` read-only; execution-capable `.git/config` keys the box set are put back after each run; host-side git runs without hooks and fsmonitor. |
| The Mac's shell | No shell route at all. With the gate, a box key can only run `agent-gate --box <id>` (`restrict`, no TTY, no forwarding). |
| Network | No DNS, and the proxy is the only way out: allowlisted hosts only. `*` never matches localhost, `*.local` or IP addresses. |
| The Mac's services | Through the proxy, only when named: `allow: [localhost:8080]` or `services:`. Raw TCP to the gateway: only the proxy and gate ports, once the pf anchor is installed. |

### Not covered

- **`egress: open`:** the box reaches the internet, your LAN and the Mac's services on all interfaces. Only the keys stay protected.
- **Data sent to allowed hosts:** there is no TLS decryption, so keep the list short.
- **Rules per binary, method or path:** there is no supervisor inside the box.
- **`env` and `pass_env`:** these are visible in the box. For keys, use `services:` with `secret:`.
- **Read-write mounts:** the agent can change or delete files there.
- **Git on the Mac while a box runs:** the guard puts config back when the run ends. Until then, git you run yourself
  in that repository (or an IDE's git) could pick up a filter or hook path the box just set.
- **Without the pf anchor:** a box may reach services on the Mac that listen on all interfaces (unverified).
- **Builds through the gate:** they run agent-written code on the Mac (build phases, SwiftPM plugins, Gradle scripts,
  tests). agent-gate runs them under `srt` with `denyRead` on credentials; that is the main remaining risk.
- **Escaping the VM:** that rests on Apple's container runtime.

## Why not …

| | |
|---|---|
| Docker Desktop | A second VM stack on a Mac that already has Apple's |
| [NVIDIA OpenShell](https://docs.nvidia.com/openshell/) | Per-binary and per-path rules and central policy, but it needs Docker Desktop or its own microVM driver and discourages read-write host folders |
| Docker Sandboxes | Similar key handling, but tied to Docker |
