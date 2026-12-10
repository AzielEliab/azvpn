import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { toHex } from "../src/bytes.js";
import { AzvpnEngine } from "../src/engine.js";
import { loadEngine, saveEngine, StatePersistError, withState } from "../src/persist.js";

function sealedFixture(): {
  engine: AzvpnEngine;
  id: string;
  peer: string;
  ticket: string;
  sessionKey: string;
  hopKey: string;
  kemSecret: string;
  rosterSecret: string;
} {
  const engine = new AzvpnEngine();
  const peer = "seal-peer";
  const opened = engine.dispatch("open", { peer, mode: "onion" });
  const id = String(opened.session_id);
  const attached = engine.dispatch("attach", { session_id: id });
  const rec = engine.sessions.get(id)!;
  return {
    engine,
    id,
    peer,
    ticket: String(attached.ticket),
    sessionKey: toHex(rec.session_key),
    hopKey: toHex(rec.circuit!.hops[0]!.client_key),
    kemSecret: rec.circuit!.hops[0]!.identity.mlkem_secret_hex,
    rosterSecret: engine.roster[0]!.x25519_secret_hex,
  };
}

function assertSecretsAbsent(raw: string, secrets: string[]): void {
  for (const secret of secrets) {
    assert.equal(raw.includes(secret), false, "state file exposed a protected secret");
  }
}

describe("SEC-064 state sealing", () => {
  it("keeps session, hop, and ticket secrets out of a passphrase-sealed state file", () => {
    const dir = mkdtempSync(join(tmpdir(), "azvpn-seal-"));
    const path = join(dir, "state.json");
    const passphrase = "higher-assurance-passphrase";
    const fixture = sealedFixture();
    const secrets = [fixture.ticket, fixture.sessionKey, fixture.hopKey, fixture.kemSecret, fixture.rosterSecret, fixture.peer];

    saveEngine(path, fixture.engine, { passphrase });
    const raw = readFileSync(path, "utf8");
    const body = JSON.parse(raw) as { v: number; custody: string; kdf?: { name: string }; seal: string };
    assert.equal(body.v, 2);
    assert.equal(body.custody, "passphrase");
    assert.equal(body.kdf?.name, "scrypt");
    assert.equal(typeof body.seal, "string");
    assertSecretsAbsent(raw, secrets);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(existsSync(`${path}.key`), false);

    assert.throws(
      () => loadEngine(path, { passphrase: undefined }),
      (err: unknown) => err instanceof StatePersistError && err.code === "AZVPN-STATE-LOCKED",
    );
    assert.equal(readFileSync(path, "utf8"), raw);

    const loaded = loadEngine(path, { passphrase });
    const rec = loaded.sessions.get(fixture.id)!;
    assert.equal(toHex(rec.session_key), fixture.sessionKey);
    assert.equal(rec.attach_ticket, fixture.ticket);
    assert.equal(toHex(rec.circuit!.hops[0]!.client_key), fixture.hopKey);
    assert.equal(rec.circuit!.hops[0]!.identity.mlkem_secret_hex, fixture.kemSecret);
    assert.equal(loaded.roster[0]!.x25519_secret_hex, fixture.rosterSecret);
  });

  it("seals the same secrets when custody is a sibling key file", () => {
    const dir = mkdtempSync(join(tmpdir(), "azvpn-local-"));
    const path = join(dir, "state.json");
    const fixture = sealedFixture();
    const secrets = [fixture.ticket, fixture.sessionKey, fixture.hopKey, fixture.kemSecret, fixture.rosterSecret];
    saveEngine(path, fixture.engine, { passphrase: undefined });
    const raw = readFileSync(path, "utf8");
    const keyHex = readFileSync(`${path}.key`, "utf8").trim();
    const body = JSON.parse(raw) as { custody: string };
    assert.equal(body.custody, "local-file");
    assertSecretsAbsent(raw, [...secrets, keyHex]);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(`${path}.key`).mode & 0o777, 0o600);

    const loaded = loadEngine(path, { passphrase: undefined });
    assert.equal(loaded.sessions.get(fixture.id)!.attach_ticket, fixture.ticket);

    const before = readFileSync(path);
    writeFileSync(`${path}.key`, "");
    assert.throws(
      () => loadEngine(path, { passphrase: undefined }),
      (err: unknown) => err instanceof StatePersistError && err.code === "AZVPN-STATE-LOCKED",
    );
    assert.deepEqual(readFileSync(path), before);
  });
});

