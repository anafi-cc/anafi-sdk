import { concat, hexToBytes, keccak256, toHex } from "viem";
import type { Hex, RoutingForm } from "./types";

/**
 * The Routing rule as DSL YAML.
 *
 * Deliberately the narrow shape the engine can actually redeem: an
 * `incoming_tx` trigger and a `send_one` with a literal `<N> <TOKEN>` amount.
 * Percentages, `trigger.value` expressions and multi-recipient sends all parse
 * but have no resolver, so they would be dropped as Unsupported.
 *
 * `value` is emitted for every condition except `anyTx`, including the "any
 * amount" one —
 * `incoming_tx`'s `ValueRange` filter always names a token; there is no
 * token-less "any token, any amount" shape. Omitting `value` entirely (an
 * earlier version of this function did, for `condition.kind === "any"`) does
 * not mean "any amount of `form.token`": `core/engine/src/triggers/incoming_tx.rs`
 * resolves a value-less trigger to the chain's *native coin*
 * (`Network::native_token()` — ETH on Anvil/Mainnet/Sepolia, OKB on X Layer),
 * an entirely different watched asset than an ERC-20 like USDC. A
 * USDC-denominated rule with no `value` line silently never fires for a USDC
 * transfer. "Any amount of `token`" is instead the open-upper range
 * `"0.. <TOKEN>"` (minimum 0, no maximum) — `ValueRange::OpenHi` in the DSL
 * (`core/dsl/src/ast.rs`), confirmed against the parser
 * (`core/dsl/src/build.rs`'s `parse_value_range_text`, which accepts a
 * literal `0` magnitude) and the `roundup_savings` rule in
 * `core/dsl/examples/09_value_expr_showcase.yaml`, which uses this exact
 * `"0.. USDC"` spelling.
 *
 * `anyTx` is the deliberate exception, and the only way to express "any
 * incoming transaction": omitting `value` entirely makes the engine watch the
 * native coin (`watched_tokens_for`'s `None` arm), which is exactly the asset a
 * wallet sends when it just sends. A native token needs no registry address
 * (`Token::is_native_on`), so this shape works on a chain where nothing but the
 * mock ERC-20 has been registered.
 */
export function buildRoutingDsl(form: RoutingForm): string {
  const trigger =
    form.condition.kind === "anyTx"
      ? // No `value:` line at all. This is the only condition that fires on a
        // plain wallet-to-wallet send, because a value-less `incoming_tx`
        // watches the chain's own native coin and needs no token registered.
        [`      type: incoming_tx`]
      : [`      type: incoming_tx`, `      value: "${valueRange(form)}"`];

  return [
    `rules:`,
    `  ${form.ruleName}:`,
    `    trigger:`,
    ...trigger,
    `    actions:`,
    `      - type: send_one`,
    `        to: "${form.destination}"`,
    `        value: "${form.amount} ${form.token}"`,
    ``,
  ].join("\n");
}

/** The `<range> <TOKEN>` text for every condition that names one. */
function valueRange(form: RoutingForm): string {
  const c = form.condition;
  if (c.kind === "any") return `0.. ${form.token}`;
  if (c.kind === "below") return `..${c.max} ${form.token}`;
  if (c.kind === "between") return `${c.min}..${c.max} ${form.token}`;
  // `anyTx` emits no range at all; callers must not reach here.
  throw new Error(`valueRange called for the value-less condition "${c.kind}"`);
}

const BYTES_32_HEX = /^0x[0-9a-fA-F]{64}$/;

/**
 * Reject any `value` that is not exactly `0x` followed by 64 hex characters.
 *
 * Checked on the raw string *before* decoding, not on the decoded byte
 * length: viem's `hexToBytes` silently left-pads an odd-length hex string
 * with a leading zero nibble instead of rejecting it (e.g. a 63-nibble
 * string decodes to 32 bytes with the first byte corrupted), so a
 * post-decode `length !== 32` check never catches that off-by-one-nibble
 * case.
 *
 * Shared by every 32-byte-hex value this package decodes with `hexToBytes` —
 * not just `salt` (see `dslUploadPayload`/`dslCommitment` below) but also
 * `client.ts`'s `readEngineEncKey`, which hits the exact same viem left-pad
 * hazard turning `AnafiRegistry.engineEncKey()`'s `bytes32` into the
 * `Uint8Array` `seal()` wants. One guard, one place the corner case is
 * documented, rather than a second copy that could drift or be forgotten.
 */
export function assertBytes32Hex(value: Hex, label: string): void {
  if (!BYTES_32_HEX.test(value)) {
    throw new Error(`${label} must be 32 bytes (0x + 64 hex characters), got "${value}"`);
  }
}

/** `assertBytes32Hex` specialised to `salt`'s error message. */
function assertSalt32Bytes(salt: Hex): void {
  assertBytes32Hex(salt, "salt");
}

/**
 * The sealed upload preimage: the 32-byte salt followed by the UTF-8 YAML.
 *
 * Decodes `salt` with viem's `hexToBytes` rather than Node's `Buffer` —
 * `Buffer` is not defined in the browser bundle the webapp imports this
 * package into.
 */
export function dslUploadPayload(salt: Hex, yaml: string): Uint8Array {
  assertSalt32Bytes(salt);
  const saltBytes = hexToBytes(salt);
  return new Uint8Array([...saltBytes, ...new TextEncoder().encode(yaml)]);
}

/** The on-chain commitment: `keccak256(salt ‖ yaml)`. */
export function dslCommitment(salt: Hex, yaml: string): Hex {
  assertSalt32Bytes(salt);
  return keccak256(concat([salt, toHex(new TextEncoder().encode(yaml))]));
}
