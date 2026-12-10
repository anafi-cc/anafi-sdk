import type { OutboxTaskStatus } from "./activity";
import type { RedemptionSkipRefusalCode } from "./redemptionSkip";

/**
 * The failures a request to the Anafi backend raises, as values a caller can
 * branch on: the HTTP status the backend answered with, or none when no
 * answer arrived, and — for a document the engine refused to stage — the
 * engine's own reason.
 */

/**
 * A backend request that did not succeed.
 *
 * `status` is the HTTP status the backend answered with, or `null` when no
 * answer arrived at all (the connection failed or the request timed out);
 * `responseText` is the body it answered with, empty when there was none. The
 * failure behind a `null` status is the error's `cause`.
 */
export class BackendRequestError extends Error {
  readonly route: string;
  readonly status: number | null;
  readonly responseText: string;

  constructor(params: {
    route: string;
    status: number | null;
    responseText: string;
    message?: string;
    cause?: unknown;
  }) {
    super(
      params.message ?? `${params.route} failed: ${params.status ?? "no answer"} ${params.responseText}`.trimEnd(),
      { cause: params.cause },
    );
    this.name = "BackendRequestError";
    this.route = params.route;
    this.status = params.status;
    this.responseText = params.responseText;
  }
}

/**
 * The backend answered a status that is not a success, and its body did not
 * read. `responseText` is empty; the read failure is the error's `cause`.
 */
export class BackendResponseUnreadableError extends BackendRequestError {
  constructor(params: { route: string; status: number; cause: unknown }) {
    super({ ...params, responseText: "" });
    this.name = "BackendResponseUnreadableError";
  }
}

/**
 * The engine refused to stage a document: the backend relayed the engine's
 * `422`, and the refusal sealed to this client inside it opened.
 *
 * `refusal` is the engine's reason exactly as it wrote it, for showing to the
 * document's author; the message prefixes it with `the engine refused the
 * document:`.
 */
export class DslStageRefusedError extends BackendRequestError {
  readonly refusal: string;

  constructor(params: { route: string; status: number; responseText: string; refusal: string }) {
    super({ ...params, message: `the engine refused the document: ${params.refusal}` });
    this.name = "DslStageRefusedError";
    this.refusal = params.refusal;
  }
}

/**
 * The engine refused to skip a payment: the backend answered 404 or 409 with
 * a refusal body. The engine did not change the task.
 *
 * `code` is the reason. `currentStatus` is the task status at the refusal, or
 * `null` when the engine holds no task for the redemption id.
 */
export class RedemptionSkipRefusedError extends BackendRequestError {
  readonly code: RedemptionSkipRefusalCode;
  readonly currentStatus: OutboxTaskStatus | null;

  constructor(params: {
    route: string;
    status: number;
    responseText: string;
    code: RedemptionSkipRefusalCode;
    currentStatus: OutboxTaskStatus | null;
  }) {
    super({
      route: params.route,
      status: params.status,
      responseText: params.responseText,
      message: `the engine refused to skip the payment: ${params.code}`,
    });
    this.name = "RedemptionSkipRefusedError";
    this.code = params.code;
    this.currentStatus = params.currentStatus;
  }
}

/**
 * The client does not know whether the engine skipped the payment. The
 * request got no answer, the backend answered a 5xx other than 503, or an
 * answer of any status did not read, decode or open. The engine can have applied the skip, so
 * read the activity of the wallet again to learn the task state.
 *
 * `status` is the HTTP status, or `null` when no answer arrived. The failure
 * behind it is the error's `cause`.
 */
export class RedemptionSkipOutcomeUnknownError extends BackendRequestError {
  constructor(params: { route: string; status: number | null; responseText: string; cause?: unknown }) {
    super({
      ...params,
      message: `the outcome of the skip is not known: ${params.status ?? "no answer"} ${params.responseText}`.trimEnd(),
    });
    this.name = "RedemptionSkipOutcomeUnknownError";
  }
}
