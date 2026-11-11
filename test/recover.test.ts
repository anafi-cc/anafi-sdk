import { keccak256, stringToHex } from "viem";
import { describe, expect, it } from "vitest";
import { privateKeyToAccount, sign } from "viem/accounts";
import {
  assertRecoveredTenantValid,
  assertRecoverResponseSignedByEngine,
  recoverResponseDigest,
  type RecoveredUserState,
} from "../src/recover";
import type { Hex } from "../src/types";
import vectors from "./vectors.json";

/**
 * The same state `core/engine/src/sign.rs`'s own `recovered_user_state()`
 * fixture builds. Both sides pin the digest over it — see the KAT below.
 */
const PINNED_STATE: RecoveredUserState = {
  dsl: { status: "active", yaml: "rules: {}", version: 1, commitment: `0x${"11".repeat(32)}` },
  tenant: { state: "parked", adapter: `0x${"ab".repeat(20)}`, since_block: 777, reason: "module_disabled" },
  verified_notification_email: "alice@example.com",
};

/**
 * {@link PINNED_STATE} as an engine whose signed state carries the grant pair
 * renders it, with the pair between `dsl` and `tenant` where that engine
 * declares it.
 */
const PINNED_STATE_WITH_GRANT_PAIR: RecoveredUserState = {
  dsl: PINNED_STATE.dsl,
  grant_hash: `0x${"22".repeat(32)}`,
  grant_json: { delegate: "0xabc" },
  tenant: PINNED_STATE.tenant,
  verified_notification_email: PINNED_STATE.verified_notification_email,
};

const ENGINE_KEY: Hex = `0x${"42".repeat(32)}`;
const ENGINE_ADDRESS = privateKeyToAccount(ENGINE_KEY).address;

/** Sign a raw digest the way the engine does — no EIP-191 prefix. */
async function signDigest(privateKey: Hex, digest: Hex): Promise<Hex> {
  return sign({ hash: digest, privateKey, to: "hex" });
}

