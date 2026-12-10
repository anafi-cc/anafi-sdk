/**
 * The HPKE seal of a DSL document for the engine, and the cipher suite that
 * also opens the engine's responses.
 *
 * A DSL seal's HPKE `info` binds the account, which makes a sealed document
 * openable under one account only: the engine derives the same `info` from the
 * `aa` a request names, which travels outside the envelope, so a document
 * re-posted under someone else's account does not decrypt at all. The network
 * is bound for the same reason one step out — the same 20 bytes are a
 * different account on a different chain, so a push meant for one deployment
 * must not open at another. A wrong pair produces a ciphertext the engine
 * refuses rather than one it files elsewhere.
 *
 * The `info` derivation mirrors the engine's Rust derivation of this tag, and
 * the two are pinned against each other by `test/vectors.json`'s `dslSealInfo`
 * entry, which carries one tag per network.
 */

import { Chacha20Poly1305 } from "@hpke/chacha20poly1305";
import { CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from "@hpke/core";
import { getAddress, hexToBytes } from "viem";
import { NETWORKS, type Hex, type Network } from "./types";

/**
 * The HPKE cipher suite used to seal envelopes for the engine and to open its
 * responses.
 *
 * Pinned as: DHKEM(X25519, HKDF-SHA256) /
 * HKDF-SHA256 / ChaCha20Poly1305. The engine pins the same suite; changing
 * any leg here makes every
 * envelope unopenable.
 */
export const suite = new CipherSuite({
  kem: new DhkemX25519HkdfSha256(),
  kdf: new HkdfSha256(),
  aead: new Chacha20Poly1305(),
});

/**
 * The fixed prefix of a DSL seal's HPKE `info` (the same prefix as in the
 * engine's Rust implementation). Never a complete tag on its own — {@link dslSealInfo}
 * is what a seal uses.
 *
 * The prefix carries no version.
 */
const DSL_SEAL_INFO_PREFIX = "anafi/dsl-seal/";

/**
 * The HPKE `info` a DSL sealed for `aa` on `network` is sealed under: the prefix
 * above, the network's token, a `/`, and the account's 20 raw address bytes.
 * Pass the pair the document is being staged or committed for; the module doc
 * says why both are bound.
 *
 * Both arguments get a pre-decode guard, the counterpart of `dsl.ts`'s
 * `assertBytes32Hex`: `getAddress` rejects anything that is not 40 hex
 * characters before viem's `hexToBytes` can left-pad an odd-length string into
 * a plausible-looking 20 bytes, and `network` is checked against
 * {@link NETWORKS} so a caller reaching this from outside TypeScript cannot
 * seal under a token no deployment answers to.
 */
export function dslSealInfo(network: Network, aa: Hex): Uint8Array {
  if (!(NETWORKS as readonly string[]).includes(network)) {
    throw new Error(`network must be one of ${NETWORKS.join(", ")}, got ${JSON.stringify(network)}`);
  }
  const tag = new TextEncoder().encode(`${DSL_SEAL_INFO_PREFIX}${network}/`);
  return new Uint8Array([...tag, ...hexToBytes(getAddress(aa))]);
}

/**
 * The wire form the backend ferries and the engine opens.
 *
 * Both fields are arrays of byte integers, NOT hex strings: on the Rust side
 * each is a `Vec<u8>`, which serde
 * renders as a JSON array of numbers. Sending hex would fail to deserialise
 * before the engine ever sees the ciphertext.
 *
 * The key is `kem_pk`, in snake_case: that struct carries no
 * `#[serde(rename_all)]`, so unlike every camelCase body in this SDK its field
 * names travel exactly as Rust spells them.
 */
export interface SealedEnvelope {
  /** The encapsulated KEM key — the sender's ephemeral X25519 public key. */
  kem_pk: number[];
  /** The AEAD ciphertext (sealed payload plus tag). */
  ct: number[];
}

/** X25519 public keys are exactly 32 raw bytes. */
const X25519_PUBLIC_KEY_LENGTH_BYTES = 32;

/**
 * Rejects an `enginePubkey` that is not exactly 32 bytes.
 *
 * Fails before HPKE setup and reports the actual key length.
 */
function assertX25519PublicKeyBytes(key: Uint8Array): void {
  if (key.length !== X25519_PUBLIC_KEY_LENGTH_BYTES) {
    throw new Error(`enginePubkey must be ${X25519_PUBLIC_KEY_LENGTH_BYTES} bytes, got ${key.length}`);
  }
}

/**
 * One-shot HPKE seal to the engine's X25519 public key (sender side, base
 * mode: no PSK, no sender authentication — matching the engine's Rust
 * `setup_sender(&OpModeS::Base, ...)`). Runs a fresh ephemeral key per call, so
 * two seals of the same payload never produce the same ciphertext.
 */
export async function seal(enginePubkey: Uint8Array, info: Uint8Array, payload: Uint8Array): Promise<SealedEnvelope> {
  assertX25519PublicKeyBytes(enginePubkey);
  const recipientPublicKey = await suite.kem.deserializePublicKey(enginePubkey);
  const sender = await suite.createSenderContext({ recipientPublicKey, info });
  const ct = await sender.seal(payload);
  return {
    kem_pk: Array.from(new Uint8Array(sender.enc)),
    ct: Array.from(new Uint8Array(ct)),
  };
}
