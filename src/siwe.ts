/**
 * The one EIP-4361 renderer every SDK sign-in goes through — `recover`, the
 * generate-route session and the notification-email code request — mirroring
 * `core/client/src/siwe.rs`'s single template, so the engine's and backend's
 * parser has one text to agree with rather than one per call site.
 */
import { getAddress } from "viem";
import type { Hex } from "./types";

/** Fields whose exact ordering and labels make one EIP-4361 message. */
export interface SiweMessageFields {
  domain: string;
  address: Hex;
  statement: string;
  uri: string;
  chainId: number;
  nonce: string;
  issuedAt: string;
  expiresAt?: string;
  resources?: readonly string[];
}

/** Renders the single EIP-4361 template used by every SDK sign-in. */
export function renderSiweMessage(fields: SiweMessageFields): string {
  const lines = [
    `${fields.domain} wants you to sign in with your Ethereum account:`,
    getAddress(fields.address),
    "",
    fields.statement,
    "",
    `URI: ${fields.uri}`,
    "Version: 1",
    `Chain ID: ${fields.chainId}`,
    `Nonce: ${fields.nonce}`,
    `Issued At: ${fields.issuedAt}`,
  ];
  if (fields.expiresAt !== undefined) lines.push(`Expiration Time: ${fields.expiresAt}`);
  if (fields.resources && fields.resources.length > 0) {
    lines.push("Resources:", ...fields.resources.map((resource) => `- ${resource}`));
  }
  return lines.join("\n");
}
