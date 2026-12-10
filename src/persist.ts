import { scryptSync } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { fromHex, fromUtf8, randomBytes, toHex, utf8, wipeBytes } from "./bytes.js";
import { open as openSeal, seal as sealBytes } from "./crypto.js";
import { AzvpnEngine } from "./engine.js";
import type { HopIdentity } from "./handshake.js";
import type { OnionCircuit } from "./onion.js";
import type { SessionMode } from "./types.js";

const STATE_AAD = "AZVPN-STATE-2";
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const QUARANTINE_MARK = ".quarantine-";

interface WireSession {
  session_id: string;
  peer: string;
  mode: SessionMode;
  opened_at: string;
  closed: boolean;
  session_key_hex: string;
  attach_ticket?: string;
  inbox: { id: string; ciphertext_hex: string; layers: number; created_at: string; plaintext_note?: string }[];
  circuit?: {
    circuit_id: string;
    mode: SessionMode;
    rendezvous_cookie?: string;
    cell_size?: number;
    hops: {
      role: OnionCircuit["hops"][number]["role"];
      identity: HopIdentity;
      client_key_hex: string;
      offer: OnionCircuit["hops"][number]["offer"];
    }[];
  };
}

interface WireState {
  v: 1;
  roster: HopIdentity[];
  sessions: WireSession[];
  rendezvous: Record<string, string[]>;
}

interface KdfParams {
  name: "scrypt";
  salt_hex: string;
  n: number;
  r: number;
  p: number;
}

interface SealedFile {
  v: 2;
  custody: "passphrase" | "local-file";
  kdf?: KdfParams;
  seal: string;
}

export interface StateOptions {
  /** Explicit passphrase. Pass a string to use it. Pass "" or undefined on this property to ignore AZVPN_STATE_PASSPHRASE. Omit the property to read that variable. */
  passphrase?: string;
  /** After a quarantine, start a new state file. The quarantined bytes stay where they are. */
  recover?: boolean;
}

export class StatePersistError extends Error {
  readonly code: string;
  readonly honesty = "SLOT" as const;
  readonly quarantinePath?: string;

  constructor(code: string, message: string, quarantinePath?: string) {
    super(message);
    this.name = "StatePersistError";
    this.code = code;
    this.quarantinePath = quarantinePath;
  }

  toJSON() {
    return {
      ok: false as const,
      code: this.code,
      honesty: this.honesty,
      note: this.message,
      quarantine: this.quarantinePath,
    };
  }
}

class StateDamageError extends Error {
  readonly code = "AZVPN-STATE-DAMAGED";

  constructor(message: string) {
    super(message);
    this.name = "StateDamageError";
  }
}

class StateMissingError extends Error {
  readonly code = "ENOENT";

  constructor() {
    super("AZVPN-STATE-MISSING");
    this.name = "StateMissingError";
  }
}

function aadFor(custody: string): Uint8Array {
  return utf8(`${STATE_AAD}:${custody}`);
}

function resolvePassphrase(opts?: StateOptions): string | undefined {
  if (opts && Object.prototype.hasOwnProperty.call(opts, "passphrase")) {
    const value = opts.passphrase?.trim() ?? "";
    return value.length > 0 ? value : undefined;
  }
  const env = process.env.AZVPN_STATE_PASSPHRASE?.trim() ?? "";
  return env.length > 0 ? env : undefined;
}

function localKeyPath(path: string): string {
  return `${path}.key`;
}

function tightenOwnerOnly(path: string): void {
  try {
    const mode = statSync(path).mode & 0o777;
    if ((mode & 0o077) !== 0) chmodSync(path, 0o600);
  } catch {
    // A mode we cannot read is not a reason to replace the file.
  }
}

