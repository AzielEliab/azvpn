// ARCH-001 / AUD-072: AZVPN default port 8787 collides with ForgeReceipts.
import assert from "node:assert/strict";
import net from "node:net";
import { describe, it } from "node:test";

import { AzvpnEngine } from "../src/engine.js";
import { listen } from "../src/server.js";

function occupy(port: number): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(port, "127.0.0.1", () => resolve(s));
  });
}

async function freeBase(): Promise<number> {
  for (let i = 0; i < 50; i += 1) {
    const s = await occupy(0);
    const base = (s.address() as net.AddressInfo).port;
    await new Promise((r) => s.close(r));
    if (base > 65000) continue;
    const held: net.Server[] = [];
    let ok = true;
    for (let p = base; p < base + 3; p += 1) {
      try {
        held.push(await occupy(p));
      } catch {
        ok = false;
        break;
      }
    }
    for (const h of held) await new Promise((r) => h.close(r));
    if (ok) return base;
  }
  throw new Error("no free port block");
}

describe("port fallback (AUD-072)", () => {
  it("uses the default port when it is free", async () => {
    const base = await freeBase();
    const srv = await listen({ host: "127.0.0.1", port: base, engine: new AzvpnEngine(), fallback: true });
    try {
      assert.equal(srv.port, base);
    } finally {
      await srv.close();
    }
  });

  it("falls back to the next free port when the default is busy", async () => {
    const base = await freeBase();
    const blocker = await occupy(base);
    try {
      const srv = await listen({ host: "127.0.0.1", port: base, engine: new AzvpnEngine(), fallback: true });
      try {
        assert.equal(srv.port, base + 1);
      } finally {
        await srv.close();
      }
    } finally {
      await new Promise((r) => blocker.close(r));
    }
  });

  it("fails with EADDRINUSE when an explicit port is busy", async () => {
    const base = await freeBase();
    const blocker = await occupy(base);
    try {
      await assert.rejects(
        listen({ host: "127.0.0.1", port: base, engine: new AzvpnEngine(), fallback: false }),
        (err: NodeJS.ErrnoException) => err.code === "EADDRINUSE",
      );
    } finally {
      await new Promise((r) => blocker.close(r));
    }
  });

  it("CLI: explicit --port on a busy port exits non-zero with an accurate message", async () => {
    const { main } = await import("../src/cli.js");
    const base = await freeBase();
    const blocker = await occupy(base);
    const errs: string[] = [];
    const origErr = process.stderr.write.bind(process.stderr);
    const origOut = process.stdout.write.bind(process.stdout);
    process.stderr.write = ((chunk: unknown) => (errs.push(String(chunk)), true)) as typeof process.stderr.write;
    process.stdout.write = ((chunk: unknown) => (errs.push(String(chunk)), true)) as typeof process.stdout.write;
    try {
      const rc = await main(["serve", "--port", String(base)]);
      assert.notEqual(rc, 0);
      assert.match(errs.join(""), /already in use/);
    } finally {
      process.stderr.write = origErr;
      process.stdout.write = origOut;
      await new Promise((r) => blocker.close(r));
    }
  });
});
