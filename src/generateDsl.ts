/**
 * Natural-language rule generation.
 *
 * The frontend half of a feature whose server half is not written yet: the
 * route below is the contract, and this file is what the webapp calls against
 * it. Landing it now rather than with the endpoint keeps the two halves
 * independent — the UI can be built, styled and exercised (including its
 * failure path, which a missing route produces for free) while the backend is
 * implemented separately.
 *
 * The shape follows the microdemo's proven `POST /api/ai/generate`
 * (`backend/src/routes/ai.rs`), so a port has nothing to reconcile.
 */
import type { Hex } from "./types";

/** How long a generation may take before the client gives up. Generous next to
 * the activity poll's ten seconds because a model round-trip is seconds, not
 * milliseconds, and a prompt abandoned at five would fail on latency alone. */
export const GENERATE_REQUEST_TIMEOUT_MS = 45_000;

/** What the caller sends. */
export interface GenerateDslRequest {
  /** The user's description, in their own words. */
  prompt: string;
  /** The account the rule will run against, so the model can name it where a
   * rule refers to "my wallet". Optional: a prompt that names no account still
   * generates, it just cannot self-reference. */
  aa?: Hex;
}

/** What the backend answers with. */
export interface GenerateDslResponse {
  /** The generated document, as DSL text. Never committed by this call — it is
   * a draft for the editor, and the user still signs it themselves. */
  yaml: string;
}

/**
 * `POST /api/ai/generate` — turn a description into a DSL document.
 *
 * Returns text only. It deliberately cannot commit, sign or stage anything:
 * generation produces a draft, and every path to the chain still runs through
 * the same review-and-sign the user would face if they had typed it. A model
 * that could commit would be a model that could move funds.
 */
export async function generateDsl(
  backendUrl: string,
  request: GenerateDslRequest,
  fetchImpl: typeof fetch,
): Promise<string> {
  const res = await fetchImpl(`${backendUrl}/api/ai/generate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(GENERATE_REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`generateDsl failed: ${res.status} ${await res.text()}`);
  }
  const body = (await res.json()) as GenerateDslResponse;
  if (typeof body.yaml !== "string" || body.yaml.trim() === "") {
    throw new Error("generateDsl returned no document");
  }
  return body.yaml;
}