function atomicWrite(path: string, data: string): void {
  const dir = dirname(path);
  mkdirSync(dir === "." ? process.cwd() : dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${toHex(randomBytes(6))}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    const buf = Buffer.from(data, "utf8");
    let off = 0;
    while (off < buf.length) {
      const wrote = writeSync(fd, buf, off, buf.length - off);
      if (wrote <= 0) throw new Error("AZVPN-STATE-SHORT-WRITE");
      off += wrote;
    }
    fsyncSync(fd);
  } catch (err) {
    closeSync(fd);
    try {
      unlinkSync(tmp);
    } catch {
      // The live path was not replaced.
    }
    throw err;
  }
  closeSync(fd);
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

function deriveKey(passphrase: string, kdf: KdfParams): Uint8Array {
  if (kdf.name !== "scrypt") throw new StateDamageError("State KDF is not scrypt.");
  if (!Number.isInteger(kdf.n) || kdf.n < 2 || kdf.n > 262144) {
    throw new StateDamageError("State KDF parameter N is not acceptable.");
  }
  if (!Number.isInteger(kdf.r) || kdf.r < 1 || kdf.r > 32) {
    throw new StateDamageError("State KDF parameter r is not acceptable.");
  }
  if (!Number.isInteger(kdf.p) || kdf.p < 1 || kdf.p > 8) {
    throw new StateDamageError("State KDF parameter p is not acceptable.");
  }
  let salt: Uint8Array;
  try {
    salt = fromHex(kdf.salt_hex);
  } catch {
    throw new StateDamageError("State KDF salt is not hex.");
  }
  if (salt.length < 16 || salt.length > 64) throw new StateDamageError("State KDF salt length is not acceptable.");
  const derived = scryptSync(passphrase, salt, 32, {
    N: kdf.n,
    r: kdf.r,
    p: kdf.p,
    maxmem: 64 * 1024 * 1024,
  });
  const key = new Uint8Array(derived);
  derived.fill(0);
  return key;
}

function readOrCreateLocalKey(path: string): Uint8Array {
  const keyPath = localKeyPath(path);
  if (!existsSync(keyPath)) {
    const created = randomBytes(32);
    atomicWrite(keyPath, `${toHex(created)}\n`);
    return created;
  }
  tightenOwnerOnly(keyPath);
  let hex = "";
  try {
    hex = readFileSync(keyPath, "utf8").trim();
  } catch {
    throw new StatePersistError(
      "AZVPN-STATE-LOCKED",
      "The local state key file could not be read. The state file was not replaced.",
    );
  }
  let key: Uint8Array;
  try {
    key = fromHex(hex);
  } catch {
    throw new StatePersistError(
      "AZVPN-STATE-LOCKED",
      "The local state key file is not a hex key. The state file was not replaced.",
    );
  }
  if (key.length !== 32) {
    throw new StatePersistError(
      "AZVPN-STATE-LOCKED",
      "The local state key file is not a 32-byte key. The state file was not replaced.",
    );
  }
  return key;
}

function toWire(engine: AzvpnEngine): WireState {
  return {
    v: 1,
    roster: engine.roster,
    sessions: [...engine.sessions.values()].map((s) => ({
      session_id: s.session_id,
      peer: s.peer,
      mode: s.mode,
      opened_at: s.opened_at,
      closed: s.closed,
      session_key_hex: toHex(s.session_key),
      attach_ticket: s.attach_ticket,
      inbox: s.inbox,
      circuit: s.circuit
        ? {
            circuit_id: s.circuit.circuit_id,
            mode: s.circuit.mode,
            rendezvous_cookie: s.circuit.rendezvous_cookie,
            cell_size: s.circuit.cell_size,
            hops: s.circuit.hops.map((h) => ({
              role: h.role,
              identity: h.identity,
              client_key_hex: toHex(h.client_key),
              offer: h.offer,
            })),
          }
        : undefined,
    })),
    rendezvous: Object.fromEntries([...engine.rendezvous.entries()].map(([k, v]) => [k, [...v]])),
  };
}

function assertWire(value: unknown): WireState {
  if (!value || typeof value !== "object") throw new StateDamageError("State document is not an object.");
  const v = value as Partial<WireState>;
  if (v.v !== 1 || !Array.isArray(v.roster) || !Array.isArray(v.sessions)) {
    throw new StateDamageError("State document is not an engine record.");
  }
  for (const session of v.sessions) {
    if (!session || typeof session.session_id !== "string" || typeof session.session_key_hex !== "string") {
      throw new StateDamageError("State session record is missing its session key.");
    }
    if (session.circuit) {
      if (!Array.isArray(session.circuit.hops)) throw new StateDamageError("State circuit hops are missing.");
      for (const hop of session.circuit.hops) {
        if (!hop || typeof hop.client_key_hex !== "string" || !hop.identity) {
          throw new StateDamageError("State hop is missing its client key.");
        }
      }
    }
  }
  return {
    v: 1,
    roster: v.roster,
    sessions: v.sessions,
    rendezvous: v.rendezvous ?? {},
  };
}

function materialize(wire: WireState): AzvpnEngine {
  const engine = new AzvpnEngine({ roster: wire.roster });
  for (const s of wire.sessions) {
    engine.sessions.set(s.session_id, {
      session_id: s.session_id,
      peer: s.peer,
      mode: s.mode,
      opened_at: s.opened_at,
      closed: s.closed,
      session_key: fromHex(s.session_key_hex),
      attach_ticket: s.attach_ticket,
      inbox: s.inbox ?? [],
      circuit: s.circuit
        ? {
            circuit_id: s.circuit.circuit_id,
            mode: s.circuit.mode,
            rendezvous_cookie: s.circuit.rendezvous_cookie,
            cell_size: s.circuit.cell_size ?? 512,
            hops: s.circuit.hops.map((h) => ({
              role: h.role,
              identity: h.identity,
              client_key: fromHex(h.client_key_hex),
              offer: h.offer,
            })),
          }
        : undefined,
    });
  }
  for (const [cookie, ids] of Object.entries(wire.rendezvous ?? {})) {
    engine.rendezvous.set(cookie, new Set(ids));
  }
  return engine;
}

function engineFromWire(wire: WireState): AzvpnEngine {
  try {
    return materialize(wire);
  } catch (err) {
    if (err instanceof StateDamageError || err instanceof StatePersistError) throw err;
    throw new StateDamageError("State record could not be read.");
  }
}

function assertSealed(value: unknown): SealedFile {
  if (!value || typeof value !== "object") throw new StateDamageError("Sealed state is not an object.");
  const rec = value as Partial<SealedFile>;
  if (rec.v !== 2 || typeof rec.seal !== "string" || (rec.custody !== "passphrase" && rec.custody !== "local-file")) {
    throw new StateDamageError("Sealed state header is not valid.");
  }
  if (rec.custody === "passphrase") {
    const kdf = rec.kdf;
    if (!kdf || kdf.name !== "scrypt" || typeof kdf.salt_hex !== "string") {
      throw new StateDamageError("Passphrase-sealed state is missing its KDF header.");
    }
  }
  return rec as SealedFile;
}

function openOuter(path: string, file: SealedFile, opts?: StateOptions): AzvpnEngine {
  const passphrase = resolvePassphrase(opts);
  let key: Uint8Array | undefined;
  try {
    if (file.custody === "passphrase") {
      if (!passphrase || !file.kdf) {
        throw new StatePersistError(
          "AZVPN-STATE-LOCKED",
          "This state file is sealed with a passphrase. Set AZVPN_STATE_PASSPHRASE. The file was not replaced.",
        );
      }
      key = deriveKey(passphrase, file.kdf);
    } else if (!existsSync(localKeyPath(path))) {
      throw new StatePersistError(
        "AZVPN-STATE-LOCKED",
        "The local state key file is missing. The state file was not replaced.",
      );
    } else {
      key = readOrCreateLocalKey(path);
    }
    let plain: Uint8Array;
    try {
      plain = openSeal(key, file.seal, aadFor(file.custody));
    } catch {
      throw new StatePersistError(
        "AZVPN-STATE-LOCKED",
        "State seal did not open. The file was not replaced.",
      );
    }
    try {
      let inner: unknown;
      try {
        inner = JSON.parse(fromUtf8(plain));
      } catch {
        throw new StateDamageError("Sealed state opened to a record that is not JSON.");
      }
      return engineFromWire(assertWire(inner));
    } finally {
      wipeBytes(plain);
    }
  } finally {
    wipeBytes(key);
  }
}

function parseStateText(path: string, text: string, opts?: StateOptions): AzvpnEngine {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new StateDamageError("State file is not JSON.");
  }
  if (!parsed || typeof parsed !== "object") throw new StateDamageError("State file is not a JSON object.");
  const version = (parsed as { v?: unknown }).v;
  if (version === 1) return engineFromWire(assertWire(parsed));
  if (version === 2) return openOuter(path, assertSealed(parsed), opts);
  throw new StateDamageError("State file version is not recognized.");
}

