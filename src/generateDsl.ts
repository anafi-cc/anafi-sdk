/**
 * Natural-language rule generation against `POST /api/ai/generate`.
 *
 * TODO: the route is not implemented on this backend yet, so every call
 * answers 404 and {@link GenerateDslError} reports `unavailable`. The request
 * and response shapes below are the contract the server half implements.
 */
import type { Hex } from "./types";

/** How long a generation may take before the client gives up. A model
 * round-trip is seconds rather than milliseconds, so this bound is generous
 * next to the activity poll's ten. */
const GENERATE_REQUEST_TIMEOUT_MS = 45_000;

/** Why a generation did not produce a document: `unavailable` when the route
 * is not there to answer, `failed` for everything a retry or a rephrasing
 * could plausibly get past. The two need different words in the UI — telling
 * someone to rephrase a prompt the server never saw is advice that cannot
 * work. */
export type GenerateDslFailure = "unavailable" | "failed";

/** A generation that produced no document, carrying which kind of failure it
 * was. */
export class GenerateDslError extends Error {
  readonly failure: GenerateDslFailure;

  constructor(failure: GenerateDslFailure, message: string) {
    super(message);
    this.name = "GenerateDslError";
    this.failure = failure;
  }
}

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
    throw new GenerateDslError(res.status === 404 ? "unavailable" : "failed", `generateDsl failed: ${res.status} ${await res.text()}`);
  }
  const body = (await res.json()) as GenerateDslResponse;
  if (typeof body.yaml !== "string" || body.yaml.trim() === "") {
    throw new GenerateDslError("failed", "generateDsl returned no document");
  }
  return body.yaml;
}
