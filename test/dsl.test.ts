import { bytesToHex } from "viem";
import { describe, expect, it } from "vitest";
import vectors from "./vectors.json";
import { buildRoutingDsl, dslCommitment, dslUploadPayload } from "../src/dsl";

describe("dslCommitment", () => {
  it("matches the Rust vector", () => {
    const { saltHex, yaml, expected } = vectors.dslCommitment;
    expect(dslCommitment(saltHex as `0x${string}`, yaml)).toBe(expected);
  });
});

describe("buildRoutingDsl", () => {
  it("emits an any-amount rule as an open-upper range naming the token, not a value-less trigger", () => {
    // A value-less `incoming_tx` watches the chain's *native coin*
    // (`core/engine/src/triggers/incoming_tx.rs`), not "any amount of
    // `token`" — so "any amount" must still name the token via
    // `ValueRange::OpenHi`'s "0.. TOKEN" spelling, or a USDC-denominated
    // rule set to "any amount" would silently never fire.
    expect(
      buildRoutingDsl({
        ruleName: "route_incoming",
        token: "USDC",
        condition: { kind: "any" },
        destination: "0x1111111111111111111111111111111111111111",
        amount: "50",
      }),
    ).toBe(
      `rules:\n  route_incoming:\n    trigger:\n      type: incoming_tx\n      value: "0.. USDC"\n    actions:\n      - type: send_one\n        to: "0x1111111111111111111111111111111111111111"\n        value: "50 USDC"\n`,
    );
  });

  it("emits a bounded range for the between condition", () => {
    const yaml = buildRoutingDsl({
      ruleName: "route_incoming",
      token: "USDC",
      condition: { kind: "between", min: "100", max: "500" },
      destination: "0x1111111111111111111111111111111111111111",
      amount: "50",
    });
    expect(yaml).toContain(`      value: "100..500 USDC"`);
  });

  it("emits an open-lower range for the below condition", () => {
    const yaml = buildRoutingDsl({
      ruleName: "route_incoming",
      token: "USDC",
      condition: { kind: "below", max: "500" },
      destination: "0x1111111111111111111111111111111111111111",
      amount: "50",
    });
    expect(yaml).toContain(`      value: "..500 USDC"`);
  });
});

describe("dslUploadPayload", () => {
  it("concatenates the 32-byte salt with the UTF-8 YAML", () => {
    const { saltHex, yaml } = vectors.dslCommitment;
    const salt = saltHex as `0x${string}`;
    const payload = dslUploadPayload(salt, yaml);

    expect(payload.length).toBe(32 + new TextEncoder().encode(yaml).length);
    expect(bytesToHex(payload.slice(0, 32))).toBe(salt);
    expect(new TextDecoder().decode(payload.slice(32))).toBe(yaml);
  });

  it("rejects a salt that is not exactly 32 bytes", () => {
    expect(() => dslUploadPayload("0x1111", "yaml")).toThrow();
  });

  it("rejects a 63-hex-nibble salt instead of silently corrupting it", () => {
    // Regression: viem's hexToBytes left-pads an odd-length hex string with
    // a leading zero nibble rather than rejecting it, so a post-decode
    // `length !== 32` check alone would let a one-nibble-short salt through
    // with its first byte corrupted (e.g. 0x11...1 (63 nibbles) decoding to
    // 0x0111...1 (32 bytes)).
    const salt63 = `0x${"1".repeat(63)}` as `0x${string}`;
    expect(() => dslUploadPayload(salt63, "yaml")).toThrow();
  });
});

describe("dslCommitment salt validation", () => {
  it("rejects a salt that is not exactly 32 bytes", () => {
    expect(() => dslCommitment("0x1111", "yaml")).toThrow();
  });

  it("rejects a 63-hex-nibble salt instead of silently corrupting it", () => {
    const salt63 = `0x${"1".repeat(63)}` as `0x${string}`;
    expect(() => dslCommitment(salt63, "yaml")).toThrow();
  });
});

describe("buildRoutingDsl — token and value-less triggers", () => {
  const base = { ruleName: "route_incoming", destination: "0x1111111111111111111111111111111111111111" as `0x${string}`, amount: "10" };

  it("omits `value` entirely for `anyTx`, which is what makes it watch the native coin", () => {
    // Not cosmetic: `watched_tokens_for`'s `None` arm resolves to
    // `network.native_token()`, so an omitted `value` is the only spelling that
    // fires on a plain ETH send. Emitting `"0.. ETH"` instead would name a
    // token and take the registry path.
    const yaml = buildRoutingDsl({ ...base, token: "ETH", condition: { kind: "anyTx" } });
    expect(yaml).toContain("type: incoming_tx");
    expect(yaml).not.toContain("value: \"0..");
    // The action still names its amount and token — only the trigger is bare.
    expect(yaml).toContain('value: "10 ETH"');
  });

  it("names the selected token in both the trigger range and the action", () => {
    const yaml = buildRoutingDsl({ ...base, token: "ETH", condition: { kind: "any" } });
    expect(yaml).toContain('value: "0.. ETH"');
    expect(yaml).toContain('value: "10 ETH"');
  });

  it("still emits a bounded range against the selected token", () => {
    const yaml = buildRoutingDsl({ ...base, token: "ETH", condition: { kind: "between", min: "1", max: "5" } });
    expect(yaml).toContain('value: "1..5 ETH"');
  });
});
