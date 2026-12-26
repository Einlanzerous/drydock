// Which callers are on this machine (DRY-131). `/hook/*` is answered for them
// alone, a second barrier behind the per-session key.
//
// Every agent is told to call `http://<DRYDOCK_HOST>:<port>` (session.ts), so
// what has to pass is whatever source that call arrives from. Refusing one would
// stop permission gates with nothing to see.
//
//   unset, 0.0.0.0   curl turns 0.0.0.0 into loopback
//   127.x, localhost loopback
//   one address      usually that address. Not always: Linux sends to a second
//                    address in a subnet from the first, and Docker's
//                    masquerade rule rewrites a call to a bridge address so
//                    that it arrives from the LAN one. So it is measured.
//
// An IPv6 literal gets no hooks at all today (the URL has no brackets), but the
// rule covers it: ::1, and ::ffff:127.x from a dual-stack socket.
import * as dns from "node:dns/promises";
import * as net from "node:net";

/** `::ffff:192.0.2.1` and `192.0.2.1` are one caller. A zone id is not part of an address. */
function plain(address: string): { address: string; family: "ipv4" | "ipv6" } {
  const bare = address.replace(/%.*$/, "").replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
  return { address: bare, family: net.isIPv6(bare) ? "ipv6" : "ipv4" };
}

/**
 * The address a process here arrives from when it dials `to`, seen from a real
 * connection: a NAT rule shows nowhere in the kernel's routing.
 */
function arrivesFrom(to: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    let client: net.Socket | undefined;
    const done = (source?: string): void => {
      clearTimeout(timer);
      client?.destroy();
      server.close();
      resolve(source);
    };
    const server = net.createServer((accepted) => {
      const source = accepted.remoteAddress;
      accepted.destroy();
      done(source);
    });
    const timer = setTimeout(done, 1000);
    server.once("error", () => done());
    server.listen(0, to, () => {
      client = net.connect((server.address() as net.AddressInfo).port, to);
      client.on("error", () => done());
    });
  });
}

/**
 * A test for a socket's `remoteAddress`, for a daemon bound to `host`.
 *
 * The socket's address and never a header: anybody can send `X-Forwarded-For`.
 * Docker containers and the bridge addresses are not this machine unless the
 * daemon is bound to one.
 */
export async function thisMachine(host: string): Promise<(remote: string | undefined) => Promise<boolean>> {
  const local = new net.BlockList();
  local.addSubnet("127.0.0.0", 8, "ipv4");
  local.addAddress("::1", "ipv6");
  const has = (value: string): boolean => {
    const { address, family } = plain(value);
    return local.check(address, family);
  };
  const add = (value: string): void => {
    const { address, family } = plain(value);
    if (!has(value)) local.addAddress(address, family);
  };
  // What `listen` will resolve the name to. A failure here is one `listen`
  // reports, so it is not reported twice.
  const found = host ? await dns.lookup(host).catch(() => undefined) : undefined;
  const bound = found && found.address !== "0.0.0.0" && found.address !== "::" ? found.address : undefined;
  let measuring: Promise<void> | undefined;
  const measure = (to: string): Promise<void> =>
    (measuring ??= arrivesFrom(to).then((source) => {
      measuring = undefined;
      if (source) add(source);
    }));
  if (bound) {
    add(bound);
    await measure(bound);
  }
  return async (remote) => {
    if (!remote) return false;
    // Measured again before refusing: the LAN address or the firewall's rules
    // can change under a running daemon.
    if (!has(remote) && bound) await measure(bound);
    return has(remote);
  };
}
