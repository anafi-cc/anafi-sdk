/**
 * The Routing rule as DSL YAML, the parts that other forms share with it
 * (payee actions, value ranges, the email notify), and the payload and the
 * commitment of a document upload.
 *
 * Every form's builder and reader keep one contract, stated here once. Each
 * builder prints its rule in the normal layout of `normalLayout.ts`. Each
 * reader is a line reader over normal text only; a caller that holds text in
 * another layout normalizes it first. A reader accepts a document only if its
 * builder reproduces every byte, so a field the reader does not look at
 * (`enabled:`, `expiry:`, a `from:` filter) cannot hide in a document that then
 * reads back as though the field were absent. The readers' regexes follow the
 * normal layout, so a change to that layout changes them with it.
 *
 * Under `notifyByEmail`, each builder ends the actions with
 * {@link emailNotifyAction} and the message of its form from
 * {@link FORM_NOTIFY_MESSAGES}, and each reader reads it back.
 */

import { concat, hexToBytes, isAddress, keccak256, toHex } from "viem";
import { readFeesMethod, singleRuleDocument, splitDocument, type FeesMethod } from "./document";
import { printRuleDocument, type DslMap } from "./normalLayout";
import {
  ANY_WATCHED_TOKEN,
  OFF_RAMP_PROVIDER,
  OFF_RAMP_TOKEN,
  ROUTING_TOKENS,
  type BankHolder,
  type BankPayee,
  type Hex,
  type OnChainDsl,
  type RoutingCondition,
  type RoutingForm,
  type RoutingRecipient,
  type RoutingToken,
  type WatchedAsset,
} from "./types";

/**
 * A regex alternation of the escaped symbols in {@link ROUTING_TOKENS}.
 */
