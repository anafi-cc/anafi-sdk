import { describe, expect, it } from "vitest";
import { CONFIDENTIAL_CALL_REQUEST_INFO, openResponse, sealRequest } from "../src/channel";
import { dslSealInfo, seal, suite } from "../src/seal";

/**
 * The reply leg, exercised end to end within TypeScript.
 *
 * This file stands in for the engine rather than talking to one: it holds the
 * recipient's own X25519 key, so it can do what `channel::open_request` does —
 * rebuild the HPKE context from the envelope and export the same response key.
 * What that proves is that this SDK's half of the exchange is self-consistent
 * under any `info` tag, including a DSL push's account- and chain-bound one.
 *
 * What it deliberately does NOT prove is that TypeScript and Rust export the
 * same key from the same context. HPKE seals are randomised, so no fixture can
 * pin that the way `vectors.json` pins `dslSealInfo`. The live `dapp-e2e` is
 * where a TS-sealed push meets the real engine.
 */
const RESPONSE_EXPORT_CTX = new TextEncoder().encode("anafi/confidential-call/resp/v1");
const RESPONSE_KEY_LEN = 32;
const AA = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as const;
const NETWORK = "anvil";

/** Stand in for the engine: open `env` under `info` and export the reply key. */
async function engineResponseKey(recipientKey: CryptoKey | CryptoKeyPair, env: { kem_pk: number[]; ct: number[] }, info: Uint8Array) {
  const recipient = await suite.createRecipientContext({
    recipientKey,
    enc: new Uint8Array(env.kem_pk),
    info,
  });
  const payload = new Uint8Array(await recipient.open(new Uint8Array(env.ct)));
  const responseKey = await recipient.export(RESPONSE_EXPORT_CTX as unknown as ArrayBuffer, RESPONSE_KEY_LEN);
  return { payload, responseKey };
}

/** Seal a reply the way `Responder::seal_response` does: the suite's AEAD under
 * the exported key, a fresh 96-bit nonce, empty AAD. */
async function sealReply(responseKey: ArrayBuffer, body: Uint8Array) {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const aead = suite.aead.createEncryptionContext(responseKey);
  const ct = new Uint8Array(await aead.seal(nonce, body, new Uint8Array()));
  return { nonce: Array.from(nonce), ct: Array.from(ct) };
}

describe("sealRequest", () => {
  it("carries the payload and yields a key that opens the reply, under a DSL push's account-bound tag", async () => {
    const keyPair = await suite.kem.generateKeyPair();
    const enginePubkey = new Uint8Array(await suite.kem.serializePublicKey(keyPair.publicKey));
    const info = dslSealInfo(NETWORK, AA);
    const body = new TextEncoder().encode("salt‖yaml");

    const { sealed, secret } = await sealRequest(enginePubkey, info, body);
    const { payload, responseKey } = await engineResponseKey(keyPair.privateKey, sealed, info);
    expect(new TextDecoder().decode(payload)).toBe("salt‖yaml");

    const findings = JSON.stringify({ messages: ["rule 'x': pays this wallet itself"] });
    const reply = await sealReply(responseKey, new TextEncoder().encode(findings));
    expect(new TextDecoder().decode(await openResponse(secret, reply))).toBe(findings);
  });

  it("produces an envelope the one-way `seal` could have produced — the export costs nothing on the wire", async () => {
    // Both build the same HPKE context from the same (key, info); the export
    // reads it rather than changing it. This is what lets the engine answer a
    // push whose sender sealed one-way, and what makes adopting the reply leg a
    // client-only change.
    const keyPair = await suite.kem.generateKeyPair();
    const enginePubkey = new Uint8Array(await suite.kem.serializePublicKey(keyPair.publicKey));
    const info = dslSealInfo(NETWORK, AA);
    const body = new TextEncoder().encode("same payload");

    const oneWay = await seal(enginePubkey, info, body);
    const { sealed } = await sealRequest(enginePubkey, info, body);
    expect(sealed.kem_pk).toHaveLength(oneWay.kem_pk.length);
    expect(sealed.ct).toHaveLength(oneWay.ct.length);

    // And each opens on the other's terms: same context, same ciphertext shape.
    const fromOneWay = await engineResponseKey(keyPair.privateKey, oneWay, info);
    expect(new TextDecoder().decode(fromOneWay.payload)).toBe("same payload");
  });

  it("binds the reply to one request — another push's secret opens nothing", async () => {
    const keyPair = await suite.kem.generateKeyPair();
    const enginePubkey = new Uint8Array(await suite.kem.serializePublicKey(keyPair.publicKey));
    const info = dslSealInfo(NETWORK, AA);

    const first = await sealRequest(enginePubkey, info, new TextEncoder().encode("push A"));
    const second = await sealRequest(enginePubkey, info, new TextEncoder().encode("push B"));
    const { responseKey } = await engineResponseKey(keyPair.privateKey, first.sealed, info);
    const reply = await sealReply(responseKey, new TextEncoder().encode("for A only"));

    expect(new TextDecoder().decode(await openResponse(first.secret, reply))).toBe("for A only");
    await expect(openResponse(second.secret, reply)).rejects.toThrow();
  });

  it("separates the two request tags — a recover context does not open a DSL push", async () => {
    // The whole reason the tag is a parameter: a DSL push stays bound to its
    // account and chain while sharing this channel with `/user/recover`.
    const keyPair = await suite.kem.generateKeyPair();
    const enginePubkey = new Uint8Array(await suite.kem.serializePublicKey(keyPair.publicKey));

    const { sealed } = await sealRequest(enginePubkey, dslSealInfo(NETWORK, AA), new TextEncoder().encode("a document"));
    await expect(engineResponseKey(keyPair.privateKey, sealed, CONFIDENTIAL_CALL_REQUEST_INFO)).rejects.toThrow();
  });

  it("binds the account — a push sealed for one account does not open as another's", async () => {
    const keyPair = await suite.kem.generateKeyPair();
    const enginePubkey = new Uint8Array(await suite.kem.serializePublicKey(keyPair.publicKey));

    const { sealed } = await sealRequest(enginePubkey, dslSealInfo(NETWORK, AA), new TextEncoder().encode("a document"));
    const other = dslSealInfo(NETWORK, "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    await expect(engineResponseKey(keyPair.privateKey, sealed, other)).rejects.toThrow();
  });

  it("binds the chain — a push sealed for one network does not open at another's engine", async () => {
    const keyPair = await suite.kem.generateKeyPair();
    const enginePubkey = new Uint8Array(await suite.kem.serializePublicKey(keyPair.publicKey));

    const { sealed } = await sealRequest(enginePubkey, dslSealInfo(NETWORK, AA), new TextEncoder().encode("a document"));
    const elsewhere = dslSealInfo("xlayer-mainnet", AA);
    await expect(engineResponseKey(keyPair.privateKey, sealed, elsewhere)).rejects.toThrow();
  });
});