type PriorCustody = "absent" | "damaged" | "v1" | "passphrase" | "local-file";

function existingCustody(path: string): PriorCustody {
  if (!existsSync(path)) return "absent";
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return "damaged";
  }
  try {
    const parsed = JSON.parse(text) as { v?: unknown; custody?: unknown };
    if (parsed?.v === 2 && parsed.custody === "passphrase") return "passphrase";
    if (parsed?.v === 2 && parsed.custody === "local-file") return "local-file";
    if (parsed?.v === 1) return "v1";
    return "damaged";
  } catch {
    return "damaged";
  }
}

function passphraseStillOpens(path: string, passphrase: string): { key: Uint8Array; kdf: KdfParams } {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as SealedFile;
  if (!parsed.kdf) {
    throw new StatePersistError(
      "AZVPN-STATE-LOCKED",
      "Passphrase-sealed state is missing its KDF header. The file was not replaced.",
    );
  }
  const key = deriveKey(passphrase, parsed.kdf);
  try {
    const plain = openSeal(key, parsed.seal, aadFor("passphrase"));
    wipeBytes(plain);
  } catch {
    wipeBytes(key);
    throw new StatePersistError(
      "AZVPN-STATE-LOCKED",
      "State passphrase did not open the seal. The file was not replaced.",
    );
  }
  return { key, kdf: parsed.kdf };
}