describe("recoverResponseDigest", () => {
  it("reproduces the digest the engine signs, byte for byte", async () => {
    // This known-answer test uses the literal that
    // `core/engine/tests/unit/sign.rs::recover_digest_is_pinned_against_its_canonical_encoding`
    // asserts over the state fixture above. That Rust test also fixes the exact
    // JSON preimage from serde, so the tests pin one cross-language wire value.
    expect(recoverResponseDigest("nonce-a", PINNED_STATE)).toBe(
      "0x9d348cad4f2bf3e1de65bab77cc47bc34ef0df2c0bb8ec6dc6e7285cd832df7a",
    );
  });

  it("reproduces the preimage of an engine whose state carries the grant pair", () => {
    expect(recoverResponseDigest("nonce-a", PINNED_STATE_WITH_GRANT_PAIR)).toBe(
      "0x3351167cd62b98a12a6187d0015b73784012348a48d80c720f21183040c84af8",
    );
  });

  it("is insensitive to the grant JSON's key insertion order", () => {
    // serde_json's Map is BTreeMap-backed, so the engine emits sorted keys
    // whatever order it built them in. A verifier that re-encoded in insertion
    // order would reject every reply whose object keys happened to arrive
    // unsorted.
    const forward = { ...PINNED_STATE_WITH_GRANT_PAIR, grant_json: { alpha: 1, beta: 2 } };
    const reverse = { ...PINNED_STATE_WITH_GRANT_PAIR, grant_json: { beta: 2, alpha: 1 } };
    expect(recoverResponseDigest("nonce-a", forward)).toBe(recoverResponseDigest("nonce-a", reverse));
  });

  it("refuses a reply that carries only one half of the grant pair", () => {
    // An engine writes both halves or neither, so a lone half is a shape no
    // engine signed; hashing it would surface only later, as "the signature
    // does not verify".
    const { grant_json: _grantJson, ...hashOnly } = PINNED_STATE_WITH_GRANT_PAIR;
    const { grant_hash: _grantHash, ...jsonOnly } = PINNED_STATE_WITH_GRANT_PAIR;
    expect(() => recoverResponseDigest("nonce-a", hashOnly)).toThrow(/only one half of the grant pair/);
    expect(() => recoverResponseDigest("nonce-a", jsonOnly)).toThrow(/only one half of the grant pair/);
    expect(() => recoverResponseDigest("nonce-a", { ...PINNED_STATE, grant_hash: null })).toThrow(
      /only one half of the grant pair/,
    );
  });

  it("binds the request's nonce, so an older reply cannot answer a newer prompt", () => {
    expect(recoverResponseDigest("nonce-a", PINNED_STATE)).not.toBe(recoverResponseDigest("nonce-b", PINNED_STATE));
  });

  it("changes when any part of the state changes", () => {
    const base = recoverResponseDigest("nonce-a", PINNED_STATE);
    expect(
      recoverResponseDigest("nonce-a", {
        ...PINNED_STATE,
        dsl: { ...PINNED_STATE.dsl!, yaml: "rules: {other: true}" },
      }),
    ).not.toBe(base);
    expect(recoverResponseDigest("nonce-a", { ...PINNED_STATE, dsl: { ...PINNED_STATE.dsl!, version: 2 } })).not.toBe(
      base,
    );
    // The status tag is under the signature too, and it is the field a caller
    // acts on hardest: a party who could flip `retired` to `active` without
    // breaking the digest could tell a wallet its rules were live when nothing
    // would fire. `core/engine/tests/unit/sign.rs` pins the same case.
    expect(
      recoverResponseDigest("nonce-a", { ...PINNED_STATE, dsl: { ...PINNED_STATE.dsl!, status: "retired" } }),
    ).not.toBe(base);
    const withGrantPair = recoverResponseDigest("nonce-a", PINNED_STATE_WITH_GRANT_PAIR);
    expect(withGrantPair).not.toBe(base);
    expect(recoverResponseDigest("nonce-a", { ...PINNED_STATE_WITH_GRANT_PAIR, grant_hash: null })).not.toBe(
      withGrantPair,
    );
    expect(
      recoverResponseDigest("nonce-a", { ...PINNED_STATE_WITH_GRANT_PAIR, grant_json: { delegate: "0xdef" } }),
    ).not.toBe(withGrantPair);
    // `parked` against `active` is the other half of "is my automation
    // running?", so the lifecycle is under the signature too.
    expect(
      recoverResponseDigest("nonce-a", {
        ...PINNED_STATE,
        tenant: { ...PINNED_STATE.tenant!, state: "active", reason: null },
      }),
    ).not.toBe(base);
    expect(
      recoverResponseDigest("nonce-a", { ...PINNED_STATE, tenant: { ...PINNED_STATE.tenant!, since_block: 778 } }),
    ).not.toBe(base);
    expect(
      recoverResponseDigest("nonce-a", { ...PINNED_STATE, verified_notification_email: "other@example.com" }),
    ).not.toBe(base);
  });

  it("reproduces the preimage of an engine older than the email field", () => {
    const { verified_notification_email: _verifiedNotificationEmail, ...previousState } = PINNED_STATE_WITH_GRANT_PAIR;
    expect(recoverResponseDigest("nonce-a", previousState)).toBe(
      "0x905a87c2fc74abec3c0d66aa2951c59b9a7fb6f40b0d6e1c803db02341c83b44",
    );
  });

  it("reproduces the preimage of an engine older than the tenant field", () => {
    // Such an engine signed the three-field state, so a reply without
    // `tenant` must hash exactly those three fields — the digest the engine
    // pinned before the field existed.
    const {
      tenant: _tenant,
      verified_notification_email: _verifiedNotificationEmail,
      ...olderState
    } = PINNED_STATE_WITH_GRANT_PAIR;
    expect(recoverResponseDigest("nonce-a", olderState)).toBe(
      "0xb7679691de2da2e914458593a5bb0650424d3be2598d2e57dffb64f9b78a78cc",
    );
  });

  it("encodes an absent verified email as null rather than dropping the field", () => {
    const empty: RecoveredUserState = {
      dsl: null,
      tenant: { state: "none", adapter: null, since_block: null, reason: null },
      verified_notification_email: null,
    };
    const { verified_notification_email: _verifiedNotificationEmail, ...withoutEmail } = empty;
    expect(recoverResponseDigest("n", empty)).not.toBe(recoverResponseDigest("n", withoutEmail));
  });

  it("reproduces the engine's bytes for a document whose registry version is unknown", () => {
    // `json` is what serde emits for a state whose `version` is `None`, generated
    // by `core/client/tests/vectors.rs`. The digest is keccak over the nonce and
    // exactly those bytes, so re-encoding the parsed reply must give them back.
    const { json } = vectors.recoverReplyNullVersion;
    const state = JSON.parse(json) as RecoveredUserState;
    expect(state.dsl?.version).toBeNull();
    expect(recoverResponseDigest("nonce-a", state)).toBe(keccak256(stringToHex(`nonce-a${json}`)));
  });
});

