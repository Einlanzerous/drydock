// The rule for where a browser request comes from (DRY-145). browser-check.ts
// imports no config, so it needs no scratch environment.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BrowserCheck, type BrowserCheckOptions, isLoopbackOnly, parseAllowedHosts, parseAllowedOrigins,
} from "../src/browser-check.js";

function rule(options: Partial<BrowserCheckOptions> = {}) {
  const check = new BrowserCheck({
    loopbackOnly: false,
    hostname: "drybox",
    bindHost: "0.0.0.0",
    allowedOrigins: [],
    allowedHosts: [],
    warn: () => {},
    ...options,
  });
  return (host?: string, origin?: string) => check.check({ host, origin })?.code ?? "ok";
}

test("own names, however os.hostname() writes them", () => {
  for (const hostname of ["drybox", "DryBox.local", "drybox.corp.example", "Drybox.Corp.Example."]) {
    const check = rule({ hostname });
    for (const name of ["drybox", "DRYBOX.", "drybox.local", "drybox.LOCAL.:4317", "drybox.tail1.ts.net", hostname]) {
      assert.equal(check(name), "ok", `${hostname}: ${name}`);
    }
    for (const name of ["drybox2", "drybox..", "drybox.ts.net", "a.drybox.tail1.ts.net", "drybox.tail1.ts.net.evil"]) {
      assert.equal(check(name), "host_refused", `${hostname}: ${name}`);
    }
  }
});

test("loopback-only trusts no name of the machine's", () => {
  const check = rule({ loopbackOnly: true, hostname: "drybox.corp.example" });
  for (const name of ["drybox", "drybox.local", "drybox.corp.example", "drybox.tail1.ts.net"]) {
    assert.equal(check(name), "host_refused", name);
  }
  for (const name of ["127.0.0.1:4317", "[::1]:4317", "localhost", "a.localhost", "192.168.0.4", undefined]) {
    assert.equal(check(name), "ok", String(name));
  }
});

test("what counts as loopback-only", async () => {
  for (const host of ["127.0.0.1", "127.9.9.9", "::1", "localhost", "::ffff:127.0.0.1"]) {
    assert.equal(await isLoopbackOnly(host), true, host);
  }
  for (const host of ["0.0.0.0", "::", "", "192.0.2.1"]) {
    assert.equal(await isLoopbackOnly(host), false, host);
  }
});

test("a Host without a port takes the Origin's default", () => {
  const check = rule();
  assert.equal(check("drybox", "https://drybox"), "ok");
  assert.equal(check("drybox", "http://drybox"), "ok");
  assert.equal(check("drybox:443", "https://drybox"), "ok");
  assert.equal(check("drybox:443", "http://drybox"), "origin_refused");
  assert.equal(check("drybox", "http://drybox:8443"), "origin_refused");
});

test("the shell's ports, on the daemon's own name only", () => {
  const check = rule();
  assert.equal(check("127.0.0.1:4317", "http://localhost:5320"), "ok");
  assert.equal(check("localhost:4317", "http://127.0.0.2:5321"), "ok");
  assert.equal(check("192.0.2.1:4318", "http://192.0.2.1:5321"), "ok");
  assert.equal(check("192.0.2.1:4318", "http://192.0.2.2:5321"), "origin_refused");
  assert.equal(check("drybox:4318", "http://drybox:5322"), "origin_refused");
  assert.equal(check(undefined, "http://drybox:5321"), "origin_refused");
});

test("settings are normalised, and what doesn't parse is an error", () => {
  const errors: string[] = [];
  assert.deepEqual(
    parseAllowedOrigins(" HTTP://Box.LAN.:80/ ,https://a.example:8443,, http://[0:0:0:0:0:0:0:1]:9", errors),
    ["http://box.lan", "https://a.example:8443", "http://[::1]:9"],
  );
  assert.deepEqual(parseAllowedHosts("Box.LAN., ::1, [fe80::1], 10.0.0.1", errors), [
    "box.lan", "[::1]", "[fe80::1]", "10.0.0.1",
  ]);
  assert.deepEqual(errors, []);
  for (const bad of ["*", "null", "box.lan", "file:///x", "http://a b", "http://u@box", "http://box/?q"]) {
    const found: string[] = [];
    parseAllowedOrigins(bad, found);
    assert.equal(found.length, 1, bad);
  }
  for (const bad of ["*", "*.lan", "box:80", "http://box", "a b", "box/x"]) {
    const found: string[] = [];
    parseAllowedHosts(bad, found);
    assert.equal(found.length, 1, bad);
  }
});

test("a shell URL with a path trusts its origin and host; one that isn't a URL, nothing", () => {
  const check = rule({ shellUrl: "https://desk.example/drydock#x" });
  assert.equal(check("desk.example", "https://desk.example"), "ok");
  assert.equal(check("127.0.0.1", "https://desk.example"), "ok");
  assert.equal(rule({ shellUrl: "desk.example" })("desk.example"), "host_refused");
});
