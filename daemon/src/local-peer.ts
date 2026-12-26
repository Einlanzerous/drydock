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
import * as crypto from "node:crypto";
import * as dns from "node:dns/promises";
import * as net from "node:net";

/**
 * How long a measurement may take, how often one may be taken, and how old one
 * may be when a caller is let in on it.
 */
const MEASURE_MS = 1000;

/** `::ffff:192.0.2.1` and `192.0.2.1` are one caller. A zone id is not part of an address. */
function plain(address: string): { address: string; family: "ipv4" | "ipv6" } {
  const bare = address.replace(/%.*$/, "").replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
  return { address: bare, family: net.isIPv6(bare) ? "ipv6" : "ipv4" };
}

/**
 * The address a process here arrives from when it dials `to`, seen from a real
 * connection: a NAT rule shows nowhere in the kernel's routing.
 *
 * Others can reach the listener too when `to` is a LAN address, so only the
 * connection that brings the nonce counts. Not the port: NAT may rewrite it.
 */
function arrivesFrom(to: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const nonce = crypto.randomBytes(16);
    const open = new Set<net.Socket>();
    let client: net.Socket | undefined;
    const done = (source?: string): void => {
      clearTimeout(timer);
      client?.destroy();
      for (const socket of open) socket.destroy();
      server.close();
      resolve(source);
    };
    const server = net.createServer((accepted) => {
      const source = accepted.remoteAddress;
      let said = Buffer.alloc(0);
      open.add(accepted);
      // A stranger resetting its connection must not end the daemon.
      accepted.on("error", () => accepted.destroy());
      accepted.on("close", () => open.delete(accepted));
      accepted.on("data", (chunk: Buffer) => {
        if (said.length + chunk.length > nonce.length) return void accepted.destroy();
        said = Buffer.concat([said, chunk]);
        if (said.length < nonce.length) return;
        if (crypto.timingSafeEqual(said, nonce)) done(source);
        else accepted.destroy();
      });
    });
    // From the start, whoever else connects.
    const timer = setTimeout(done, MEASURE_MS);
    server.on("error", () => done());
    server.listen(0, to, () => {
      client = net.connect((server.address() as net.AddressInfo).port, to, () => client!.write(nonce));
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
  const listOf = (...addresses: string[]): net.BlockList => {
    const list = new net.BlockList();
    for (const value of addresses) {
      const { address, family } = plain(value);
      list.addAddress(address, family);
    }
    return list;
  };
  const inList = (list: net.BlockList, value: string): boolean => {
    const { address, family } = plain(value);
    return list.check(address, family);
  };
  // What `listen` will resolve the name to. A failure here is one `listen`
  // reports, so it is not reported twice.
  const found = host ? await dns.lookup(host).catch(() => undefined) : undefined;
  const bound = found && found.address !== "0.0.0.0" && found.address !== "::" ? found.address : undefined;

  const always = listOf("::1", ...(bound ? [bound] : []));
  always.addSubnet("127.0.0.0", 8, "ipv4");

  // One address, replaced by each measurement that succeeds. A failed one leaves
  // it: dropping it would refuse real hooks, and it lets nobody new in.
  let measured = new net.BlockList();
  let lastStart = -Infinity;
  const measure = async (to: string): Promise<void> => {
    lastStart = performance.now();
    const source = await arrivesFrom(to);
    if (source) measured = listOf(source);
  };

  // At most one a second, shared. A caller that has to have a new one gets one
  // that starts after it asked, waiting for the slot if need be: the address may
  // have changed since the last one started.
  let next: Promise<void> | undefined;
  const measureAgain = (to: string): Promise<void> =>
    (next ??= new Promise<void>((start) =>
      setTimeout(start, Math.max(0, lastStart + MEASURE_MS - performance.now())),
    ).then(() => {
      next = undefined;
      return measure(to);
    }));

  if (bound) await measure(bound);
  return async (remote) => {
    if (!remote) return false;
    if (inList(always, remote)) return true;
    if (!bound) return false;
    // An old measurement lets nobody in: the address it found may be another
    // machine's by now.
    if (performance.now() - lastStart < MEASURE_MS && inList(measured, remote)) return true;
    await measureAgain(bound);
    return inList(measured, remote);
  };
}
