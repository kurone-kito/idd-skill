# Local runner image for `pnpm run ci:act`: the node image plus the tools
# that GitHub's ubuntu-latest runner ships and the jobs need (jq, git 2.53+).
FROM node:24.21.0-trixie
RUN echo "deb http://deb.debian.org/debian trixie-backports main" > /etc/apt/sources.list.d/backports.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends -t trixie-backports git \
 && apt-get install -y --no-install-recommends jq \
 && rm -rf /var/lib/apt/lists/*
