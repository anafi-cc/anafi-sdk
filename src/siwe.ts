/**
 * Renders the shared EIP-4361 text for SDK sign-ins.
 * Its output matches the EIP-4361 renderer of the Rust client.
 */
import { getAddress } from "viem";
import type { Hex } from "./types";

/** Fields whose exact ordering and labels make one EIP-4361 message. */
export interface SiweMessageFields {
  /** The EIP-4361 authority that requests the signature. */
  domain: string;
  /** The Ethereum account that signs the message. */
  address: Hex;
  /** The purpose text after the account address. */
  statement: string;
  /** The URI in the EIP-4361 field block. */
  uri: string;
  /** The chain ID in the EIP-4361 field block. */
  chainId: number;
  /** The single-use nonce in the EIP-4361 field block. */
  nonce: string;
  /** The issue time as RFC 3339 text, copied verbatim into `Issued At`. */
  issuedAt: string;
  /** The expiry time as RFC 3339 text, copied verbatim into `Expiration Time`. Omit this field for no expiry line. */
  expiresAt?: string;
  /** The resource URIs. Omit this field for no `Resources` block. */
  resources?: readonly string[];
}

/** Renders the supplied fields as the SDK EIP-4361 message text. */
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
