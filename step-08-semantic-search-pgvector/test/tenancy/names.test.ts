import { describe, expect, it } from "vitest";
import { parseEnvelope, type TenantContext, tenantKey, tenantObjectName, toEnvelope } from "../../src/tenant";

const A: TenantContext = { orgId: "orgA", userId: "userA", role: "admin", tier: "shared", database: null, requestId: "req-1" };
const B: TenantContext = { orgId: "orgB", userId: "userA", role: "member", tier: "shared", database: null, requestId: "req-2" };

describe("tenantKey", () => {
  it("starts every KV key with the company", () => {
    expect(tenantKey(A, "settings")).toBe("org:orgA:settings");
    expect(tenantKey(A, "user", A.userId, "draft")).toBe("org:orgA:user:userA:draft");
  });

  it("gives two companies different keys for the same parts", () => {
    expect(tenantKey(A, "settings")).not.toBe(tenantKey(B, "settings"));
  });

  it("refuses a part that could fake a separator or collide", () => {
    // Without this check, company A could build "org:orgA:x:org:orgB:settings"-style
    // keys that look like they cross into another company's prefix.
    expect(() => tenantKey(A, "settings:org:orgB")).toThrow(/can't contain ":"/);
    expect(() => tenantKey(A, "")).toThrow(/can't be empty/);
    expect(() => tenantKey(A)).toThrow(/at least one part/);
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow(/can't be empty/);
  });
});

describe("tenantObjectName", () => {
  it("names a per-person object by company and user", () => {
    expect(tenantObjectName(A)).toBe("org:orgA:user:userA");
  });

  it("names a company-wide object by company alone", () => {
    expect(tenantObjectName(A, "company")).toBe("org:orgA");
  });

  it("keeps the same person apart in two companies", () => {
    // Same userId, different company: different objects, so a draft started
    // while connected to A is never visible while connected to B.
    expect(tenantObjectName(A)).not.toBe(tenantObjectName(B));
  });
});

describe("TenantEnvelope", () => {
  it("carries only the company, the person and the request", () => {
    const envelope = toEnvelope(A);
    expect(envelope).toEqual({ orgId: "orgA", userId: "userA", requestId: "req-1" });
    // Never the role: a later handler must re-check the person's current role.
    expect(envelope).not.toHaveProperty("role");
  });

  it("round-trips through JSON, as a queue message would", () => {
    expect(parseEnvelope(JSON.parse(JSON.stringify(toEnvelope(A))))).toEqual(toEnvelope(A));
  });

  it("refuses a message with a missing or extra field instead of guessing a company", () => {
    expect(() => parseEnvelope({ userId: "userA", requestId: "r" })).toThrow();
    expect(() => parseEnvelope({ orgId: "", userId: "userA", requestId: "r" })).toThrow();
    expect(() => parseEnvelope({ ...toEnvelope(A), role: "admin" })).toThrow();
    expect(() => parseEnvelope("org:orgA")).toThrow();
  });
});
