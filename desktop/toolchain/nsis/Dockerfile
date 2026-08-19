FROM ubuntu:24.04@sha256:d78ab76437b1afc5f01e223d6bf0172763f404bb166441328845adbef44518cb

ARG NSIS_VERSION=3.10
ARG NSIS_SHA256=fcdce3229717a2a148e7cda0ab5bdb667f39d8fb33ede1da8dabc336bd5ad110

RUN dpkg --add-architecture i386 \
  && apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl unzip wine \
    wine32:i386 \
  && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL "https://sourceforge.net/projects/nsis/files/NSIS%203/${NSIS_VERSION}/nsis-${NSIS_VERSION}.zip/download" -o /tmp/nsis.zip \
  && echo "${NSIS_SHA256}  /tmp/nsis.zip" | sha256sum -c - \
  && unzip -q /tmp/nsis.zip -d /opt \
  && printf '#!/bin/sh\nexec wine /opt/nsis-%s/makensis.exe "$@"\n' "${NSIS_VERSION}" > /usr/local/bin/makensis \
  && chmod 0755 /usr/local/bin/makensis

WORKDIR /workspace
