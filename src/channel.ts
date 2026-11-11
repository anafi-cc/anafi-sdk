/**
 * Provides the confidential request and response channel for engine calls.
 *
 * A one-shot envelope lets the engine read a push, but it provides no private
 * reply path. The sender retains its HPKE context and exports a symmetric
 * response key. The engine derives the same key from the context that opens the
 * request. The reply is an AEAD ciphertext and its nonce. It has no separate
 * key exchange.
 *
 * The request and export `info` strings must match the constants in
 * `core/common/src/channel.rs` byte for byte. A request-tag mismatch makes the
 * envelope unreadable. An export-tag mismatch produces a response key that
 * cannot decrypt the reply.
 *
 * The caller chooses the request tag. `POST /user/recover` uses the constant
 * below. Other calls use domain-specific tags, such as `dslSealInfo` or
 * `notificationEmailSealInfo`. The export tag stays constant because the
 * request tag already separates the context.
 */

import { suite, type SealedEnvelope } from "./seal";

/** The request domain-separation tag for the confidential recovery call. */
export const CONFIDENTIAL_CALL_REQUEST_INFO = new TextEncoder().encode("anafi/confidential-call/req/v1");
const RESPONSE_EXPORT_CTX = new TextEncoder().encode("anafi/confidential-call/resp/v1");

/** Length of the response key exported from the request's HPKE context. */
const RESPONSE_KEY_LENGTH_BYTES = 32;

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
 * The envelope uses the same wire format as `seal()`, with no extra bytes for
 * the response key. Each call uses a fresh ephemeral key, so equal inputs
 * produce different envelopes. The export leaves the request state unchanged.
 * The retained response key permits the caller to open the reply.
 */
export async function sealRequest(
  enginePubkey: Uint8Array,
  info: Uint8Array,
  payload: Uint8Array,
): Promise<{ sealed: SealedEnvelope; secret: ResponseSecret }> {
  const recipientPublicKey = await suite.kem.deserializePublicKey(enginePubkey as unknown as ArrayBuffer);
  const sender = await suite.createSenderContext({ recipientPublicKey, info });
  const ct = await sender.seal(payload as unknown as ArrayBuffer);
  const responseKey = await sender.export(RESPONSE_EXPORT_CTX as unknown as ArrayBuffer, RESPONSE_KEY_LENGTH_BYTES);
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
