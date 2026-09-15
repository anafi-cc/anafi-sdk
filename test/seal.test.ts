import { bytesToHex, hexToBytes } from "viem";
import { describe, expect, it } from "vitest";
import vectors from "./vectors.json";
import { dslSealInfo, seal, suite } from "../src/seal";
import { NETWORKS, type Hex, type Network } from "../src/types";

const enginePubkey = new Uint8Array(32).fill(7);
const info = dslSealInfo("anvil", "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");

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

  it("opens the envelope Rust captured, so both suites agree on the ciphertext and not only on the tag", async () => {
    // The bytes come from the vector file rather than a copy of them, so this
    // and `core/client/tests/vectors.rs`'s `open_matches_the_captured_seal_envelope`
    // provably exercise the same capture. The round-trip tests above seal and
    // open with one implementation, so they stay green if this package and the
    // engine drift apart on the suite or the envelope's bytes; opening Rust's
    // own capture is what fails when they do. Only the opening leg is pinned —
    // sealing would need a fixed ephemeral key neither API takes.
    const captured = vectors.dslSealEnvelope;
    const recipientKey = await suite.kem.deserializePrivateKey(hexToBytes(captured.recipientSecretHex as Hex));
    const recipient = await suite.createRecipientContext({
      recipientKey,
      enc: hexToBytes(captured.kemPkHex as Hex),
      info: dslSealInfo(captured.network as Network, captured.aa as Hex),
    });
    const plaintext = await recipient.open(hexToBytes(captured.ctHex as Hex));
    expect(new TextDecoder().decode(plaintext)).toBe(captured.expected);
  });
});

describe("dslSealInfo", () => {
  it("names exactly the networks the Rust vector does, so the union cannot drift from the chain table", () => {
    // `NETWORKS` is this package's copy of `Network::ALL`, and the vector map
    // is generated from that enum. Equal key sets are what keeps Rust the
    // authority: a chain added or renamed there reds this test instead of
    // reaching a browser as a token no engine answers to.
    const { aa: _aa, ...expectedByNetwork } = vectors.dslSealInfo;
    expect([...NETWORKS].sort()).toEqual(Object.keys(expectedByNetwork).sort());
  });

  it("matches the Rust vector on every network the chain table names", () => {
    // `core/common/src/seal.rs`'s `dsl_seal_info`. The engine derives its
    // opening context from these exact bytes, so a drift here produces an
    // envelope that decrypts nowhere and reports nothing locally. The vector
    // holds one tag per network and this asserts all of them: agreeing on one
    // chain's token says nothing about how the next chain's is spelled.
    const { aa, ...expectedByNetwork } = vectors.dslSealInfo;
    for (const [network, expected] of Object.entries(expectedByNetwork)) {
      expect(bytesToHex(dslSealInfo(network as Network, aa as Hex))).toBe(expected);
    }
  });

  it("binds the account — a different address is a different tag", () => {
    expect(dslSealInfo("anvil", "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).not.toEqual(
      dslSealInfo("anvil", "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
    );
  });

  it("binds the chain — the same address on another network is a different tag", () => {
    expect(dslSealInfo("anvil", "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).not.toEqual(
      dslSealInfo("xlayer-mainnet", "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
    );
  });

  it("is case-insensitive in the address, so a checksummed account seals the same tag", () => {
    expect(dslSealInfo("anvil", "0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")).toEqual(
      dslSealInfo("anvil", "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
    );
  });

  it("rejects an address that is not 40 hex characters, before it can be left-padded into 20 bytes", () => {
    // viem's `hexToBytes` would silently prepend a zero nibble to a 39-nibble
    // string and hand back a plausible 20 bytes bound to the wrong account.
    expect(() => dslSealInfo("anvil", "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toThrow();
  });

  it("rejects a token no network answers to, for a caller arriving from outside TypeScript", () => {
    // The casts are the point: in-repo callers cannot reach these at all, and
    // the guard is what a plain-JS consumer of the published package hits. A
    // near miss is the dangerous one — it seals cleanly and then opens nowhere.
    expect(() => dslSealInfo("xlayermainnet" as Network, "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toThrow();
    expect(() => dslSealInfo("anvil/x" as Network, "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toThrow();
    expect(() => dslSealInfo("" as Network, "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toThrow();
    expect(() => dslSealInfo("XLayer-Mainnet" as Network, "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toThrow();
  });
});
