# DRY-131: ping terminal sockets, take hooks only from this machine

Part of DRY-70's plan: a proxy closes an idle terminal socket, and `/hook/*`
needs a second barrier behind the session key.

**Ping.** Every `/attach` socket, a user's and a read token's, every 25 s
(`DRYDOCK_WS_PING_MS`, 0 off). Ping only: a missing pong closes nothing.

**Hooks.** Refused with 403 before the body is read, unless the socket's
`remoteAddress` is loopback or the daemon's own address when bound to one.
Forwarded headers are not looked at.

1. **A wrongly refused hook is silent.** The gate never appears and nothing on
   the desk says why. Only the daemon log does.
2. **"Its own address" is not the address it is bound to.** Bound to the docker
   bridge (`172.17.0.1`), a hook from this machine arrives from the LAN address:
   Docker's masquerade rule rewrites the source. Routing does not show it (a UDP
   `connect` still says `172.17.0.1`), so the daemon dials itself and reads what
   arrived. A second address in a subnet is the same shape: Linux sends from the
   first one.
3. **Others can reach the measuring port** on such a daemon, so the source is
   taken only from the connection that brings a random nonce. Taking the first
   connection let another machine that dialled first be trusted until restart
   (found in review). Not the source port: NAT may rewrite it. Strangers are
   read for at most the nonce's length and cannot hold the measurement past its
   one-second timeout.
4. **One measured address, and it goes stale.** Each measurement that succeeds
   replaces it. It lets a caller in only if it is under a second old; otherwise
   another is taken first, so an address this machine has given up stops being
   trusted without anybody else having to call. A failed measurement keeps the
   last address: dropping it would stop the gates, and it lets nobody new in.
5. **Callers cannot make the daemon measure more than once a second.** A caller
   that needs a new one is not refused for arriving too soon: it waits for the
   next slot (at most a second, shared with whoever else is waiting) and is
   judged on a measurement started after it asked. So a real hook just after the
   address changed is taken, a second late at worst. A refused caller waits the
   same second for its 403.
6. **Every address bound means loopback only.** Agents are told
   `http://0.0.0.0:<port>`, which connects over loopback. This machine's LAN
   address is refused there, like any other.

## Limits

- An agent started while the daemon was bound to one address keeps calling it.
  Rebind to `0.0.0.0` with that agent still running and its hooks are refused,
  where they used to arrive. Finish such agents first.
- A proxy on this machine arrives as this machine. DRY-70's plan has Traefik
  refuse `/hook` itself; from a container it is refused here too.
- An IPv6 literal in `DRYDOCK_HOST` (`::`, `::1`) gets no hooks at all, before
  and after this: the URL handed to agents has no brackets. A name that resolves
  to IPv6 works.

Harness: `scripts/verify/hook-origin.mts`. The stranger and changed-address cases
run `local-peer.ts` in a container's own network, where addresses can be moved.
