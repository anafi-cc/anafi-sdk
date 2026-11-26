/**
 * Natural-language rule generation against `POST /api/dsl/generate`, and the
 * EIP-4361 sign-in that gates it.
 *
 * The route keys its per-address quota on the address recovered from the
 * signature. It also applies global and per-IP quotas. A caller signs once
 * and reuses the pair while the backend accepts its session window. The route
 * returns text only.
 *
 * A deployment with no DSL-generation section in its configuration serves no such route, and
 * every call then answers 404 — which {@link GenerateDslError} reports as
 * `unavailable`, a state distinct from a generation that was tried and failed.
 */
import type { Hex } from "./types";
import { renderSiweMessage } from "./siwe";

/** Maximum wait for 1 DSL generation request, in milliseconds. */
const GENERATE_REQUEST_TIMEOUT_MS = 45_000;

/**
 * The failure category for a generation response.
 *
 * - `unavailable` — no such route on this deployment. A rephrased prompt will
 *   not help; the server never saw the first one.
 * - `signIn` — the sign-in did not verify, which is what an expired session
 *   looks like from here. The caller drops its cached pair and signs again.
 * - `failed` — everything else, including every refusal the backend words
 *   itself. {@link GenerateDslError.reason} carries that wording.
 */
export type GenerateDslFailure = "unavailable" | "signIn" | "failed";

/** A generation that produced no document, carrying which kind of failure it
 * was and, where the backend worded one, the sentence it sent. */
export class GenerateDslError extends Error {
  readonly failure: GenerateDslFailure;
  /** The backend's own sentence about this refusal — a cap that is spent, a
   * rule the grammar cannot express — meant to be shown as it is. Absent when
   * the failure carried no body, which is every failure the route did not
   * author. */
  readonly reason?: string;

  constructor(failure: GenerateDslFailure, message: string, reason?: string) {
    super(message);
    this.name = "GenerateDslError";
    this.failure = failure;
    this.reason = reason;
  }
}

/** The sentence a failed response worded for the user, or `undefined` for a
 * body that carried none. Never throws: the body of a failure is not
 * something to fail over. */
async function refusalSentence(res: Response): Promise<string | undefined> {
  try {
    const body = (await res.json()) as { error?: unknown };
    return typeof body.error === "string" && body.error.trim() !== "" ? body.error : undefined;
  } catch {
    return undefined;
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
  /** The document already in the editor, when there is one. Its presence is
   * what turns "write me a rule" into "change this rule", with no mode switch
   * on either side. */
  currentYaml?: string;
  /**
   * The caller's RFC 3339 clock with an offset. Callers must send this value.
   * The clock resolves descriptions that depend on a relative date.
   *
   * The backend accepts a request that omits both `now` and `timezone`. It
   * rejects a request that has only 1 of these fields. Without a clock, the
   * model must refuse descriptions that need a relative date.
   */
  now: string;
  /** The caller's IANA timezone, e.g. `Europe/Berlin`. Travels with
   * {@link now} and is refused without it: the offset says what the clock
   * reads, and only the zone name says which rule a `calendar` rule must
   * follow when that offset changes under it. */
  timezone: string;
  /** The EIP-4361 message the caller signed, verbatim — see
   * {@link siweSessionMessage}. The backend verifies these exact bytes and
   * never re-renders them from fields, so a message that differs by one
   * character fails. */
  siweMessage: string;
  /** The 65-byte `personal_sign` signature over {@link siweMessage},
   * `0x`-prefixed hex. */
  signature: Hex;
}

/**
 * Builds the EIP-4361 sign-in for this route's session credential.
 *
 * The message uses {@link renderSiweMessage} with this route's statement and
 * omits `Expiration Time`. The backend derives expiry from `Issued At` and its
 * configured session window.
 *
 * `domain` must equal the SIWE domain in the backend's configuration, which is the
 * host of the page that asks for the signature. `chainId` identifies the
 * chain that the backend serves.
 */
export function siweSessionMessage(args: {
  domain: string;
  eoa: Hex;
  chainId: number;
  nonce: string;
  issuedAt: string;
}): string {
  return renderSiweMessage({
    domain: args.domain,
    address: args.eoa,
    statement: "Sign in to Anafi to write rules from a description.",
    uri: `https://${args.domain}`,
    chainId: args.chainId,
    nonce: args.nonce,
    issuedAt: args.issuedAt,
  });
}

/** What the backend answers with. */
export interface GenerateDslResponse {
  /** The generated document, as DSL text. Never committed by this call — it is
   * a draft for the editor, and the user still signs it themselves. */
  yaml: string;
}

/**
 * `POST /api/dsl/generate` — turn a description into a DSL document.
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
  const res = await fetchImpl(`${backendUrl}/api/dsl/generate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(GENERATE_REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    const reason = await refusalSentence(res);
    const failure: GenerateDslFailure = res.status === 404 ? "unavailable" : res.status === 401 ? "signIn" : "failed";
    throw new GenerateDslError(failure, `generateDsl failed: ${res.status} ${reason ?? ""}`, reason);
  }
  const body = (await res.json()) as GenerateDslResponse;
  if (typeof body.yaml !== "string" || body.yaml.trim() === "") {
    throw new GenerateDslError("failed", "generateDsl returned no document");
  }
  return body.yaml;
}