const TOKEN_SYMBOL_ALTERNATION = ROUTING_TOKENS.map((symbol) => symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(
  "|",
);

/** The email notification message for each form kind. */
export const FORM_NOTIFY_MESSAGES = {
  routing: "Your Routing automation fired.",
  swap: "Your Swap automation fired.",
  dca: "Your DCA automation fired.",
  limit: "Your Limit order automation fired.",
  standing_order: "Your Standing order automation fired.",
  reimburse: "Your Reimburse automation fired.",
  builder: "Your Builder automation fired.",
} as const;

/** Builds a `notify` action for the email channel with `message`. */
export function emailNotifyAction(message: string): DslMap {
  return { type: "notify", channel: "email", message };
}

/** How many characters of leading whitespace `line` has. */
function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/**
 * Removes the first `notify` item: its `- type: notify` line and every line
 * indented under it. Returns the other action lines and whether it removed an
 * item.
 */
export function actionLinesWithoutNotify(actionLines: readonly string[]): { lines: string[]; notifyByEmail: boolean } {
  const at = actionLines.findIndex((line) => /^\s*-\s*type:\s*notify\s*$/.test(line));
  if (at === -1) return { lines: [...actionLines], notifyByEmail: false };
  const itemIndent = indentOf(actionLines[at]);
  let end = at + 1;
  while (end < actionLines.length && actionLines[end].trim() !== "" && indentOf(actionLines[end]) > itemIndent)
    end += 1;
  return { lines: [...actionLines.slice(0, at), ...actionLines.slice(end)], notifyByEmail: true };
}

/**
 * Builds the Routing rule as DSL YAML.
 *
 * Incoming-transfer conditions emit an `incoming_tx` trigger. Each one except
 * `anyTx` emits a `value` filter; the "any amount" condition uses the
 * open-upper range `"0.. <TOKEN>"`. An `anyTx` condition emits no value
 * filter, so it watches each token that the chain carries, and a percentage
 * payee uses the token that fired the rule. An `atTime` condition emits a
 * one-shot `at_fixed_time` trigger with no value filter.
 *
 * On-chain payees emit {@link payeeActions}: 1 `send_one` or `send_batch`
 * action, each payee a literal `<N> <TOKEN>` amount or a `trigger.value * <N>%`
 * share. A form with only bank payees emits no send.
 */
export function buildRoutingDsl(form: RoutingForm, feesMethod?: FeesMethod): string {
  const trigger: DslMap =
    form.condition.kind === "atTime"
      ? // The one-shot `at_fixed_time` Swap already emits, in the identical
        // one-element spelling — a rule that fires once, at an instant, and
        // pays out whatever its payees name. No `value:` and no token filter,
        // because no transfer fires it.
        //
        // A `"percent"` payee is *not* rewritten here: a Routing payee's unit
        // IS its token, so a fallback would have to invent the asset someone
        // is paid in. The engine refuses the document
        // (a `trigger.value` without a transfer trigger), and `routingIncompleteReason`
        // refuses it first with a reason the form can show — see its note.
        // `buildSwapDsl` treats a share under this trigger the same way.
        { type: "at_fixed_time", timestamps: [form.condition.timestamp] }
      : form.condition.kind === "anyTx"
        ? // No `value:` key at all — no amount filter and no token filter, so
          // the rule fires on any token the chain carries, native coin included.
          { type: "incoming_tx" }
        : { type: "incoming_tx", value: valueRangeText(form.condition, form.token) };
  const notify = form.notifyByEmail ? [emailNotifyAction(FORM_NOTIFY_MESSAGES.routing)] : [];
  const global = feesMethod ? { fees_method: { type: feesMethod.type, token: feesMethod.token } } : undefined;
  return printRuleDocument(form.ruleName, { trigger, actions: [...payeeActions(form.recipients), ...notify] }, global);
}

/**
 * Builds the actions that pay `recipients`: 1 {@link sendAction} for the
 * on-chain payees, then 1 {@link offRampAction} for each payee with a bank
 * account ({@link RoutingRecipient.bank}), in row order. No on-chain payee
 * emits no send.
 */
export function payeeActions(recipients: readonly RoutingRecipient[]): DslMap[] {
  const onChain = recipients.filter((r) => !r.bank);
  const send = onChain.length === 0 ? [] : [sendAction(onChain)];
  const offRamps = recipients.flatMap((r) => (r.bank ? [offRampAction(r, r.bank)] : []));
  return [...send, ...offRamps];
}

/**
 * Builds `send_one` for 1 recipient and `send_batch` for multiple recipients.
 */
function sendAction(recipients: readonly RoutingRecipient[]): DslMap {
  const [first, ...rest] = recipients;
  if (rest.length === 0) {
    return { type: "send_one", to: first.destination, value: tokenAmountOrShareText(first.amount, first.amountUnit) };
  }
  return {
    type: "send_batch",
    recipients: recipients.map((r) => ({ to: r.destination, value: tokenAmountOrShareText(r.amount, r.amountUnit) })),
  };
}

/**
 * Builds one `off_ramp` action for a bank payee. The action sends the value in
 * EURe to `bank` through the configured provider.
 *
 * The value is a literal `"<n> EURe"` or `"trigger.value * <n>%"`.
 */
function offRampAction(recipient: RoutingRecipient, bank: BankPayee): DslMap {
  const holder: DslMap =
    bank.holder.kind === "person"
      ? { first_name: bank.holder.firstName, last_name: bank.holder.lastName }
      : { company_name: bank.holder.companyName };
  return {
    type: "off_ramp",
    provider: OFF_RAMP_PROVIDER,
    value: tokenAmountOrShareText(recipient.amount, recipient.amountUnit),
    to: { iban: bank.iban, ...holder, country: bank.country },
    ...(bank.memo === "" ? {} : { memo: bank.memo }),
  };
}

/**
 * Formats an amount as a literal `"<n> <TOKEN>"` value or as the percentage
 * value `"trigger.value * <n>%"`.
 */
export function tokenAmountOrShareText(amount: string, unit: RoutingToken | "percent"): string {
  return unit === "percent" ? `trigger.value * ${amount}%` : `${amount} ${unit}`;
}

/**
 * Parses a complete literal amount or percentage expression. A literal has
 * the form `"<n> <TOKEN>"`. A percentage has the form
 * `"trigger.value * <n>%"`. Returns `null` for any other expression.
 */
export function parseTokenAmountOrShareText(text: string): Pick<RoutingRecipient, "amount" | "amountUnit"> | null {
  const literal = text.match(new RegExp(`^([\\d.]+)\\s+(${TOKEN_SYMBOL_ALTERNATION})$`));
  if (literal) return { amount: literal[1], amountUnit: literal[2] as RoutingToken };
  const percent = text.match(/^trigger\.value\s*\*\s*([\d.]+)%$/);
  if (percent) return { amount: percent[1], amountUnit: "percent" };
  return null;
}

/**
 * Parses a Routing rule from its normal text, under the reader contract of
 * the module doc; {@link buildRoutingDsl} must reproduce every byte.
 *
 * Returns `null` when the document has no complete Routing form
 * representation. The returned form can differ from the source form: both
 * `anyTx` and `atTime` use `native` as the token placeholder, and on-chain
 * recipients precede bank recipients.
 *
 * `native` is the executing chain's native token, which depends on the token
 * and the network: ETH on Anvil and the Ethereum networks, OKB on X Layer.
 */
export function parseRoutingDsl(yaml: string, native: RoutingToken): RoutingForm | null {
  const feesMethod = readFeesMethod(yaml);
  const document = splitDocument(yaml);
  if (document === null || document.rules.length !== 1) return null;
  const lines = singleRuleDocument(document.rules[0]).split("\n");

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
  // Remove the email notify first. Parse the remaining send and off_ramp actions below.
  const { lines: actionLines, notifyByEmail } = actionLinesWithoutNotify(lines.slice(split + 1));

  const find = (where: string[], re: RegExp): RegExpMatchArray | null => {
    for (const line of where) {
      const m = line.match(re);
      if (m) return m;
    }
    return null;
  };

  if (!find(triggerLines, /^\s*type:\s*incoming_tx\s*$/) && !find(triggerLines, /^\s*type:\s*at_fixed_time\s*$/))
    return null;

  const recipients = parsePayeeActions(actionLines);
  if (!recipients) return null;

  const trigger = parseRoutingTrigger(triggerLines, native);
  if (trigger === null) return null;

  const form: RoutingForm = { ruleName, token: trigger.token, condition: trigger.condition, recipients, notifyByEmail };

  // Everything above finds the lines it is looking for and ignores every other
  // one, which is not enough on its own: the DSL admits fields this form has no
  // control for on exactly the elements it does read — `from:` on the trigger
  // (the DSL build's `incoming_tx` arm accepts `type`/`account`/`from`/`value`)
  // and `enabled:`/`expiry:` on the rule (the DSL build's rule fields) — so a document
  // carrying one of them matched every pattern above and read back as though
  // the field were absent. That reading is worse than no reading: the caller
  // seeds its form from it, sees no difference against the chain, and reports
  // the rule as live over controls that say something else entirely — after
  // which one "commit" silently drops the sender filter, or re-enables a rule
  // committed as `enabled: false`.
  //
  // Accept the document only when the rebuilt form reproduces every byte.
  //
  // The standing cost of that strictness: the regexes above follow the normal
  // layout, so a change to that layout (`normalLayout.ts`) must change them
  // with it. A committed rule in any other layout still reads back, because
  // the split normalizes it first.
  return buildRoutingDsl(form, feesMethod ?? undefined) === yaml ? form : null;
}

/**
 * Returns the asset that the first rule's `incoming_tx` trigger watches.
 *
 * Returns `null` if the first rule has no readable watched asset. This result
 * includes no `actions:` line, no `incoming_tx` trigger before it, multiple
 * `value:` lines, or an unsupported range. Another trigger type also returns
 * `null`.
 *
 * Returns {@link ANY_WATCHED_TOKEN} for an `incoming_tx` trigger with no
 * range. This sentinel means that the trigger watches every token the chain
 * carries, as {@link WatchedAsset} states.
 */
export function watchedTokenOf(yaml: string, native: RoutingToken): WatchedAsset | null {
  const lines = yaml.split("\n");
  const split = lines.findIndex((l) => /^\s*actions:\s*$/.test(l));
  if (split === -1) return null;
  const triggerLines = lines.slice(0, split);
  if (!triggerLines.some((l) => /^\s*type:\s*incoming_tx\s*$/.test(l))) return null;
  const trigger = parseRoutingTrigger(triggerLines, native);
  if (!trigger) return null;
  return trigger.condition.kind === "anyTx" ? ANY_WATCHED_TOKEN : trigger.token;
}

/** One item of a rule's `actions:` list, as normal text prints it: the
 * item's `type` and its lines, the `- type:` line first. */
export interface DslActionItem {
  type: string;
  lines: string[];
}

/**
 * Splits the lines under `actions:` into items, one at each `- type:` line.
 * Each later line belongs to the item above it, so one action's `value:`
 * cannot pose as another's. Returns `null` when a non-blank line comes before
 * the first item.
 */
export function splitActionItems(actionLines: readonly string[]): DslActionItem[] | null {
  const items: DslActionItem[] = [];
  for (const line of actionLines) {
    const head = line.match(/^\s*-\s*type:\s*(\w+)\s*$/);
    if (head) items.push({ type: head[1], lines: [line] });
    else if (items.length > 0) items[items.length - 1].lines.push(line);
    else if (line.trim() !== "") return null;
  }
  return items;
}

/**
 * The payees of one item that {@link payeeActions} emits: a `send_one`, a
 * `send_batch` or an `off_ramp`. Returns `null` for another type and for an
 * item that this form cannot read.
 */
export function parsePayeeActionItem(item: DslActionItem): RoutingRecipient[] | null {
  if (item.type === "off_ramp") return parseOffRamp(item.lines);
  if (item.type === "send_one") return parseSendOne(item.lines);
  if (item.type === "send_batch") return parseSendBatch(item.lines);
  return null;
}

/**
 * The payees of a rule's actions: at most one send (`send_one`/`send_batch`),
 * first, then any number of `off_ramp`s — the order {@link payeeActions}
 * emits them in — and at least one payee overall. Returns `null` for any
 * other list.
 */
export function parsePayeeActions(actionLines: string[]): RoutingForm["recipients"] | null {
  const items = splitActionItems(actionLines);
  if (items === null) return null;
  const recipients: RoutingForm["recipients"] = [];
  for (const [i, item] of items.entries()) {
    if (i > 0 && item.type !== "off_ramp") return null;
    const read = parsePayeeActionItem(item);
    if (!read) return null;
    recipients.push(...read);
  }
  return recipients.length === 0 ? null : recipients;
}

/** One `off_ramp` action — see {@link offRampAction} — as its bank payee.
 * Its value must be EURe or a share; the payee's `destination` is blank,
 * since an off-ramp names no address. A field reads quoted or plain, since
 * normal text quotes only what needs it; the caller's re-emission check is
 * what holds the document to the exact spelling. */
function parseOffRamp(lines: string[]): RoutingForm["recipients"] | null {
  const pick = (key: string): string | null => {
    const re = new RegExp(`^\\s*(?:-\\s+)?${key}:\\s*(?:"([^"]*)"|([^"\\s][^"]*?))\\s*$`);
    const m = lines.map((l) => l.match(re)).find((found) => found);
    return m ? (m[1] ?? m[2]) : null;
  };
  if (pick("provider") !== OFF_RAMP_PROVIDER) return null;
  const valueText = pick("value");
  const iban = pick("iban");
  const country = pick("country");
  const firstName = pick("first_name");
  const lastName = pick("last_name");
  const companyName = pick("company_name");
  const person = firstName !== null && lastName !== null;
  if (valueText === null || iban === null || country === null || person === (companyName !== null)) return null;
  const value = parseTokenAmountOrShareText(valueText);
  if (!value || (value.amountUnit !== OFF_RAMP_TOKEN && value.amountUnit !== "percent")) return null;
  const holder: BankHolder = person
    ? { kind: "person", firstName, lastName }
    : { kind: "company", companyName: companyName as string };
  const memo = pick("memo") ?? "";
  return [{ destination: "" as Hex, ...value, bank: { iban, holder, country, memo } }];
}

function parseSendOne(actionLines: string[]): RoutingForm["recipients"] | null {
  const to = actionLines.map((l) => l.match(/^\s*to:\s*"(0x[0-9a-fA-F]{40})"\s*$/)).find((m) => m);
  const valueText = actionLines.map((l) => l.match(/^\s*value:\s*"([^"]*)"\s*$/)).find((m) => m);
  if (!to || !valueText) return null;
  const value = parseTokenAmountOrShareText(valueText[1]);
  if (!value) return null;
  return [{ destination: to[1] as Hex, ...value }];
}

/** `send_batch`'s rows, each a `- to: "0x…"` line and then its
 * `value: "<value>"` line — the block layout normal text gives them. There
 * must be at least two — a one-row batch is a document this form would render
 * as a `send_one` and therefore could not round-trip. */
function parseSendBatch(actionLines: string[]): RoutingForm["recipients"] | null {
  if (!actionLines.some((l) => /^\s*-\s*type:\s*send_batch\s*$/.test(l))) return null;
  // Selected as "a row" first and required to parse second, rather than
  // filtering on the full pattern: a row this form cannot read must condemn the
  // whole document, not quietly vanish from a batch that then reads as a
  // smaller — and differently-paying — rule than the one on chain.
  const rows = actionLines.flatMap((line, index) => {
    if (!/^\s*-\s/.test(line) || /^\s*-\s*type:/.test(line)) return [];
    const to = line.match(/^\s*-\s+to:\s*"(0x[0-9a-fA-F]{40})"\s*$/);
    const value = actionLines[index + 1]?.match(/^\s*value:\s*"([^"]*)"\s*$/);
    return [to && value ? { destination: to[1] as Hex, valueText: value[1] } : null];
  });
  if (rows.length < 2) return null;
  const recipients: RoutingForm["recipients"] = [];
  // Rows may mix units freely: the engine resolves each payee's value on its
  // own, so a batch can pay one address a literal amount and the next a share
  // of what arrived.
  for (const row of rows) {
    if (row === null) return null;
    const value = parseTokenAmountOrShareText(row.valueText);
    if (!value) return null;
    recipients.push({ destination: row.destination, ...value });
  }
  return recipients;
}