describe("version 1 state files", () => {
  it("loads a plaintext file once and rewrites it sealed", () => {
    const dir = mkdtempSync(join(tmpdir(), "azvpn-v1-"));
    const path = join(dir, "state.json");
    const sessionKey = "ab".repeat(32);
    const ticket = "tkt_migrate_ticket_value";
    writeFileSync(
      path,
      JSON.stringify({
        v: 1,
        roster: [],
        sessions: [
          {
            session_id: "sess_migrate",
            peer: "old",
            mode: "http_ws",
            opened_at: "2026-01-01T00:00:00.000Z",
            closed: false,
            session_key_hex: sessionKey,
            attach_ticket: ticket,
            inbox: [],
          },
        ],
        rendezvous: {},
      }),
    );
    const loaded = loadEngine(path, { passphrase: "migrate-pass" });
    assert.equal(toHex(loaded.sessions.get("sess_migrate")!.session_key), sessionKey);
    assert.equal(loaded.sessions.get("sess_migrate")!.attach_ticket, ticket);
    saveEngine(path, loaded, { passphrase: "migrate-pass" });
    const sealed = readFileSync(path, "utf8");
    assert.equal(sealed.includes(sessionKey), false);
    assert.equal(sealed.includes(ticket), false);
    assert.equal(JSON.parse(sealed).custody, "passphrase");
    const again = loadEngine(path, { passphrase: "migrate-pass" });
    assert.equal(toHex(again.sessions.get("sess_migrate")!.session_key), sessionKey);
  });
});

describe("SEC-067 state recovery", () => {
  it("quarantines a damaged state file and does not replace it", () => {
    const dir = mkdtempSync(join(tmpdir(), "azvpn-q-"));
    const path = join(dir, "state.json");
    const fixture = sealedFixture();
    saveEngine(path, fixture.engine, { passphrase: "keep-me" });
    const sealed = readFileSync(path);
    const damaged = Buffer.from("{ this is not json");
    writeFileSync(path, damaged);

    assert.throws(
      () => withState(path, () => {
        throw new Error("must not run on damaged state");
      }, { passphrase: "keep-me" }),
      (err: unknown) => err instanceof StatePersistError && err.code === "AZVPN-STATE-QUARANTINED",
    );
    assert.equal(existsSync(path), false);
    const names = readdirSync(dir).filter((name) => name.includes(".quarantine-"));
    assert.equal(names.length, 1);
    assert.deepEqual(readFileSync(join(dir, names[0]!)), damaged);

    assert.throws(
      () => withState(path, () => 1, { passphrase: "keep-me" }),
      (err: unknown) => err instanceof StatePersistError && err.code === "AZVPN-STATE-RECOVERY-REQUIRED",
    );
    assert.equal(existsSync(path), false);
    assert.deepEqual(readFileSync(join(dir, names[0]!)), damaged);

    withState(path, (engine) => {
      assert.equal(engine.sessions.size, 0);
      return engine;
    }, { passphrase: "keep-me", recover: true });
    assert.equal(existsSync(path), true);
    assert.deepEqual(readFileSync(join(dir, names[0]!)), damaged);
    assert.equal(readFileSync(path).equals(damaged), false);
    assert.equal(readFileSync(path).equals(sealed), false);
  });

  it("leaves a locked seal in place when the passphrase is wrong", () => {
    const dir = mkdtempSync(join(tmpdir(), "azvpn-lock-"));
    const path = join(dir, "state.json");
    saveEngine(path, sealedFixture().engine, { passphrase: "correct-passphrase" });
    const before = readFileSync(path);
    assert.throws(
      () => withState(path, () => 1, { passphrase: "wrong-passphrase" }),
      (err: unknown) => err instanceof StatePersistError && err.code === "AZVPN-STATE-LOCKED",
    );
    assert.deepEqual(readFileSync(path), before);
    assert.equal(readdirSync(dir).some((name) => name.includes(".quarantine-")), false);
    assert.throws(
      () => saveEngine(path, new AzvpnEngine(), { passphrase: "wrong-passphrase" }),
      (err: unknown) => err instanceof StatePersistError && err.code === "AZVPN-STATE-LOCKED",
    );
    assert.deepEqual(readFileSync(path), before);
  });

  it("does not overwrite damaged bytes from saveEngine", () => {
    const dir = mkdtempSync(join(tmpdir(), "azvpn-save-"));
    const path = join(dir, "state.json");
    const damaged = Buffer.from("truncated");
    writeFileSync(path, damaged);
    assert.throws(
      () => saveEngine(path, new AzvpnEngine(), { passphrase: undefined }),
      (err: unknown) => err instanceof StatePersistError && err.code === "AZVPN-STATE-QUARANTINED",
    );
    assert.deepEqual(readFileSync(path), damaged);
  });
});
