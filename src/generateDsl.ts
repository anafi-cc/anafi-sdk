/**
 * Natural-language rule generation against `POST /api/dsl/generate`, and the
 * EIP-4361 sign-in that gates it.
 *
 * The route keys every quota on the address it recovers from that signature,
 * so a caller signs once and replays the pair for as long as the backend's
 * window accepts it. That is a session credential rather than a one-shot
 * authorization: a replay inside the window is expected, it costs one ECDSA
 * recover, and the route returns only text.
 *
 * A deployment with no `dsl_generation:` section serves no such route, and
 * every call then answers 404 — which {@link GenerateDslError} reports as
 * `unavailable`, a state distinct from a generation that was tried and failed.
 */
import type { Hex } from "./types";
import { renderSiweMessage } from "./siwe";

/** How long a generation may take before the client gives up. A model
 * round-trip is seconds rather than milliseconds, so this bound is generous
 * next to the activity poll's ten. */
const GENERATE_REQUEST_TIMEOUT_MS = 45_000;

/**
 * Why a generation did not produce a document. Each one asks the user for
 * something different, which is why they are separate rather than one flag:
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
  /** The caller's own clock, RFC 3339 with their offset
   * (`2026-09-03T20:15:00+01:00`). Required rather than optional: a
   * description saying "for a day" or "until the end of the month" has no
   * answer without it, and a caller who forgets it gets a rule dated from
   * whatever the model guessed. The backend accepts a request without it —
   * an older bundle in a browser someone left open — and the model then
   * refuses such a description rather than choosing a date. */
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
 * The EIP-4361 sign-in this route's session credential is built from.
 *
 * The shared {@link renderSiweMessage} template every SDK sign-in uses, with this
 * route's own statement and no `Expiration Time` — the backend bounds the
 * session from `Issued At` plus its configured window, so a second bound in
 * the message could only disagree with it.
 *
 * `domain` must equal the backend's configured `siwe_domain`, which is the
 * origin of the page asking for the signature, and `chainId` the chain that
 * backend serves: one origin serves every network, so the chain is what keeps
 * a session signed for one network's backend from being spent on another's.
 */
export function siweSessionMessage(args: { domain: string; eoa: Hex; chainId: number; nonce: string; issuedAt: string }): string {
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
