# Tools for reviewing a project read-only: linters and inspectors, nothing that needs to write to it.
ARG APPLEBOX_BASE
FROM ${APPLEBOX_BASE}

USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends shellcheck jq tree \
 && rm -rf /var/lib/apt/lists/*
USER node
