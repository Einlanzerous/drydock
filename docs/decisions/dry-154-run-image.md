# The image and command for contained ticket runs (DRY-154)

Row 4 of the plan on DRY-118, revision 1. `daemon/src/container/` holds the
image (`Dockerfile`, `entry.mts`), the `docker run` argv (`run-argv.ts`) and the
prepared Claude folder (`claude-seed.ts`). **Nothing calls any of it yet.**
`scripts/verify/container.mts` is the proof.

## Traps

1. **`--network none` still copies the host's `/etc/resolv.conf` in**, with the
   home network's nameserver and the tailnet's search domain. `--dns` and
   `--dns-search .` overwrite it.
2. **The run's user (61000) is nobody on the host.** The socket folder has to be
   0711 and the sockets 0666, and the seed folder world-readable, all inside a
   folder that is 0700. A 0711 folder can't be listed from inside, which is fine.
3. **The Claude folder is copied, not mounted.** The CLI writes to it and the
   run's user can't write a host folder. So the transcript is in the run's volume:
   copy it out with `docker cp` before the container is removed, which is why
   there is no `--rm`.
4. **Without `hasCompletedOnboarding` the CLI tries `api.anthropic.com` first**
   and gives up there, since the proxy refuses that host.
5. **The sockets are mounted as a folder**, so one made again after a restart is
   the one the next connection finds. Not tested across a restart (DRY-157).
6. **Taking out `--user` proves nothing**: the image says `USER 61000` too. The
   harness changes the value instead. Likewise `CapEff` is already empty for a
   non-root user, so the check reads `CapBnd`.

## For the rows that call this

- **DRY-155.** The web proxy must allow `registry.npmjs.org:443` for Drydock to
  install; nothing else was asked for by install, typecheck or build. The CLI at
  first run asks for `api.anthropic.com` and `platform.claude.com`, which it
  refuses. The model side saw only `POST /v1/messages?beta=true`, with
  `Authorization: Bearer drydock-placeholder`. The GitHub token can't arrive as
  an environment variable, since it is renewed during the run: it needs a file in
  a mounted folder or a credential helper over a relay, and neither is built.
- **DRY-156.** Containers carry `drydock.session=<id>`; add a label saying which
  daemon owns one. Killing the `docker run` client does not remove the container.
  `/tmp` is memory, inside the memory limit. Nothing limits disk.
- **DRY-157.** Create the volume first, with labels, or Docker makes an unlabelled
  one. Clone into `/work/repo`; the image's `/work` gives a new volume the right
  owner. Put `DRYDOCK_SESSION_KEY` in the environment `docker run` starts in;
  unset, Docker leaves it out without saying. `docker inspect` shows its value to
  anyone who can use Docker. The hook text is `CLAUDE_SETTINGS_PATH_AUTONOMOUS`'s.
- **DRY-158.** Build with `docker build daemon/src/container` from a checkout no
  run wrote. There is no dependency cache: every run downloads its packages.
