import { timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { sha256 } from "@noble/hashes/sha2.js";
import { utf8 } from "./bytes.js";

export const MIN_TOKEN_LEN = 16;
export const DEFAULT_BIND = "127.0.0.1";
export const DEFAULT_PORT = 8787;

export class BindPolicyError extends Error {
  readonly code: string;
  readonly honesty = "SLOT" as const;

  constructor(code: string, message: string) {
    super(message);
    this.name = "BindPolicyError";
    this.code = code;
  }

  toJSON() {
    return { ok: false as const, code: this.code, honesty: this.honesty, note: this.message };
  }
}

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  if (h === "localhost" || h === "::1") return true;
  if (h.startsWith("[") && h.endsWith("]")) return isLoopbackHost(h.slice(1, -1));
  if (h.startsWith("::ffff:")) return isLoopbackHost(h.slice(7));
  const v4 = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) return v4[1] === "127";
  return false;
}

export function tokenMatches(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const a = sha256(utf8(provided));
  const b = sha256(utf8(expected));
  return timingSafeEqual(a, b);
}

export interface BindRequest {
  host: string;
  exposeNonLoopback?: boolean;
  token?: string;
  tls?: boolean;
}

export interface BindPolicy {
  host: string;
  loopback: boolean;
  auth_required: boolean;
  token?: string;
  transport: "http_ws" | "https_ws";
  tls: boolean;
  danger?: string;
}

export function assertBindPolicy(req: BindRequest): BindPolicy {
  const host = req.host.trim() || DEFAULT_BIND;
  const loopback = isLoopbackHost(host);
  const token = req.token?.trim() || undefined;

  if (!loopback && !req.exposeNonLoopback) {
    throw new BindPolicyError(
      "AZVPN-BIND-REFUSED",
      `Non-loopback bind ${host} refused. Default is 127.0.0.1. Pass --expose-non-loopback, --token (or AZVPN_TOKEN), and --tls with a certificate and key. Loopback remains the isolated lab path.`,
    );
  }
  if (!loopback && (!token || token.length < MIN_TOKEN_LEN)) {
    throw new BindPolicyError(
      "AZVPN-AUTH-REQUIRED",
      `Non-loopback bind ${host} requires a bearer token of at least ${MIN_TOKEN_LEN} characters (--token / AZVPN_TOKEN), --expose-non-loopback, and TLS. Unauthenticated exposure is refused.`,
    );
  }
  if (token && token.length < MIN_TOKEN_LEN) {
    throw new BindPolicyError(
      "AZVPN-AUTH-WEAK",
      `Token must be at least ${MIN_TOKEN_LEN} characters.`,
    );
  }
  if (!loopback && !req.tls) {
    throw new BindPolicyError(
      "AZVPN-BIND-TLS-REQUIRED",
      `Non-loopback bind ${host} without TLS is refused. Pass --tls with a certificate and key. Loopback remains the isolated lab path.`,
    );
  }

  return {
    host,
    loopback,
    auth_required: Boolean(token),
    token,
    transport: req.tls ? "https_ws" : "http_ws",
    tls: Boolean(req.tls),
    danger: loopback
      ? undefined
      : "Non-loopback HTTPS bind. Token required in Authorization: Bearer or x-azvpn-token. URL query tokens are refused. Node TLS is classical (HN-DR residual). Prefer loopback.",
  };
}

export function extractToken(headers: IncomingHttpHeaders, queryToken?: string | null): string | undefined {
  if (queryToken != null) {
    throw new BindPolicyError(
      "AZVPN-QUERY-TOKEN-REFUSED",
      "URL query credentials are refused. Send Authorization: Bearer or x-azvpn-token. The query value was not recorded.",
    );
  }
  const auth = header(headers, "authorization");
  if (auth?.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  const named = header(headers, "x-azvpn-token");
  if (named) return named.trim();
  return undefined;
}

function header(headers: IncomingHttpHeaders, name: string): string | undefined {
  const raw = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(raw)) return raw[0];
  return raw;
}
