import { getAddress, hexToBytes, isAddress, keccak256, toBytes } from "viem";
import { DslStageRefusedError } from "./backendErrors";
import { responseRecord } from "./responseRecord";
import { renderSiweMessage } from "./siwe";
import type { Hex } from "./types";

/** Rust's `is_ascii_whitespace` set (no vertical tab), removed only at the edges. */
const ASCII_EDGE_WHITESPACE = /^[\t\n\f\r ]+|[\t\n\f\r ]+$/g;
/** ASCII whitespace that makes a bare address invalid once it occurs inside. */
const ASCII_INTERIOR_WHITESPACE = /[\t\n\f\r ]/;
/** Display-name and list syntax the bare-address contract refuses. */
const FORBIDDEN_ADDR_SPEC_CHARACTERS = /[<>,;"]/;
/** The exact lowercase wire shape of a 16-byte code token. */
const CODE_TOKEN = /^0x[0-9a-f]{32}$/;

/** Canonicalizes an email exactly as the shared Rust comparison key does. */
export function canonicalNotificationEmail(raw: string): string | null {
  const trimmed = raw.replace(ASCII_EDGE_WHITESPACE, "");
  if (
    trimmed.length === 0 ||
    /[\u0080-\uffff]/.test(trimmed) ||
    ASCII_INTERIOR_WHITESPACE.test(trimmed) ||
    FORBIDDEN_ADDR_SPEC_CHARACTERS.test(trimmed)
  ) {
    return null;
  }
  return trimmed.toLowerCase();
}

/** Builds the SIWE resource binding one wallet to the hash of one canonical inbox. */
export function notificationEmailCodeResourceUri(aa: Hex, canonicalEmail: string): string {
  const account = getAddress(aa).toLowerCase();
  return `urn:anafi:notification-email-code:${account}:${keccak256(toBytes(canonicalEmail))}`;
}

/** The two email-verification routes whose HPKE contexts must not be interchangeable. */
export type NotificationEmailRoute = "request_code" | "verify_code";

/** Builds the purpose-, network- and wallet-bound HPKE info bytes for one email route. */
export function notificationEmailSealInfo(route: NotificationEmailRoute, network: string, aa: Hex): Uint8Array {
  const routeName = route === "request_code" ? "request-code" : route === "verify_code" ? "verify-code" : null;
  if (routeName === null) throw new Error(`unknown notification-email route ${JSON.stringify(route)}`);
  const prefix = toBytes(`anafi/notification-email/${routeName}/${network}/`);
  return new Uint8Array([...prefix, ...hexToBytes(getAddress(aa))]);
}

/** Fields the notification-code EIP-4361 sign-in signs. */
export interface NotificationEmailCodeSignInFields {
  /** The authority that requests the signature, such as `app.ana.fi` or `localhost:3000`. */
  domain: string;
  /** The dapp URI in the EIP-4361 field block. */
  uri: string;
  /** The owner account that must sign. */
  owner: Hex;
  /** The chain whose account authorization the engine checks. */
  chainId: number;
  /** The single-use nonce in the EIP-4361 message. */
  nonce: string;
  /** The issue instant as RFC 3339 text, copied verbatim into the message. */
  issuedAt: string;
  /** The expiry instant as RFC 3339 text, copied verbatim into the message. */
  expiresAt: string;
  /** The wallet whose notification inbox the request verifies. */
  aa: Hex;
  /**
   * The canonical email that the signer sees and that the resource hash includes.
   * The renderer throws unless {@link canonicalNotificationEmail} returns the same value.
   */
  canonicalEmail: string;
}

/** Renders the email-code sign-in byte-for-byte like Rust's NotificationEmailCodeSignIn. */
export function notificationEmailCodeSiweMessage(fields: NotificationEmailCodeSignInFields): string {
  if (canonicalNotificationEmail(fields.canonicalEmail) !== fields.canonicalEmail) {
    throw new Error("canonicalEmail must already be in notification-email canonical form");
  }
  return renderSiweMessage({
    domain: fields.domain,
    address: fields.owner,
    statement: `Verify ${fields.canonicalEmail} to receive notifications from wallet ${getAddress(fields.aa).toLowerCase()}.`,
    uri: fields.uri,
    chainId: fields.chainId,
    nonce: fields.nonce,
    issuedAt: fields.issuedAt,
    expiresAt: fields.expiresAt,
    resources: [notificationEmailCodeResourceUri(fields.aa, fields.canonicalEmail)],
  });
}

/** Whether the code email was accepted by SMTP or failed after the reservation was spent. */
export type CodeEmailDelivery = "sent" | "failed";

/** The engine's result from requesting a notification-email code. */
export type NotificationEmailCodeRequestOutcome =
  | { kind: "already_verified" }
  | { kind: "invalid_email" }
  | { kind: "mail_not_configured" }
  | { kind: "retry_after"; seconds: number }
  | { kind: "code_issued"; code_token: string; delivery: CodeEmailDelivery };

/** The opened reply to a notification-email code request. */
export interface NotificationEmailCodeRequestReply {
  /** The wallet copied from the outer request. */
  aa: Hex;
  /** The canonical email, or `null` only for `invalid_email`. */
  email: string | null;
  /** The result of the code request. */
  outcome: NotificationEmailCodeRequestOutcome;
}

/** The engine's result from checking a notification-email code. */
export type NotificationEmailCodeVerifyOutcome =
  | { kind: "verified" }
  | { kind: "wrong_code"; attempts_left: number }
  | { kind: "code_token_invalid" };

/** The opened reply to a notification-email code verification. */
export interface NotificationEmailCodeVerifyReply {
  /** The wallet copied from the outer request. */
  aa: Hex;
  /** The canonical pending email for `verified` and `wrong_code`, or `null` for `code_token_invalid`. */
  email: string | null;
  /** The result of code verification. */
  outcome: NotificationEmailCodeVerifyOutcome;
}

/** Reads one response address without changing its wire spelling. */
function replyAddress(value: unknown, label: string): Hex {
  if (typeof value !== "string" || !isAddress(value, { strict: false }))
    throw new Error(`${label}: invalid account address`);
  return value as Hex;
}

/** Reads the canonical email-or-null field shared by both replies. */
function replyEmail(value: unknown, label: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string") throw new Error(`${label}: expected a string or null`);
  return value;
}

/** Reads one JSON count only when it is a safe non-negative integer. */
function nonNegativeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error(`${label}: expected a non-negative integer`);
  return Number(value);
}

