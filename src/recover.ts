import { isAddress, keccak256, recoverAddress, stringToHex } from "viem";
import type { Hex } from "./types";

/**
 * Describes whether the engine runs the returned document.
 *
 * `active` means the engine runs the document. `retired` means no document runs.
 * An active document can have no rules.
 */
export type RecoveredDslStatus = "active" | "retired";

/**
 * The one DSL a read-back returns for a wallet, and which state it is in
 * (`core/common/src/recover.rs`'s `RecoveredDsl`).
 *
 * A recovered DSL always has one document and exactly one status.
 */
export interface RecoveredDsl {
  /** Which state the document is in — see {@link RecoveredDslStatus}. Never
   * inferable from the other fields, so a consumer must read it. */
  status: RecoveredDslStatus;
  /** The document's YAML plaintext. */
  yaml: string;
  /** The registry version this document landed at; `null` when the engine
   * adopted it before it recorded versions.
   * A chain number, never chain identity on its own: match a document to the
   * chain by {@link RecoveredDsl.commitment}. */
  version: number | null;
  /** The document's on-chain commitment, `0x` hex — the value to compare
   * against `AnafiDslRegistry.commitments(aa)` before trusting the plaintext. */
  commitment: string | null;
}

/**
 * Where an account stands in the engine's tenant lifecycle
 * (`core/common/src/tenant_status.rs`'s `TenantLifecycle`): `"none"` — no
 * commit has admitted it; `"active"` — the delegation is servable through the
 * adapter the last admitted commit named, whether or not a document is
 * running; `"parked"` — the tenancy stopped, and {@link TenantStatus.reason}
 * says why.
 */
export type TenantLifecycle = "none" | "active" | "parked";

/**
 * Why a tenant was parked (`core/common/src/tenant_status.rs`'s
 * `ParkedReason`). The Safe leg's reasons: a later commit the engine refused,
 * the adapter delisted by the registry, the module disabled at the account's
 * own door, the module that an executor found off and the engine's own read
 * confirmed off, or a committed document that an engine update can no longer
 * load at boot. The ERC20Allow leg's reasons: the owner's block on the
 * adapter, a token allowance of 0, a token allowance below a redeem, a token
 * cap with no room left in its period, or a redeem above the room of a token
 * cap.
 */
export type ParkedReason =
  | "commit_refused"
  | "adapter_removed"
  | "safe_module_disabled"
  | "safe_reported_disable"
  | "dsl_unloadable_at_boot"
  | "erc20_allow_delegation_blocked"
  | "erc20_allow_allowance_revoked"
  | "erc20_allow_allowance_too_low"
  | "erc20_allow_cap_exhausted"
  | "erc20_allow_cap_exceeded";

/**
 * One account's tenant lifecycle as the engine reports it
 * (`core/common/src/tenant_status.rs`'s `TenantStatus`). The first four fields
 * are always present on the wire, `null` where they do not apply;
 * `parked_token` is present only when one token caused a park. The field order
 * below is Rust's declaration order — see {@link recoverResponseDigest}.
 */
export interface TenantStatus {
  /** Where the account stands. */
  state: TenantLifecycle;
  /** The delegation adapter the admitting commit named, `0x` hex as the
   * engine spells it; `null` for an account no commit has admitted. */
  adapter: string | null;
  /** The block that put the account in {@link TenantStatus.state}: the latest
   * admitted commit's on an `active` row, the parking's on a `parked` one;
   * `null` for an account no commit has admitted. */
  since_block: number | null;
  /** Why the tenant is parked; `null` in every other state. */
  reason: ParkedReason | null;
  /** The token whose allowance or cap caused the park, `0x` hex, exactly as
   * the reply spells it. The engine leaves the key out when no one token
   * caused the park, and in every state but `parked`. Read it only after
   * {@link assertRecoveredTenantValid}. */
  parked_token?: string;
}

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
 * A null DSL means the engine has no committed or retired document to return.
 * A first on-chain commit can fail document admission and still produce this
 * result. An absent document and a retired document are different states.
 */
export interface RecoveredUserState {
  /** The wallet's active or retired document, or `null` when the engine has no
   * recoverable document. */
  dsl: RecoveredDsl | null;
  /** Present, always beside {@link RecoveredUserState.grant_json}, only in a
   * reply from an engine whose signed state carries the grant pair; `null` for
   * a Safe, whose grant is its own module list. Optional so such a reply still
   * verifies: absent means the engine signed a state without the pair. */
  grant_hash?: string | null;
  /** The other half of the grant pair — see
   * {@link RecoveredUserState.grant_hash}. Typed as unknown JSON because an
   * engine that sends it treats it as opaque. */
  grant_json?: unknown;
  /** Where the wallet stands in the engine's tenant lifecycle. Every engine
   * that serves it sends it; it is optional here only so a reply from an
   * engine older than the field still parses and verifies, and absent means
   * that engine said nothing about the lifecycle — never `"none"`. */
  tenant?: TenantStatus;
  /** The wallet's canonical verified notification email, or `null` when no
   * inbox is verified or the response discloses no admitted state. Optional
   * for the same reason as `tenant`: absent means the engine predates the
   * field and said nothing about the wallet's email. */
  verified_notification_email?: string | null;
}

