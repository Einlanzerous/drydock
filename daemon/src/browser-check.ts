// Where a browser request comes from, when there is no sign-in (DRY-145).
//
// With auth off, any page open in a browser that can reach this port could call
// it: another site's `fetch` or WebSocket, or a site that points its own name at
// the daemon after loading (DNS rebinding), where Origin and Host agree and both
// are the attacker's. So both headers are checked, before any route: `Host` must
// be a name we answer to, and `Origin`, when a browser sends one, a page we
// expect. A password makes all of this unnecessary, and turns it off.
//
// It is about browsers only. curl sends whatever it likes.
//
// Pure apart from the DNS lookup: config.ts parses its settings with this file,
// so nothing here may import it.
import * as dns from "node:dns/promises";
import type { IncomingHttpHeaders } from "node:http";
import * as net from "node:net";

export const ORIGINS_SETTING = "DRYDOCK_ALLOWED_ORIGINS";
export const HOSTS_SETTING = "DRYDOCK_ALLOWED_HOSTS";

/** The ports the shell is served on (dev, prod). Trusted on the daemon's own name. */
const SHELL_PORTS = new Set([5320, 5321]);

const NAME = /^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/;
const AUTHORITY = /^(\[[^\]]*\]|[^\/?#@:\[\]\s]+)(?::(\d{1,5}))?$/;
const ORIGIN = /^(https?):\/\/(.+)$/i;

interface Authority {
  /** Lowercased, one trailing dot removed; IPv6 in brackets, canonical. */
  name: string;
  port?: number;
}

interface Origin {
  /** `scheme://name[:port]`, the default port left out. */
  text: string;
  name: string;
  /** Effective: the scheme's default when none is written. */
  port: number;
  /** The scheme's default, for a `Host` that names no port. */
  defaultPort: number;
}

/** A host name or address without a port, normalised, or null if it isn't one. */
function hostName(raw: string): string | null {
  let name = raw.toLowerCase();
  if (name.startsWith("[")) {
    const inner = name.slice(1, -1);
    if (!name.endsWith("]") || !net.isIPv6(inner)) return null;
    try {
      return new URL(`http://[${inner}]`).hostname;
    } catch {
      return null; // a zone id
    }
  }
  if (name.endsWith(".")) name = name.slice(0, -1);
  return name.length <= 253 && NAME.test(name) ? name : null;
}

function parseAuthority(raw: string): Authority | null {
  const match = AUTHORITY.exec(raw);
  if (!match) return null;
  const name = hostName(match[1]);
  const port = match[2] === undefined ? undefined : Number(match[2]);
  if (!name || (port !== undefined && port > 65535)) return null;
  return { name, port };
}

/** `null`, other schemes and anything with a path are not origins we can match. */
function parseOrigin(raw: string): Origin | null {
  const match = ORIGIN.exec(raw);
  const authority = match && parseAuthority(match[2]);
  if (!match || !authority) return null;
  const scheme = match[1].toLowerCase();
  const defaultPort = scheme === "https" ? 443 : 80;
  const port = authority.port ?? defaultPort;
  const suffix = port === defaultPort ? "" : `:${port}`;
  return { text: `${scheme}://${authority.name}${suffix}`, name: authority.name, port, defaultPort };
}

function isAddress(name: string): boolean {
  return name.startsWith("[") || net.isIPv4(name);
}

/** `localhost`, `127.x` and `::1` are one machine, so one name. */
function oneName(name: string): string {
  const loopback = name === "[::1]" || (net.isIPv4(name) && name.startsWith("127."));
  return loopback ? "localhost" : name;
}

function entries(raw: string | undefined): string[] {
  return (raw ?? "").split(",").map((v) => v.trim()).filter(Boolean);
}

export function parseAllowedOrigins(raw: string | undefined, errors: string[]): string[] {
  const out: string[] = [];
  for (const entry of entries(raw)) {
    const origin = parseOrigin(entry.replace(/\/$/, ""));
    if (origin) out.push(origin.text);
    else {
      errors.push(
        `${ORIGINS_SETTING} has "${entry}", which is not an origin. Write scheme://host[:port], ` +
          `like http://box.lan:8080, separated by commas. There is no "*".`,
      );
    }
  }
  return out;
}

export function parseAllowedHosts(raw: string | undefined, errors: string[]): string[] {
  const out: string[] = [];
  for (const entry of entries(raw)) {
    const name = hostName(net.isIPv6(entry) ? `[${entry}]` : entry);
    if (name) out.push(name);
    else {
      errors.push(
        `${HOSTS_SETTING} has "${entry}", which is not a host name. Write names with no scheme ` +
          `and no port, like box.lan, separated by commas. There is no "*".`,
      );
    }
  }
  return out;
}

/**
 * Whether the bind address keeps other machines out. There, the machine's own
 * names are not trusted: a local network could answer for one, serve a page
 * under it, then point it at 127.0.0.1 and pass both checks.
 */
export async function isLoopbackOnly(host: string): Promise<boolean> {
  if (!host) return false; // listen("") is every interface
  const found = await dns.lookup(host).catch(() => undefined);
  const address = found?.address.replace(/^::ffff:/i, "");
  return address !== undefined && (address === "::1" || (net.isIPv4(address) && address.startsWith("127.")));
}

export interface Refusal {
  code: "host_refused" | "origin_refused";
  /** The sentence the shell's banner prints. */
  message: string;
  /** The setting that would allow it. Absent when none would. */
  setting?: string;
}

export interface BrowserCheckOptions {
  loopbackOnly: boolean;
  /** `os.hostname()`. */
  hostname: string;
  /** DRYDOCK_HOST, as bound. */
  bindHost: string;
  shellUrl?: string;
  allowedOrigins: string[];
  allowedHosts: string[];
  /** Whether text holds a credential: somebody will paste one into a path. */
  secret?: (text: string) => boolean;
  warn: (message: string, fields: Record<string, unknown>) => void;
}

const LOG_EVERY_MS = 60 * 1000;
/** Bounds the limiter's memory; the values in it are chosen by the caller. */
const MAX_LOGGED = 500;

export class BrowserCheck {
  private readonly hosts: Set<string>;
  private readonly origins: Set<string>;
  /** This machine's first label, when its own names are trusted. */
  private readonly label?: string;
  private readonly logged = new Map<string, number>();

  constructor(private readonly options: BrowserCheckOptions) {
    this.hosts = new Set(options.allowedHosts);
    this.origins = new Set(options.allowedOrigins);
    const bound = hostName(options.bindHost);
    if (bound) this.hosts.add(bound);
    // A shell URL may carry a path, and was never required to parse.
    try {
      const shell = new URL(options.shellUrl ?? "");
      const origin = parseOrigin(shell.origin);
      if (origin) {
        this.origins.add(origin.text);
        this.hosts.add(origin.name);
      }
    } catch {
      /* unset, or not a URL */
    }
    const own = options.loopbackOnly ? null : hostName(options.hostname);
    if (own) {
      this.label = own.split(".")[0];
      for (const name of [own, this.label, `${this.label}.local`]) this.hosts.add(name);
    }
  }

  private trustedHost(name: string): boolean {
    if (isAddress(name) || name === "localhost" || name.endsWith(".localhost")) return true;
    if (this.hosts.has(name)) return true;
    // `<hostname>.<tailnet>.ts.net`, any tailnet.
    const parts = name.split(".");
    return parts.length === 4 && parts[0] === this.label && parts[2] === "ts" && parts[3] === "net";
  }

  /**
   * Null to let it through. A missing header passes: browsers always send
   * `Host`, and send `Origin` on everything that could change or read anything
   * across sites.
   */
  check(headers: IncomingHttpHeaders): Refusal | null {
    const { host: rawHost, origin: rawOrigin } = headers;
    let host: Authority | undefined;
    if (rawHost !== undefined) {
      const parsed = parseAuthority(rawHost);
      if (!parsed) {
        return {
          code: "host_refused",
          message: "Drydock refused this request: its Host header is not a host name.",
        };
      }
      if (!this.trustedHost(parsed.name)) {
        return refusal("host_refused", parsed.name, HOSTS_SETTING);
      }
      host = parsed;
    }
    if (rawOrigin === undefined) return null;
    const origin = parseOrigin(rawOrigin);
    if (!origin) {
      return {
        code: "origin_refused",
        message:
          `Drydock refused this page: its origin (${rawOrigin.slice(0, 200)}) is not a web ` +
          `address, so no setting allows it.`,
      };
    }
    if (this.origins.has(origin.text)) return null;
    if (host) {
      if (origin.name === host.name && origin.port === (host.port ?? origin.defaultPort)) return null;
      if (oneName(origin.name) === oneName(host.name) && SHELL_PORTS.has(origin.port)) return null;
    }
    return refusal("origin_refused", origin.text, ORIGINS_SETTING);
  }

  /** One line per origin, host and reason per minute. */
  note(refused: Refusal, headers: IncomingHttpHeaders, url: URL): void {
    const origin = headers.origin?.slice(0, 200);
    const host = headers.host?.slice(0, 200);
    const key = `${refused.code} ${origin} ${host}`;
    const now = Date.now();
    if (now - (this.logged.get(key) ?? -Infinity) < LOG_EVERY_MS) return;
    if (this.logged.size >= MAX_LOGGED) {
      for (const [k, at] of this.logged) {
        if (now - at >= LOG_EVERY_MS) this.logged.delete(k);
      }
      if (this.logged.size >= MAX_LOGGED) return;
    }
    this.logged.set(key, now);
    this.options.warn("browser request refused (DRY-145)", {
      code: refused.code,
      origin,
      host,
      path: this.options.secret?.(url.pathname) ? "(contains a token)" : url.pathname.slice(0, 200),
      allow: refused.setting
        ? `${refused.setting}, only if you recognise it`
        : "no setting allows this",
    });
  }
}

function refusal(code: Refusal["code"], value: string, setting: string): Refusal {
  return {
    code,
    setting,
    message:
      `Drydock refused this page. Only if you recognise ${value}, add it to ${setting} ` +
      `and restart the daemon.`,
  };
}
