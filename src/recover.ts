import { keccak256, recoverAddress, stringToHex } from "viem";
import type { Hex } from "./types";

/**
 * What `POST /user/recover` reads back for a wallet — the engine's own copy of
 * the state the chain only carries hashes of (`core/common/src/recover.rs`'s
 * `RecoveredUserState`).
 *
 * Snake_case on the wire: this type carries no serde rename, unlike every
 * camelCase body the backend defines, so these names are Rust's. The field
 * *order* below is Rust's declaration order, and that is load-bearing rather
 * than cosmetic — see {@link recoverResponseDigest}.
 *
 * `null` in any half means exactly that — no committed DSL, no active grant —
 * never that the read failed, which is an error rather than an absence.
 */
export interface RecoveredUserState {
  /** The committed DSL's YAML plaintext, or `null` when the wallet has none. */
  dsl_yaml: string | null;
  dsl_version: number | null;
  /** The committed DSL's on-chain commitment, `0x` hex — the value to compare
   * against `AnafiDslRegistry.commitments(aa)` before trusting the plaintext. */
  dsl_commitment: string | null;
  /** The active delegation grant's on-chain hash, `0x` hex. */
  grant_hash: string | null;
  /** The active grant's stored JSON, carrying the full signed struct —
   * including the `salt` a revoke names it by. Typed as unknown JSON because
   * the engine stores it opaquely; a caller that wants the struct parses it
   * into a `DelegationWire` itself. */
  grant_json: unknown;
}

/** The engine's reply as it comes off the confidential channel: the state plus
 * the engine's own signature over it (`core/common/src/recover.rs`'s
 * `RecoverResponsePayload`). */
export interface RecoverResponsePayload {
  state: RecoveredUserState;
  /** 65-byte `r‖s‖v` over {@link recoverResponseDigest}, `0x` hex. */
  engine_sig: Hex;
}

/**
 * Order two object keys the way Rust's `BTreeMap<String, _>` does.
 *
 * `serde_json::Map` is `BTreeMap`-backed, so it emits keys ordered by the
 * key's UTF-8 bytes — which is the same order as by Unicode code point.
 * JavaScript's default `sort()` compares UTF-16 code units instead, and the
 * two disagree for supplementary-plane characters (a surrogate pair sorts
 * below `U+E000` in UTF-16 and above it in UTF-8).
 */
function byCodePoint(a: string, b: string): number {
  const left = [...a];
  const right = [...b];
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const delta = (left[i].codePointAt(0) ?? 0) - (right[i].codePointAt(0) ?? 0);
    if (delta !== 0) return delta;
  }
  return left.length - right.length;
}

/**
 * One JSON value, encoded exactly as `serde_json` would encode it.
 *
 * `JSON.stringify` already agrees with serde for strings, integers, booleans
 * and `null`: both emit compact output, escape only `"`, `\` and the control
 * characters (with the same `\b\t\n\f\r` short forms), leave `/` and `U+007F`
 * alone, and pass non-ASCII through as raw UTF-8. The two places it does not
 * agree are handled here — object key order, which serde sorts and
 * `JSON.stringify` leaves in insertion order, and non-integer numbers, whose
 * digits serde renders differently (`1.0`, not `1`).
 *
 * A non-integer number is refused rather than guessed at: the grant JSON this
 * walks is a serialized `DelegationGrant`, whose every field is a string, so a
 * float here means the wire shape changed and a silently-wrong digest would
 * surface only as "the engine's signature does not verify".
 */
