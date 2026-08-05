import { describe, expect, it } from "vitest";
import { DSL_SEAL_INFO, seal } from "../src/seal";

const enginePubkey = new Uint8Array(32).fill(7);

describe("seal", () => {
  it("produces a 32-byte encapsulated key and a ciphertext with the AEAD tag", async () => {
    const payload = new TextEncoder().encode("hello");
    const env = await seal(enginePubkey, DSL_SEAL_INFO, payload);
    expect(env.kem_pk).toHaveLength(32);
    // ChaCha20Poly1305 appends a 16-byte tag.
    expect(env.ct).toHaveLength(payload.length + 16);
  });

  it("serialises kem_pk and ct as JSON arrays of byte integers, not hex", async () => {
    const env = await seal(enginePubkey, DSL_SEAL_INFO, new Uint8Array([1, 2, 3]));
    const wire = JSON.parse(JSON.stringify(env));
    expect(Array.isArray(wire.kem_pk)).toBe(true);
    expect(Array.isArray(wire.ct)).toBe(true);
    expect(wire.kem_pk.every((b: number) => Number.isInteger(b) && b >= 0 && b <= 255)).toBe(true);
  });

  it("pins the DSL seal's domain tag byte-for-byte against the Rust constant", () => {
    // `core/common/src/seal.rs`'s `DSL_SEAL_INFO`. The engine derives its
    // opening context from this exact string, so a typo here produces an
    // envelope that decrypts nowhere and reports nothing locally.
    expect(new TextDecoder().decode(DSL_SEAL_INFO)).toBe("anafi/dsl-seal/v1");
  });

  it("is randomised — two seals of the same payload differ", async () => {
    const p = new TextEncoder().encode("same");
    const a = await seal(enginePubkey, DSL_SEAL_INFO, p);
    const b = await seal(enginePubkey, DSL_SEAL_INFO, p);
    expect(a.kem_pk).not.toEqual(b.kem_pk);
  });
});
