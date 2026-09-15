import { suite, type SealedEnvelope } from "./seal";

/**
 * The confidential request/response channel `POST /user/recover` runs on
 * (`core/common/src/channel.rs`).
 *
 * Distinct from `seal.ts`'s one-shot seal, and not interchangeable with it: a
 * one-shot envelope lets the engine read a push, but gives it no way to reply
 * that only this caller can open. Here the sender keeps its HPKE context,
 * **exports** a symmetric response key from it, and the engine derives the same
 * key from the context it reconstructs while opening the request. The reply
 * therefore does no key exchange of its own — it is a bare AEAD ciphertext plus
 * the nonce it was sealed under.
 *
 * The two `info` strings below are load-bearing and must match the Rust
 * constants byte for byte: a mismatch on the request tag makes the envelope
 * unopenable, and a mismatch on the export tag yields a response key that
 * decrypts nothing, both with no error until the far end.
 *
 * The request tag is the caller's to choose, because two routes ride this
 * channel under two different tags. `POST /user/recover` uses the constant
 * below. A DSL push passes `dslSealInfo(network, aa)` from `seal.ts` instead, so
 * that its envelope stays bound to one account on one chain while still earning
 * a reply leg — see `core/common/src/channel.rs`. The export tag stays a single
 * constant across both: it labels an export from a context the request tag
 * already separated.
 */
export const CONFIDENTIAL_CALL_REQUEST_INFO = new TextEncoder().encode("anafi/confidential-call/req/v1");
const RESPONSE_EXPORT_CTX = new TextEncoder().encode("anafi/confidential-call/resp/v1");

/** Length of the response key exported from the request's HPKE context. */
const RESPONSE_KEY_LEN = 32;

/**
 * The wire form of the sealed *response*. No encapsulated key: the response leg
 * reuses the key exported from the request, so all it carries is the freshly
 * random 96-bit AEAD nonce and the ciphertext.
 */
export interface SealedResponse {
  nonce: number[];
  ct: number[];
}

/** The handle that can open this request's reply, and nothing else's. */
export interface ResponseSecret {
  responseKey: ArrayBuffer;
}

/**
 * Seal a request to the engine's public key, keeping the response key.
 *
 * Mirrors `channel::seal_request`: one HPKE seal under `info`, then an export
 * from the resulting context. Pass {@link CONFIDENTIAL_CALL_REQUEST_INFO} for
 * `/user/recover`, or `dslSealInfo(network, aa)` for a DSL push; the opening end
 * must use the same bytes, and a mismatch fails silently until it gets there.
 *
 * The envelope this produces is byte-identical to what `seal()` produces for the
 * same `(key, info, payload)` — the export reads the HPKE context rather than
 * changing it. Sealing here therefore costs nothing on the wire and buys the
 * ability to read a reply.
 */
export async function sealRequest(enginePubkey: Uint8Array, info: Uint8Array, payload: Uint8Array): Promise<{ sealed: SealedEnvelope; secret: ResponseSecret }> {
  const recipientPublicKey = await suite.kem.deserializePublicKey(enginePubkey as unknown as ArrayBuffer);
  const sender = await suite.createSenderContext({ recipientPublicKey, info });
  const ct = await sender.seal(payload as unknown as ArrayBuffer);
  const responseKey = await sender.export(RESPONSE_EXPORT_CTX as unknown as ArrayBuffer, RESPONSE_KEY_LEN);
  return {
    sealed: { kem_pk: Array.from(new Uint8Array(sender.enc)), ct: Array.from(new Uint8Array(ct)) },
    secret: { responseKey },
  };
}

/**
 * Open a sealed response under the key exported when its request was sealed.
 *
 * The AEAD is used directly rather than through an HPKE context, because the
 * response leg has none — it is the suite's ChaCha20-Poly1305 keyed by the
 * exported secret, over an empty AAD, exactly as `ResponseSecret::open_response`
 * does on the Rust side.
 */
export async function openResponse(secret: ResponseSecret, response: SealedResponse): Promise<Uint8Array> {
  const aead = suite.aead.createEncryptionContext(secret.responseKey);
  const opened = await aead.open(new Uint8Array(response.nonce), new Uint8Array(response.ct), new Uint8Array());
  return new Uint8Array(opened);
}
