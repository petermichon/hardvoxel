import { describe, expect, test } from "bun:test";

import { createTokenRecord, hasScope, parseBearerToken, verifyToken } from "../src/daemon/auth.js";

function recordFor(overrides = {}) {
  const token = createTokenRecord({ name: "test", scopes: ["deploy", "read"] });
  const parsed = parseBearerToken(`Bearer ${token.token}`);

  return {
    parsed,
    row: {
      hash: token.hash,
      expires_at: token.expiresAt,
      revoked_at: null,
      scopes: JSON.stringify(token.scopes),
      ...overrides,
    },
  };
}

describe("bearer tokens", () => {
  test("accepts a valid token", () => {
    const { parsed, row } = recordFor();
    expect(parsed).not.toBeNull();
    expect(verifyToken(row, parsed.secret)).toBe(true);
  });

  test("rejects an expired token", () => {
    const { parsed, row } = recordFor({
      expires_at: new Date(Date.now() - 1_000).toISOString(),
    });
    expect(verifyToken(row, parsed.secret)).toBe(false);
  });

  test("rejects a revoked token", () => {
    const { parsed, row } = recordFor({ revoked_at: new Date().toISOString() });
    expect(verifyToken(row, parsed.secret)).toBe(false);
  });

  test("rejects a wrong secret", () => {
    const { row } = recordFor();
    expect(verifyToken(row, "not-the-secret")).toBe(false);
  });

  test("checks scopes from the stored JSON", () => {
    const { row } = recordFor();
    expect(hasScope(row, "deploy")).toBe(true);
    expect(hasScope(row, "read")).toBe(true);
    expect(hasScope(row, "admin")).toBe(false);
    expect(hasScope({ ...row, scopes: "not-json" }, "read")).toBe(false);
  });

  test("rejects malformed bearer headers", () => {
    expect(parseBearerToken(undefined)).toBeNull();
    expect(parseBearerToken("Basic abc")).toBeNull();
    expect(parseBearerToken("Bearer hv_bad")).toBeNull();
  });
});
