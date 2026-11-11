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