function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number") {
    if (!Number.isInteger(value)) throw new Error(`recover response carries a non-integer number (${value}); the digest encoding cannot reproduce it`);
    return JSON.stringify(value);
  }
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort(byCodePoint)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`);
    return `{${entries.join(",")}}`;
  }
  throw new Error(`recover response carries a ${typeof value}, which is not JSON`);
}

/**
 * `serde_json::to_vec(&RecoveredUserState)`, reproduced byte for byte.
 *
 * Written out field by field rather than handed to `JSON.stringify`: serde
 * emits a struct's fields in **declaration** order, while `JSON.stringify`
 * emits an object's own keys in insertion order — so a state parsed from a
 * reply whose keys happened to arrive in another order would re-encode
 * differently and produce a digest that verifies against nothing.
 */
function canonicalStateJson(state: RecoveredUserState): string {
  const fields: readonly [string, unknown][] = [
    ["dsl_yaml", state.dsl_yaml],
    ["dsl_version", state.dsl_version],
    ["dsl_commitment", state.dsl_commitment],
    ["grant_hash", state.grant_hash],
    ["grant_json", state.grant_json],
  ];
  return `{${fields.map(([key, value]) => `${JSON.stringify(key)}:${canonicalJson(value)}`).join(",")}}`;
}

/**
 * `keccak256(nonce ‖ serde_json::to_vec(state))` — the digest the engine signs
 * a `/user/recover` reply under (`core/engine/src/sign.rs`'s
 * `compute_recover_response_digest`), rebuilt here so a caller can check it.
 *
 * The `nonce` is the request's own SIWE nonce, and binding it is what stops a
 * reply to an earlier prompt being presented as the answer to this one.
 *
 * **The encoding is a wire contract.** Anything that changes how the state
 * renders changes the digest and breaks verification for every deployed peer,
 * so both this function and its Rust original are frozen against the same
 * literal pair (see `test/recover.test.ts` and that Rust module's own
 * `recover_digest_is_pinned_against_its_canonical_encoding`).
 */
export function recoverResponseDigest(nonce: string, state: RecoveredUserState): Hex {
  return keccak256(stringToHex(nonce + canonicalStateJson(state)));
}

/** A 65-byte `r‖s‖v` signature as `0x` hex: 130 nibbles after the prefix. */
const RECOVERABLE_SIGNATURE_HEX = /^0x[0-9a-fA-F]{130}$/;

/**
 * Throw unless `engine_sig` is the attested engine's signature over this exact
 * reply, answering this exact request.
 *
 * The confidential channel already proves that only the holder of the
 * *encryption* secret could have produced the reply, and that only this caller
 * can open it. What it does not prove is that the plaintext inside was
 * authored by the attested `engineSigKey` — in a TEE deployment those are
 * meant to be the same identity, and checking it is what makes a client not
 * have to take that on trust. The payload being authenticated is the
 * confidential rule text the user is then shown and edits, so it is worth the
 * one extra chain read.
 */
export async function assertRecoverResponseSignedByEngine(params: { nonce: string; state: RecoveredUserState; engineSig: Hex; engineSigKey: Hex }): Promise<void> {
  // Shape-checked on the raw string before viem decodes it — the same
  // pre-decode discipline `dsl.ts`'s `assertBytes32Hex` applies to every hex
  // input this package accepts. The reply is parsed JSON cast to a type, and a
  // cast is a claim rather than a check: without this, a reply that omitted
  // `engine_sig` altogether would surface as a `TypeError` from inside viem
  // rather than as the wire-contract violation it is.
  if (typeof params.engineSig !== "string" || !RECOVERABLE_SIGNATURE_HEX.test(params.engineSig)) {
    throw new Error(`recover: engine_sig must be a 65-byte 0x-hex signature, got ${JSON.stringify(params.engineSig)}`);
  }
  const digest = recoverResponseDigest(params.nonce, params.state);
  // `recoverAddress`, not `recoverMessageAddress`: the engine signs the raw
  // digest with no EIP-191 prefix, exactly as the on-chain `ECDSA.recover`
  // convention expects.
  const signer = await recoverAddress({ hash: digest, signature: params.engineSig });
  if (signer.toLowerCase() !== params.engineSigKey.toLowerCase()) {
    throw new Error(`recover: reply signed by ${signer}, not the registry's engineSigKey ${params.engineSigKey}`);
  }
}
