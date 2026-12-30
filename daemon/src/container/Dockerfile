# The image a contained ticket run works in (DRY-154). The context is this folder:
#   docker build -t drydock-run daemon/src/container
#
# Built from the operator's own checkout, never from a branch a run wrote. The
# bases are pinned by digest and every tool added to them by exact version. git,
# curl, python3, make and g++ come with the full Debian base, so nothing here
# asks apt for whatever is current that day.
FROM oven/bun:1.3.14-debian@sha256:9dba1a1b43ce28c9d7931bfc4eb00feb63b0114720a0277a8f939ae4dfc9db6f AS bun

FROM node:24-trixie@sha256:d1ad65ef0c4244223de9fb5fb5752cf756231585484fd1de67e1d66e156ca4c5
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s bun /usr/local/bin/bunx

# node-gyp is global so that node-pty's `npx node-gyp` doesn't download one.
RUN npm install -g @anthropic-ai/claude-code@2.1.358 node-gyp@13.2.0 && npm cache clean --force

ADD --checksum=sha256:09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e \
  https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_amd64.tar.gz /opt/gh.tar.gz
RUN tar -xzf /opt/gh.tar.gz -C /usr/local/bin --strip-components=2 gh_2.108.0_linux_amd64/bin/gh && rm /opt/gh.tar.gz

# A new volume mounted on /work starts as a copy of this, owner included.
RUN install -d -o 61000 -g 61000 /work /work/repo /work/claude /work/home

COPY entry.mts /opt/drydock/entry.mts
USER 61000:61000
ENTRYPOINT ["node", "/opt/drydock/entry.mts"]