/** Reads and validates the request-code reply fields the UI acts on. */
export function readNotificationEmailCodeRequestReply(value: unknown): NotificationEmailCodeRequestReply {
  const body = responseRecord(value, "notification-email request reply");
  const aa = replyAddress(body.aa, "notification-email request reply.aa");
  const email = replyEmail(body.email, "notification-email request reply.email");
  const outcome = responseRecord(body.outcome, "notification-email request reply.outcome");
  let parsed: NotificationEmailCodeRequestOutcome;
  switch (outcome.kind) {
    case "already_verified":
    case "mail_not_configured":
      if (email === null) throw new Error(`${outcome.kind} must name the canonical email`);
      parsed = { kind: outcome.kind };
      break;
    case "invalid_email":
      if (email !== null) throw new Error("invalid_email must not claim a canonical email");
      parsed = { kind: "invalid_email" };
      break;
    case "retry_after":
      if (email === null) throw new Error("retry_after must name the canonical email");
      parsed = { kind: "retry_after", seconds: nonNegativeInteger(outcome.seconds, "retry_after.seconds") };
      break;
    case "code_issued":
      if (email === null) throw new Error("code_issued must name the canonical email");
      if (typeof outcome.code_token !== "string" || !CODE_TOKEN.test(outcome.code_token))
        throw new Error("code_issued.code_token is invalid");
      if (outcome.delivery !== "sent" && outcome.delivery !== "failed")
        throw new Error("code_issued.delivery is invalid");
      parsed = { kind: "code_issued", code_token: outcome.code_token, delivery: outcome.delivery };
      break;
    default:
      throw new Error(`notification-email request reply: unknown outcome ${JSON.stringify(outcome.kind)}`);
  }
  return { aa, email, outcome: parsed };
}

/** Reads and validates the verify-code reply fields the UI acts on. */
export function readNotificationEmailCodeVerifyReply(value: unknown): NotificationEmailCodeVerifyReply {
  const body = responseRecord(value, "notification-email verify reply");
  const aa = replyAddress(body.aa, "notification-email verify reply.aa");
  const email = replyEmail(body.email, "notification-email verify reply.email");
  const outcome = responseRecord(body.outcome, "notification-email verify reply.outcome");
  let parsed: NotificationEmailCodeVerifyOutcome;
  switch (outcome.kind) {
    case "verified":
      if (email === null) throw new Error("verified must name the canonical email");
      parsed = { kind: "verified" };
      break;
    case "wrong_code":
      if (email === null) throw new Error("wrong_code must name the canonical email");
      parsed = {
        kind: "wrong_code",
        attempts_left: nonNegativeInteger(outcome.attempts_left, "wrong_code.attempts_left"),
      };
      break;
    case "code_token_invalid":
      if (email !== null) throw new Error("code_token_invalid must not claim an email");
      parsed = { kind: "code_token_invalid" };
      break;
    default:
      throw new Error(`notification-email verify reply: unknown outcome ${JSON.stringify(outcome.kind)}`);
  }
  return { aa, email, outcome: parsed };
}

/**
 * The engine refused to stage a document because it names a notification
 * email other than this wallet's verified inbox. A {@link DslStageRefusedError}
 * like every other staging refusal, so `refusal` is the engine's own reason.
 */
export class NotificationEmailNotVerifiedError extends DslStageRefusedError {
  constructor(params: { route: string; status: number; responseText: string; refusal: string }) {
    super(params);
    this.name = "NotificationEmailNotVerifiedError";
  }
}