export function saveEngine(path: string, engine: AzvpnEngine, opts?: StateOptions): void {
  const prior = existingCustody(path);
  if (prior === "damaged") {
    throw new StatePersistError(
      "AZVPN-STATE-QUARANTINED",
      "Refusing to overwrite a state file that is not a readable state document. The file was not replaced.",
    );
  }
  const passphrase = resolvePassphrase(opts);
  if (prior === "passphrase" && !passphrase) {
    throw new StatePersistError(
      "AZVPN-STATE-LOCKED",
      "Refusing to rewrite a passphrase-sealed state without the passphrase. The file was not replaced.",
    );
  }

  const wire = toWire(engine);
  const plain = utf8(JSON.stringify(wire));
  let key: Uint8Array | undefined;
  try {
    let custody: SealedFile["custody"];
    let kdf: KdfParams | undefined;
    if (passphrase) {
      custody = "passphrase";
      if (prior === "passphrase") {
        const opened = passphraseStillOpens(path, passphrase);
        key = opened.key;
        kdf = opened.kdf;
      } else {
        const salt = randomBytes(16);
        kdf = { name: "scrypt", salt_hex: toHex(salt), n: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P };
        key = deriveKey(passphrase, kdf);
      }
    } else {
      custody = "local-file";
      key = readOrCreateLocalKey(path);
    }
    const sealed: SealedFile = {
      v: 2,
      custody,
      seal: sealBytes(key, plain, aadFor(custody)),
    };
    if (kdf) sealed.kdf = kdf;
    atomicWrite(path, `${JSON.stringify(sealed, null, 2)}\n`);
    if (custody === "passphrase" && existsSync(localKeyPath(path))) {
      try {
        unlinkSync(localKeyPath(path));
      } catch {
        // The state file is already passphrase-sealed. A leftover sibling key no longer opens it.
      }
    }
  } finally {
    wipeBytes(key, plain);
  }
}

export function loadEngine(path: string, opts?: StateOptions): AzvpnEngine {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new StateMissingError();
    throw new StatePersistError(
      "AZVPN-STATE-UNREADABLE",
      "State file could not be read. It was not replaced.",
    );
  }
  tightenOwnerOnly(path);
  return parseStateText(path, text, opts);
}

export function quarantinesFor(path: string): string[] {
  const dir = dirname(path);
  const prefix = `${basename(path)}${QUARANTINE_MARK}`;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.startsWith(prefix))
    .map((name) => join(dir, name))
    .sort();
}

function quarantineState(path: string): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\./g, "");
  for (let attempt = 0; attempt < 5; attempt++) {
    const dest = `${path}${QUARANTINE_MARK}${stamp}-${toHex(randomBytes(4))}`;
    if (existsSync(dest)) continue;
    renameSync(path, dest);
    return dest;
  }
  throw new StatePersistError(
    "AZVPN-STATE-QUARANTINED",
    "Could not choose a quarantine name. The state file was not replaced.",
  );
}

export function withState<T>(path: string | undefined, fn: (engine: AzvpnEngine) => T, opts?: StateOptions): T {
  if (!path) {
    return fn(new AzvpnEngine());
  }
  let engine: AzvpnEngine;
  try {
    engine = loadEngine(path, opts);
  } catch (err) {
    if (err instanceof StateMissingError) {
      const held = quarantinesFor(path);
      if (held.length > 0 && !opts?.recover) {
        throw new StatePersistError(
          "AZVPN-STATE-RECOVERY-REQUIRED",
          `Damaged state was quarantined at ${held[0]}. Original bytes were kept and no new state file was written. Pass --recover-state to start a new file.`,
          held[0],
        );
      }
      engine = new AzvpnEngine();
    } else if (err instanceof StateDamageError) {
      const quarantinePath = quarantineState(path);
      if (!opts?.recover) {
        throw new StatePersistError(
          "AZVPN-STATE-QUARANTINED",
          `State file could not be loaded. Original bytes were moved to ${quarantinePath} and were not replaced. Pass --recover-state to start a new file.`,
          quarantinePath,
        );
      }
      engine = new AzvpnEngine();
    } else {
      throw err;
    }
  }
  try {
    return fn(engine);
  } finally {
    saveEngine(path, engine, opts);
  }
}
