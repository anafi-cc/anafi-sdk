import { Chacha20Poly1305 } from "@hpke/chacha20poly1305";
import { CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from "@hpke/core";
import { getAddress, hexToBytes } from "viem";
import type { Hex } from "./types";

/**
 * The HPKE suite the engine opens with — exported because `channel.ts`'s
 * request/response legs must run on the identical suite, and two independently
 * constructed ones could drift.
 *
 * Pinned as: DHKEM(X25519, HKDF-SHA256) /
 * HKDF-SHA256 / ChaCha20Poly1305. Pinned in `core/common/src/keys.rs` (the
 * `Kem`/`Kdf`/`Aead` type aliases); changing any leg here makes every
 * envelope unopenable.
 */
export const suite = new CipherSuite({
  kem: new DhkemX25519HkdfSha256(),
  kdf: new HkdfSha256(),
  aead: new Chacha20Poly1305(),
});

/**
 * The fixed prefix of a DSL seal's HPKE `info` (`core/common/src/seal.rs`'s
 * `DSL_SEAL_INFO_PREFIX`). Never a complete tag on its own — {@link dslSealInfo}
 * is what a seal uses.
 *
 * A DSL is the only thing this SDK ever seals. A delegation grant is public
 * chain state — the wallet publishes the whole signed struct in `activateGrant`
 * calldata — so the old `anafi/delegation-seal/v1` tag has no payload left to
 * protect and is gone from both sides.
 */
const DSL_SEAL_INFO_PREFIX = new TextEncoder().encode("anafi/dsl-seal/v1");

/**
 * The HPKE `info` a DSL sealed for `aa` is sealed under: the prefix above
 * followed by the wallet's 20 raw address bytes. Mirrors
 * `core/common/src/seal.rs`'s `dsl_seal_info`, and the two are pinned against
 * each other by `test/vectors.json`'s `dslSealInfo` entry.
 *
 * Binding the wallet into the tag is what makes a sealed document openable
 * under one wallet only: the engine derives the same `info` from the `aa` a
 * request names, which travels outside the envelope, so a document re-posted
 * under someone else's wallet does not decrypt at all. Pass the wallet the
 * document is being staged or committed for — a wrong `aa` produces a
 * ciphertext the engine refuses rather than one it files elsewhere.
 *
 * `getAddress` is the pre-decode shape guard here, the address-shaped
 * counterpart of `dsl.ts`'s `assertBytes32Hex`: it rejects anything that is not
 * 40 hex characters before viem's `hexToBytes` gets a chance to left-pad an
 * odd-length string into a plausible-looking 20 bytes.
 */
export function dslSealInfo(aa: Hex): Uint8Array {
  const addressBytes = hexToBytes(getAddress(aa));
  return new Uint8Array([...DSL_SEAL_INFO_PREFIX, ...addressBytes]);
}

/**
 * The wire form the backend ferries and the engine opens.
 *
 * Both fields are arrays of byte integers, NOT hex strings: the Rust side
 * (`core/common/src/seal.rs::SealedEnvelope`) is `Vec<u8>`, which serde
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
const X25519_PUBLIC_KEY_LEN = 32;

/**
 * Rejects an `enginePubkey` that is not exactly 32 bytes.
 *
 * `@hpke/core`'s X25519 KEM already throws on a wrong-length key deep inside
 * `deserializePublicKey` (a generic "Invalid public key for the
 * ciphersuite"), so this is a defense-in-depth precondition, not the only
 * guard — it fails at the seal() call site with a message that names the
 * actual length seen, before any HPKE machinery runs. Unlike `dsl.ts`'s
 * `assertSalt32Bytes`, this checks a `Uint8Array` directly rather than a hex
 * string, so there is no hex-decoding step (and hence no viem left-pad risk)
 * to guard against here.
 */
function assertX25519PublicKeyBytes(key: Uint8Array): void {
  if (key.length !== X25519_PUBLIC_KEY_LEN) {
    throw new Error(`enginePubkey must be ${X25519_PUBLIC_KEY_LEN} bytes, got ${key.length}`);
  }
}

/**
 * One-shot HPKE seal to the engine's X25519 public key (sender side, base
 * mode: no PSK, no sender authentication — matching `setup_sender(&OpModeS::Base,
 * ...)` in `core/common/src/seal.rs`). Runs a fresh ephemeral key per call, so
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
