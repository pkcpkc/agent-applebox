# The app's box: pandoc, so pi can turn the invoice it writes into other formats (pandoc out/invoice-42.md -o ….html).
# An app usually bakes in what its tools need, so a turn never waits for an install.
ARG APPLEBOX_BASE
FROM ${APPLEBOX_BASE}

USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends pandoc \
 && rm -rf /var/lib/apt/lists/*
USER node
