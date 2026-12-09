# Open egress: no limit

`egress: open` puts the box on a normal NAT network (`applebox-open`) with DNS, instead of the host-only network behind
the allowlisting proxy.

```sh
cd examples/open
applebox shell -- bash -c 'dig +short example.com; nc -zv example.com 443; ssh -V'
```

Its [Dockerfile](Dockerfile) adds ssh, dig and netcat: tools that need the network itself, which the allowlist
proxy doesn't carry.

| | allowlist (default) | `allow: ["*"]` | `egress: open` |
|---|---|---|---|
| Public HTTP(S) | listed hosts | all host names | everything |
| ssh, `git@…`, raw TCP, DNS | no | no | yes |
| Your LAN, services on all interfaces of the Mac | only when listed | no | yes |
| Requests logged, denials explained | yes | yes | no |
| LLM and service keys stay on the Mac | yes | yes | yes |

Use `allow: ["*"]` when you want the web without limits but with logs, and without your LAN. Use `egress: open` when
the tools need the network itself. `applebox allow` refuses to change an open config, because that would quietly turn
the limits back on.
