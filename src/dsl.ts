import { concat, hexToBytes, keccak256, toHex } from "viem";
import type { Hex, RoutingForm, RoutingToken } from "./types";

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

  return [`rules:`, `  ${form.ruleName}:`, `    trigger:`, ...trigger, `    actions:`, ...sendAction(form), ``].join("\n");
}

/**
 * The send action, in whichever of the DSL's two forms fits the payee count.
 *
 * One payee is `send_one`; several is `send_batch`, which the engine resolves
 * into a single atomic redemption rather than one per payee
 * (`core/engine/src/redeem/resolve.rs`) — so a split either pays everyone or
 * pays no one. Emitting `send_batch` for a single payee would work but says
 * something the rule does not mean, and `send_one` is the shape every existing
 * rule and test already reads.
 */
function sendAction(form: RoutingForm): string[] {
  const [first, ...rest] = form.recipients;
  if (rest.length === 0) {
    return [`      - type: send_one`, `        to: "${first.destination}"`, `        value: "${first.amount} ${form.token}"`];
  }
  return [
    `      - type: send_batch`,
    `        recipients:`,
    ...form.recipients.map((r) => `          - { to: "${r.destination}", value: "${r.amount} ${form.token}" }`),
  ];
}

/**
 * Read a Routing rule back out of its YAML — the inverse of
 * {@link buildRoutingDsl}, and the only way the form can show a user the rule
 * their wallet is actually running.
 *
 * `null` means "this document is not one this form can represent", which is a
 * real and expected answer rather than a failure: the chain accepts any DSL,
 * and a rule hand-authored in the console (multiple rules, a trigger this form
 * has no control for, an action other than a single `send_one`, a token outside
 * {@link RoutingToken}) is a document the form would have to lie about. A
 * caller must render the plaintext read-only in that case rather than seed a
 * form from a partial parse — seeding from a partial parse would let a user
 * "edit" a rule into something quietly different from what they were shown, and
 * commit it in one signature.
 *
 * Deliberately a hand-rolled line reader rather than a YAML parse: this only
 * ever has to accept what `buildRoutingDsl` emits, so recognising exactly that
 * shape is both the whole requirement and the check that the shape is the one
 * expected. Pulling in a YAML dependency would accept a much wider language
 * than the form can round-trip, turning "cannot represent" into a much later
 * and more confusing failure.
 *
 * Round-tripping is the contract: `parseRoutingDsl(buildRoutingDsl(f))` equals
 * `f` for every form the UI can produce, pinned in `test/dsl.test.ts`.
 */
export function parseRoutingDsl(yaml: string): RoutingForm | null {
  const lines = yaml.split("\n");

  // Exactly one rule, or this is not a document the form owns. `buildRoutingDsl`
  // emits its name at exactly two spaces of indent, directly under `rules:`.
  const ruleNames = lines.map((l) => l.match(/^ {2}(\w+):\s*$/)).filter((m): m is RegExpMatchArray => m !== null);
  if (ruleNames.length !== 1) return null;
  const ruleName = ruleNames[0][1];

  // Split at `actions:` and read each half against its own half only. Scanning
  // the whole document instead would let the trigger's range pose as the
  // action's amount — `value: "0.. ETH"` satisfies an amount pattern as
  // readily as `value: "5 ETH"` does — so a rule watching one asset and
  // sending another would parse as though it did neither.
  const split = lines.findIndex((l) => /^\s*actions:\s*$/.test(l));
  if (split === -1) return null;
  const triggerLines = lines.slice(0, split);
  const actionLines = lines.slice(split + 1);

  const find = (where: string[], re: RegExp): RegExpMatchArray | null => {
    for (const line of where) {
      const m = line.match(re);
      if (m) return m;
    }
    return null;
  };

  if (!find(triggerLines, /^\s*type:\s*incoming_tx\s*$/)) return null;
  // Exactly one action, and it must be one of the two sends this form builds.
  if (actionLines.filter((l) => /^\s*-\s*type:\s*/.test(l)).length !== 1) return null;

  const parsed = find(actionLines, /^\s*-\s*type:\s*send_one\s*$/) ? parseSendOne(actionLines) : parseSendBatch(actionLines);
  if (!parsed) return null;
  const { recipients, token } = parsed;

  const condition = parseCondition(triggerLines, token);
  if (condition === null) return null;

  return { ruleName, token, condition, recipients };
}

/** The payees and their shared token, or `null` if the lines are not the
 * exact send shape `buildRoutingDsl` emits. Both parsers below return the
 * token alongside, because `RoutingForm` carries one token for the whole rule
 * and a document naming two is not a form this UI can show. */
type ParsedSend = { recipients: RoutingForm["recipients"]; token: RoutingToken };

function parseSendOne(actionLines: string[]): ParsedSend | null {
  const to = actionLines.map((l) => l.match(/^\s*to:\s*"(0x[0-9a-fA-F]{40})"\s*$/)).find((m) => m);
  const value = actionLines.map((l) => l.match(/^\s*value:\s*"([\d.]+)\s+(USDC|ETH)"\s*$/)).find((m) => m);
  if (!to || !value) return null;
  return { recipients: [{ destination: to[1] as Hex, amount: value[1] }], token: value[2] as RoutingToken };
}

/** `send_batch`'s inline-mapping rows: `- { to: "0x…", value: "<n> TOKEN" }`.
 * Every row must name the same token, and there must be at least two — a
 * one-row batch is a document this form would render as a `send_one` and
 * therefore could not round-trip. */
function parseSendBatch(actionLines: string[]): ParsedSend | null {
  if (!actionLines.some((l) => /^\s*-\s*type:\s*send_batch\s*$/.test(l))) return null;
  const rows = actionLines
    .map((l) => l.match(/^\s*-\s*\{\s*to:\s*"(0x[0-9a-fA-F]{40})",\s*value:\s*"([\d.]+)\s+(USDC|ETH)"\s*\}\s*$/))
    .filter((m): m is RegExpMatchArray => m !== null);
  if (rows.length < 2) return null;
  const token = rows[0][3] as RoutingToken;
  if (rows.some((r) => r[3] !== token)) return null;
  return { recipients: rows.map((r) => ({ destination: r[1] as Hex, amount: r[2] })), token };
}

/**
 * The trigger's `value:` range, as the condition that produced it.
 *
 * A trigger with no range at all is `anyTx` — the value-less `incoming_tx`
 * (see {@link buildRoutingDsl}'s note on why that watches the native coin).
 * The range must be denominated in the same token the action sends, because
 * `RoutingForm` carries one token for both; a document that watches one token
 * and sends another is outside what this form can represent, and is rejected
 * here rather than shown with one of the two silently dropped.
 */
function parseCondition(triggerLines: string[], token: RoutingToken): RoutingForm["condition"] | null {
  const ranges = triggerLines.map((l) => l.match(/^\s*value:\s*"([^"]*)"\s*$/)).filter((m): m is RegExpMatchArray => m !== null);
  if (ranges.length === 0) return { kind: "anyTx" };
  if (ranges.length !== 1) return null;

  const range = ranges[0][1];
  const suffix = ` ${token}`;
  if (!range.endsWith(suffix)) return null;
  const bounds = range.slice(0, -suffix.length);

  if (bounds === "0..") return { kind: "any" };
  const below = bounds.match(/^\.\.([\d.]+)$/);
  if (below) return { kind: "below", max: below[1] };
  const between = bounds.match(/^([\d.]+)\.\.([\d.]+)$/);
  if (between) return { kind: "between", min: between[1], max: between[2] };
  return null;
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