/** The engine's reply as it comes off the confidential channel: the state plus
 * the engine's own signature over it (`core/common/src/recover.rs`'s
 * `RecoverPlaintextResponse`). */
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
 * A non-integer number is refused rather than guessed at: the reply carries no
 * non-integer number, so a float here means the wire shape changed and a
 * silently-wrong digest would surface only as "the engine's signature does not
 * verify".
 */
function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number") {
    if (!Number.isInteger(value))
      throw new Error(
        `recover response carries a non-integer number (${value}); the digest encoding cannot reproduce it`,
      );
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
 * Serializes the state fields in Rust declaration order.
 * Omits optional state fields when their values are undefined.
 * Requires both grant fields or neither.
 */
function canonicalStateJson(state: RecoveredUserState): string {
  if ((state.grant_hash === undefined) !== (state.grant_json === undefined)) {
    throw new Error(
      "recover response carries only one half of the grant pair (grant_hash, grant_json); the digest encoding cannot reproduce it",
    );
  }
  const tenant = state.tenant === undefined ? "" : `,"tenant":${canonicalTenantJson(state.tenant)}`;
  const verifiedNotificationEmailField =
    state.verified_notification_email === undefined
      ? ""
      : `,"verified_notification_email":${canonicalJson(state.verified_notification_email)}`;
  const grantPairField =
    state.grant_hash === undefined && state.grant_json === undefined
      ? ""
      : `,"grant_hash":${canonicalJson(state.grant_hash)},"grant_json":${canonicalJson(state.grant_json)}`;
  return `{"dsl":${state.dsl === null ? "null" : canonicalDslJson(state.dsl)}${grantPairField}${tenant}${verifiedNotificationEmailField}}`;
}

/**
 * Serializes `TenantStatus` fields in Rust declaration order. `parked_token`
 * goes last, and only when the reply carried it: serde skips a `None` token,
 * so a reply without the key keeps the four-field form.
 */
function canonicalTenantJson(tenant: TenantStatus): string {
  const fields: [string, unknown][] = [
    ["state", tenant.state],
    ["adapter", tenant.adapter],
    ["since_block", tenant.since_block],
    ["reason", tenant.reason],
  ];
  if (tenant.parked_token !== undefined) fields.push(["parked_token", tenant.parked_token]);
  return `{${fields.map(([key, value]) => `${JSON.stringify(key)}:${canonicalJson(value)}`).join(",")}}`;
}

/** Serializes `RecoveredDsl` fields in Rust declaration order. */
function canonicalDslJson(dsl: RecoveredDsl): string {
  const fields: readonly [string, unknown][] = [
    ["status", dsl.status],
    ["yaml", dsl.yaml],
    ["version", dsl.version],
    ["commitment", dsl.commitment],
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
export async function assertRecoverResponseSignedByEngine(params: {
  nonce: string;
  state: RecoveredUserState;
  engineSig: Hex;
  engineSigKey: Hex;
}): Promise<void> {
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

const TENANT_LIFECYCLES: readonly TenantLifecycle[] = ["none", "active", "parked"];
const PARKED_REASONS: readonly ParkedReason[] = [
  "commit_refused",
  "adapter_removed",
  "safe_module_disabled",
  "safe_reported_disable",
  "dsl_unloadable_at_boot",
  "erc20_allow_delegation_blocked",
  "erc20_allow_allowance_revoked",
  "erc20_allow_allowance_too_low",
  "erc20_allow_cap_exhausted",
  "erc20_allow_cap_exceeded",
];

/**
 * Validates lifecycle fields only after their enclosing recovery reply's
 * engine signature has been verified. An absent tenant is an older engine's
 * unknown observation, not the `"none"` state. A `parked_token` key is
 * accepted only on a `parked` tenant, and only with an address.
 */
export function assertRecoveredTenantValid(state: RecoveredUserState): void {
  if (state.tenant === undefined) return;
  const tenant = state.tenant as Partial<TenantStatus>;
  if (!TENANT_LIFECYCLES.includes(tenant.state as TenantLifecycle)) {
    throw new Error(`recover: tenant.state is not a recognised lifecycle: ${JSON.stringify(tenant.state)}`);
  }
  const parkedToken: unknown = tenant.parked_token;
  if (
    parkedToken !== undefined &&
    (tenant.state !== "parked" || typeof parkedToken !== "string" || !isAddress(parkedToken, { strict: false }))
  ) {
    throw new Error("recover: tenant.parked_token must be absent or an address of a parked tenant");
  }
  if (tenant.state === "none") {
    if (tenant.adapter !== null || tenant.since_block !== null || tenant.reason !== null) {
      throw new Error("recover: a tenant in state `none` must have null adapter, since_block and reason");
    }
    return;
  }
  if (typeof tenant.adapter !== "string" || !isAddress(tenant.adapter, { strict: false })) {
    throw new Error(`recover: tenant.adapter must be an address for state ${tenant.state}`);
  }
  if (typeof tenant.since_block !== "number" || !Number.isSafeInteger(tenant.since_block) || tenant.since_block < 0) {
    throw new Error(`recover: tenant.since_block must be a non-negative safe integer for state ${tenant.state}`);
  }
  if (tenant.state === "active") {
    if (tenant.reason !== null) throw new Error("recover: an active tenant must have a null reason");
    return;
  }
  if (!PARKED_REASONS.includes(tenant.reason as ParkedReason)) {
    throw new Error(`recover: a parked tenant must carry a recognised reason, got ${JSON.stringify(tenant.reason)}`);
  }
}