/**
 * Parses the trigger condition and the token that its `value` range names.
 *
 * Value-less `anyTx` and `atTime` triggers return `native` as a form
 * placeholder. Neither trigger names a token.
 */
export function parseRoutingTrigger(
  triggerLines: string[],
  native: RoutingToken,
): { condition: RoutingForm["condition"]; token: RoutingToken } | null {
  if (triggerLines.some((l) => /^\s*type:\s*at_fixed_time\s*$/.test(l))) {
    // Exactly the one-element list the builder emits, the same strictness
    // `parseSwapTrigger` applies: a multi-instant rule is real DSL, but not one
    // this form can show as a single "at" input. The token falls back to the
    // chain's native symbol for the reason `anyTx` does — the trigger names
    // none, and the field is still carried so switching back restores it.
    const ts = triggerLines.map((l) => l.match(/^\s*timestamps:\s*\["([^"]*)"\]\s*$/)).find((m) => m);
    return ts ? { condition: { kind: "atTime", timestamp: ts[1] }, token: native } : null;
  }
  const ranges = triggerLines
    .map((l) => l.match(/^\s*value:\s*"([^"]*)"\s*$/))
    .filter((m): m is RegExpMatchArray => m !== null);
  if (ranges.length === 0) return { condition: { kind: "anyTx" }, token: native };
  if (ranges.length !== 1) return null;
  return parseValueRangeText(ranges[0][1]);
}

/**
 * Reads the watched account of an `incoming_tx` or an `outgoing_tx` trigger:
 * the 0x address of its `account: "0x…"` line, with its letter case kept.
 * Returns `null` when no such line exists. A reader that rebuilds the text
 * refuses an `account` this function cannot read, such as a `$variable`,
 * because the rebuilt text lacks it.
 */
export function parseTransferTriggerAccount(triggerLines: readonly string[]): string | null {
  const account = triggerLines.map((l) => l.match(/^\s*account:\s*"(0x[0-9a-fA-F]{40})"\s*$/)).find((m) => m);
  return account ? account[1] : null;
}

/**
 * Parses one `value` range into the condition and token that produced it.
 * Returns `null` for a range outside this form vocabulary, such as an exact
 * value, a `$variable`, or a token outside {@link RoutingToken}.
 */
export function parseValueRangeText(text: string): { condition: RoutingCondition; token: RoutingToken } | null {
  const named = text.match(new RegExp(`^(.*) (${TOKEN_SYMBOL_ALTERNATION})$`));
  if (!named) return null;
  const [, bounds, token] = named;

  // Only the literal `0..` is `any`. Another spelling of a zero minimum is not
  // `above` either, which needs a positive minimum.
  if (bounds === "0..") return { condition: { kind: "any" }, token: token as RoutingToken };
  const above = bounds.match(/^([\d.]+)\.\.$/);
  if (above)
    return Number(above[1]) === 0
      ? null
      : { condition: { kind: "above", min: above[1] }, token: token as RoutingToken };
  const below = bounds.match(/^\.\.([\d.]+)$/);
  if (below) return { condition: { kind: "below", max: below[1] }, token: token as RoutingToken };
  const between = bounds.match(/^([\d.]+)\.\.([\d.]+)$/);
  if (between)
    return { condition: { kind: "between", min: between[1], max: between[2] }, token: token as RoutingToken };
  return null;
}

/** Formats the value range and token for a condition that names a token. */
export function valueRangeText(c: RoutingCondition, token: RoutingToken): string {
  if (c.kind === "any") return `0.. ${token}`;
  if (c.kind === "above") return `${c.min}.. ${token}`;
  if (c.kind === "below") return `..${c.max} ${token}`;
  if (c.kind === "between") return `${c.min}..${c.max} ${token}`;
  // `anyTx` emits no range at all; callers must not reach here.
  throw new Error(`valueRangeText called for the value-less condition "${c.kind}"`);
}

const BYTES_32_HEX = /^0x[0-9a-fA-F]{64}$/;

/**
 * Refuses a `value` that is not a string of exactly `0x` and 64 hex
 * characters, such as an array whose text is a valid hash.
 *
 * The check reads the raw string before any decode: viem's `hexToBytes`
 * left-pads an odd-length hex string with a zero nibble, so a check of the
 * decoded length misses a 63-nibble value.
 */
export function assertBytes32Hex(value: unknown, label: string): asserts value is Hex {
  if (typeof value !== "string") {
    throw new Error(`${label} must be 32 bytes (0x + 64 hex characters), got a value of type ${typeof value}`);
  }
  if (!BYTES_32_HEX.test(value)) {
    throw new Error(`${label} must be 32 bytes (0x + 64 hex characters), got "${value}"`);
  }
}

/** `assertBytes32Hex` specialised to `salt`'s error message. */
function assertSalt32Bytes(salt: Hex): void {
  assertBytes32Hex(salt, "salt");
}

/**
 * Builds the sealed upload preimage from the 32-byte salt and the UTF-8 YAML.
 *
 * This function supports browsers without Node's `Buffer`.
 */
export function dslUploadPayload(salt: Hex, yaml: string): Uint8Array {
  assertSalt32Bytes(salt);
  const saltBytes = hexToBytes(salt);
  return new Uint8Array([...saltBytes, ...new TextEncoder().encode(yaml)]);
}

/** The bare lane's tag for a frame that names the parent it was built on. */
const DSL_STAGE_LANE_BARE_WITH_PARENT = 0x02;

/** Byte length of the parent section: `parent_version` (u64 big-endian) then `parent_hash`. */
const DSL_STAGE_PARENT_LENGTH = 8 + 32;

/**
 * The sealed bare staged-push preimage:
 * `0x02 || adapter[20] || parent_version[u64 be] || parent_hash[32] || salt[32] || yaml_utf8`.
 *
 * The adapter binds the staged attestation to the delegation leg that will
 * carry the matching commit. `parent` is the registry identity the document was
 * built on, and the engine refuses to attest unless the chain still holds it;
 * `null` (a wallet's first document) is written as version 0 and the zero hash.
 * Both are framing only: {@link dslCommitment} remains `keccak256(salt || yaml)`.
 */
export function dslStagePayload(adapter: Hex, salt: Hex, yaml: string, parent: OnChainDsl | null): Uint8Array {
  if (!isAddress(adapter, { strict: false })) {
    throw new Error(`adapter must be a 20-byte address, got "${adapter}"`);
  }
  if (parent !== null) {
    if (!Number.isSafeInteger(parent.version) || parent.version < 0)
      throw new Error(`parent version must be a non-negative integer, got ${parent.version}`);
    assertBytes32Hex(parent.hash, "parent hash");
  }
  const document = dslUploadPayload(salt, yaml);
  const adapterBytes = hexToBytes(adapter);
  const frame = new Uint8Array(1 + adapterBytes.length + DSL_STAGE_PARENT_LENGTH + document.length);
  frame[0] = DSL_STAGE_LANE_BARE_WITH_PARENT;
  frame.set(adapterBytes, 1);
  const parentOffset = 1 + adapterBytes.length;
  if (parent !== null) {
    new DataView(frame.buffer).setBigUint64(parentOffset, BigInt(parent.version));
    frame.set(hexToBytes(parent.hash), parentOffset + 8);
  }
  frame.set(document, parentOffset + DSL_STAGE_PARENT_LENGTH);
  return frame;
}

/**
 * The engine refused to attest a staged document because the registry no
 * longer holds the parent the document was built on: another commit landed
 * since. `current` is the identity the chain holds now, `null` for a wallet
 * that has never committed. Redo the document on `current`; it cannot land as is.
 */
export class DslStaleParentError extends Error {
  readonly current: OnChainDsl | null;

  constructor(engineMessage: string, current: OnChainDsl | null) {
    super(`the engine refused the document: ${engineMessage}`);
    this.name = "DslStaleParentError";
    this.current = current;
  }
}

/** The on-chain commitment: `keccak256(salt ‖ yaml)`. */
export function dslCommitment(salt: Hex, yaml: string): Hex {
  assertSalt32Bytes(salt);
  return keccak256(concat([salt, toHex(new TextEncoder().encode(yaml))]));
}
