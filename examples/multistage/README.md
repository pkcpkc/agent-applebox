# Multi-stage Dockerfile: a tool from another image

[Dockerfile](Dockerfile) copies `uv` out of `ghcr.io/astral-sh/uv` with `COPY --from=uv`, so the box gets the binary
without that image's toolchain. Any stage before the last can start from any image. The last stage must start from
`${APPLEBOX_BASE}`, which applebox checks before building.

```sh
cd examples/multistage
applebox shell -- bash -c 'uv --version; uv run --with requests python3 -c "import requests; print(requests.__version__)"'
```

`uv` reaches PyPI through the proxy, and [applebox.yaml](applebox.yaml) allows only those hosts.
