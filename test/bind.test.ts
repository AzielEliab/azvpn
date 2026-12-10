import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertBindPolicy, BindPolicyError, extractToken, isLoopbackHost, tokenMatches } from "../src/bind.js";

describe("query credentials", () => {
  it("refuses a URL query token and does not echo it", () => {
    const secret = "query-credential-do-not-record";
    assert.throws(
      () => extractToken({ authorization: `Bearer ${secret}` }, secret),
      (err: unknown) => {
        assert.ok(err instanceof BindPolicyError);
        assert.equal(err.code, "AZVPN-QUERY-TOKEN-REFUSED");
        assert.equal(err.message.includes(secret), false);
        assert.equal(JSON.stringify(err.toJSON()).includes(secret), false);
        return true;
      },
    );
    assert.throws(
      () => extractToken({}, ""),
      (err: unknown) => err instanceof BindPolicyError && err.code === "AZVPN-QUERY-TOKEN-REFUSED",
    );
    assert.equal(extractToken({ authorization: "Bearer header-token-ok-1" }, null), "header-token-ok-1");
    assert.equal(extractToken({ "x-azvpn-token": "header-token-ok-1" }, undefined), "header-token-ok-1");
  });
});

describe("bind policy", () => {
  it("treats 127/8 and localhost as loopback", () => {
    assert.equal(isLoopbackHost("127.0.0.1"), true);
    assert.equal(isLoopbackHost("127.1.2.3"), true);
    assert.equal(isLoopbackHost("localhost"), true);
    assert.equal(isLoopbackHost("::1"), true);
    assert.equal(isLoopbackHost("::ffff:127.0.0.1"), true);
    assert.equal(isLoopbackHost("0.0.0.0"), false);
    assert.equal(isLoopbackHost("::"), false);
    assert.equal(isLoopbackHost("192.168.1.9"), false);
  });

  it("allows loopback without token", () => {
    const policy = assertBindPolicy({ host: "127.0.0.1" });
    assert.equal(policy.loopback, true);
    assert.equal(policy.auth_required, false);
    assert.equal(policy.tls, false);
    assert.equal(policy.transport, "http_ws");
    const tlsPolicy = assertBindPolicy({ host: "127.0.0.1", tls: true });
    assert.equal(tlsPolicy.tls, true);
    assert.equal(tlsPolicy.transport, "https_ws");
  });

  it("refuses non-loopback without explicit opt-in", () => {
    assert.throws(
      () => assertBindPolicy({ host: "0.0.0.0" }),
      (err: unknown) => err instanceof BindPolicyError && err.code === "AZVPN-BIND-REFUSED",
    );
  });

  it("refuses non-loopback opt-in without a strong token", () => {
    assert.throws(
      () => assertBindPolicy({ host: "0.0.0.0", exposeNonLoopback: true }),
      (err: unknown) => err instanceof BindPolicyError && err.code === "AZVPN-AUTH-REQUIRED",
    );
    assert.throws(
      () => assertBindPolicy({ host: "0.0.0.0", exposeNonLoopback: true, token: "short" }),
      (err: unknown) => err instanceof BindPolicyError && err.code === "AZVPN-AUTH-REQUIRED",
    );
  });

  it("refuses non-loopback lab bind without TLS", () => {
    assert.throws(
      () =>
        assertBindPolicy({
          host: "0.0.0.0",
          exposeNonLoopback: true,
          token: "sixteen-chars-ok",
        }),
      (err: unknown) => err instanceof BindPolicyError && err.code === "AZVPN-BIND-TLS-REQUIRED",
    );
    assert.throws(
      () =>
        assertBindPolicy({
          host: "192.168.1.9",
          exposeNonLoopback: true,
          token: "sixteen-chars-ok",
          tls: false,
        }),
      (err: unknown) => err instanceof BindPolicyError && err.code === "AZVPN-BIND-TLS-REQUIRED",
    );
  });

  it("allows non-loopback only with opt-in, token, and TLS", () => {
    const policy = assertBindPolicy({
      host: "0.0.0.0",
      exposeNonLoopback: true,
      token: "sixteen-chars-ok",
      tls: true,
    });
    assert.equal(policy.loopback, false);
    assert.equal(policy.auth_required, true);
    assert.equal(policy.tls, true);
    assert.equal(policy.transport, "https_ws");
    assert.ok(policy.danger);
    assert.doesNotMatch(policy.danger ?? "", /token=/);
    assert.equal(tokenMatches("sixteen-chars-ok", policy.token!), true);
    assert.equal(tokenMatches("wrong-token-here1", policy.token!), false);
  });
});
