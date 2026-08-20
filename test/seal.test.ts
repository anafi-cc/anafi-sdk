import { bytesToHex } from "viem";
import { describe, expect, it } from "vitest";
import vectors from "./vectors.json";
import { dslSealInfo, seal } from "../src/seal";
import type { Hex } from "../src/types";

const enginePubkey = new Uint8Array(32).fill(7);
const info = dslSealInfo("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");

describe("seal", () => {
  it("produces a 32-byte encapsulated key and a ciphertext with the AEAD tag", async () => {
    const payload = new TextEncoder().encode("hello");
    const env = await seal(enginePubkey, info, payload);
    expect(env.kem_pk).toHaveLength(32);
    // ChaCha20Poly1305 appends a 16-byte tag.
    expect(env.ct).toHaveLength(payload.length + 16);
  });

  it("serialises kem_pk and ct as JSON arrays of byte integers, not hex", async () => {
    const env = await seal(enginePubkey, info, new Uint8Array([1, 2, 3]));
    const wire = JSON.parse(JSON.stringify(env));
    expect(Array.isArray(wire.kem_pk)).toBe(true);
    expect(Array.isArray(wire.ct)).toBe(true);
    expect(wire.kem_pk.every((b: number) => Number.isInteger(b) && b >= 0 && b <= 255)).toBe(true);
  });

  it("is randomised — two seals of the same payload differ", async () => {
    const p = new TextEncoder().encode("same");
    const a = await seal(enginePubkey, info, p);
    const b = await seal(enginePubkey, info, p);
    expect(a.kem_pk).not.toEqual(b.kem_pk);
  });
});

describe("dslSealInfo", () => {
  it("matches the Rust vector", () => {
    // `core/common/src/seal.rs`'s `dsl_seal_info`. The engine derives its
    // opening context from these exact bytes, so a drift here produces an
    // envelope that decrypts nowhere and reports nothing locally.
    const { aa, expected } = vectors.dslSealInfo;
    expect(bytesToHex(dslSealInfo(aa as Hex))).toBe(expected);
  });

  it("binds the wallet — a different address is a different tag", () => {
    expect(dslSealInfo("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).not.toEqual(
      dslSealInfo("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
    );
  });

  it("is case-insensitive in the address, so a checksummed wallet seals the same tag", () => {
    expect(dslSealInfo("0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")).toEqual(
      dslSealInfo("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
    );
  });

  it("rejects an address that is not 40 hex characters, before it can be left-padded into 20 bytes", () => {
    // viem's `hexToBytes` would silently prepend a zero nibble to a 39-nibble
    // string and hand back a plausible 20 bytes bound to the wrong wallet.
    expect(() => dslSealInfo("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toThrow();
  });
});