describe("assertRecoverResponseSignedByEngine", () => {
  it("accepts a reply signed by the registry's engineSigKey", async () => {
    const engineSig = await signDigest(ENGINE_KEY, recoverResponseDigest("nonce-a", PINNED_STATE));
    await expect(
      assertRecoverResponseSignedByEngine({
        nonce: "nonce-a",
        state: PINNED_STATE,
        engineSig,
        engineSigKey: ENGINE_ADDRESS,
      }),
    ).resolves.toBeUndefined();
  });

  it("rejects a well-formed signature from any other key", async () => {
    // The whole point of the check. HPKE proves the reply came from whoever
    // holds the *encryption* secret; it says nothing about who authored the
    // plaintext, and the plaintext here is the confidential rule the user is
    // about to be shown and edit.
    const impostor: Hex = `0x${"77".repeat(32)}`;
    const engineSig = await signDigest(impostor, recoverResponseDigest("nonce-a", PINNED_STATE));
    await expect(
      assertRecoverResponseSignedByEngine({
        nonce: "nonce-a",
        state: PINNED_STATE,
        engineSig,
        engineSigKey: ENGINE_ADDRESS,
      }),
    ).rejects.toThrow(/not the registry's engineSigKey/);
  });

  it("rejects a genuine signature over a different state", async () => {
    const engineSig = await signDigest(ENGINE_KEY, recoverResponseDigest("nonce-a", PINNED_STATE));
    const tampered = { ...PINNED_STATE, dsl: { ...PINNED_STATE.dsl!, yaml: "rules: {evil: true}" } };
    await expect(
      assertRecoverResponseSignedByEngine({
        nonce: "nonce-a",
        state: tampered,
        engineSig,
        engineSigKey: ENGINE_ADDRESS,
      }),
    ).rejects.toThrow(/not the registry's engineSigKey/);
  });

  it("names a missing or malformed engine_sig as such, not as a decode failure", async () => {
    // The reply is parsed JSON cast to a type, so the field's presence is a
    // claim rather than a check. Left unguarded, an engine that stopped
    // sending it surfaced as a TypeError from inside viem.
    for (const bad of [undefined, null, "", "0xdead", `0x${"11".repeat(64)}`]) {
      await expect(
        assertRecoverResponseSignedByEngine({
          nonce: "nonce-a",
          state: PINNED_STATE,
          engineSig: bad as Hex,
          engineSigKey: ENGINE_ADDRESS,
        }),
        `${String(bad)} must be refused by shape`,
      ).rejects.toThrow(/engine_sig must be a 65-byte/);
    }
  });

  it("rejects a genuine reply replayed against a different request", async () => {
    const engineSig = await signDigest(ENGINE_KEY, recoverResponseDigest("nonce-a", PINNED_STATE));
    await expect(
      assertRecoverResponseSignedByEngine({
        nonce: "nonce-b",
        state: PINNED_STATE,
        engineSig,
        engineSigKey: ENGINE_ADDRESS,
      }),
    ).rejects.toThrow(/not the registry's engineSigKey/);
  });
});

describe("assertRecoveredTenantValid", () => {
  it("accepts an absent lifecycle only as an unknown observation", () => {
    const { tenant: _tenant, ...olderState } = PINNED_STATE;
    expect(() => assertRecoveredTenantValid(olderState)).not.toThrow();
  });

  it("rejects contradictory and malformed lifecycle fields", () => {
    expect(() =>
      assertRecoveredTenantValid({
        ...PINNED_STATE,
        tenant: { state: "none", adapter: PINNED_STATE.tenant!.adapter, since_block: null, reason: null },
      }),
    ).toThrow(/state `none`/);
    expect(() =>
      assertRecoveredTenantValid({
        ...PINNED_STATE,
        tenant: { state: "active", adapter: "not-an-address", since_block: 1, reason: null },
      }),
    ).toThrow(/tenant.adapter/);
    expect(() =>
      assertRecoveredTenantValid({
        ...PINNED_STATE,
        tenant: { state: "parked", adapter: PINNED_STATE.tenant!.adapter, since_block: 1, reason: null },
      }),
    ).toThrow(/recognised reason/);
  });

  it("accepts a tenant the engine parked at boot", () => {
    const state = {
      ...PINNED_STATE,
      tenant: { ...PINNED_STATE.tenant!, state: "parked" as const, reason: "dsl_unloadable_at_boot" as const },
    };
    expect(() => assertRecoveredTenantValid(state)).not.toThrow();
  });
});
