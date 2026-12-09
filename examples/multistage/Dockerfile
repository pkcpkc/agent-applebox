# A multi-stage build: take a tool from another image, without its toolchain.
# Earlier stages can start from anything; the last one must start from applebox's base.
ARG APPLEBOX_BASE

# uv, the Python package manager, ships as a static binary in its own image
FROM ghcr.io/astral-sh/uv:0.9 AS uv

FROM ${APPLEBOX_BASE}
COPY --from=uv /uv /uvx /usr/local/bin/

USER root
RUN apt-get update && apt-get install -y --no-install-recommends python3 && rm -rf /var/lib/apt/lists/*
USER node
# uv keeps its cache and tools in $HOME, which is /tmp in the box (in memory, writable)
ENV UV_CACHE_DIR=/tmp/uv-cache UV_TOOL_DIR=/tmp/uv-tools
