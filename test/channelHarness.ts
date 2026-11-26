/**
 * A fake engine for the request/response channel: it holds the recipient's
 * X25519 key, rebuilds the HPKE context and exports the reply key the way
 * the engine's Rust request opening does. It proves this package's half of the exchange
 * is self-consistent under a given `info` tag, not that TypeScript and Rust
 * export the same key — HPKE seals are randomised, so no fixture pins that leg;
 * the live end-to-end test of the Anafi dapp is where a TypeScript-sealed request meets the real engine.
 */
import type { SealedResponse } from "../src/channel";
import type { SealedEnvelope } from "../src/seal";
import { suite } from "../src/seal";

const RESPONSE_EXPORT_CONTEXT = new TextEncoder().encode("anafi/confidential-call/resp/v1");
const RESPONSE_KEY_LENGTH_BYTES = 32;

/** Opens one SDK request as the engine and seals the raw response bytes under its exported response key. */
export async function openRequestAndSealReply(
  recipientKey: CryptoKey | CryptoKeyPair,
  envelope: SealedEnvelope,
  info: Uint8Array,
  response: Uint8Array,
): Promise<{ request: Uint8Array; response: SealedResponse }> {
  const recipient = await suite.createRecipientContext({
    recipientKey,
    enc: new Uint8Array(envelope.kem_pk),
    info,
  });
  const request = new Uint8Array(await recipient.open(new Uint8Array(envelope.ct)));
  const responseKey = await recipient.export(
    RESPONSE_EXPORT_CONTEXT as unknown as ArrayBuffer,
    RESPONSE_KEY_LENGTH_BYTES,
  );
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const aead = suite.aead.createEncryptionContext(responseKey);
  const ciphertext = new Uint8Array(await aead.seal(nonce, response, new Uint8Array()));
  return { request, response: { nonce: Array.from(nonce), ct: Array.from(ciphertext) } };
}

/** Opens a JSON request as the engine and seals one JSON response. */
export async function openRequestAndSealJsonReply(
  recipientKey: CryptoKey | CryptoKeyPair,
  envelope: SealedEnvelope,
  info: Uint8Array,
  response: unknown,
): Promise<{ request: unknown; response: SealedResponse }> {
  const exchange = await openRequestAndSealReply(
    recipientKey,
    envelope,
    info,
    new TextEncoder().encode(JSON.stringify(response)),
  );
  return {
    request: JSON.parse(new TextDecoder().decode(exchange.request)) as unknown,
    response: exchange.response,
  };
}
