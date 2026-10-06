import { concat, hexToBytes, isAddress, keccak256, toHex } from "viem";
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
 * The alternation a token symbol is recognised by, derived from
 * {@link ROUTING_TOKENS} rather than spelled out at each reader below.
 *
 * Spelled out, adding a token to {@link RoutingToken} compiles cleanly and then
 * makes every rule naming it read back as "not a document this form can
 * represent" — a silent narrowing rather than a build error. Derived, the
 * readers follow the type. Each symbol is regex-escaped, because one carries
 * punctuation: `USDC.e`'s dot would otherwise match any character.
 */
const TOKEN_SYMBOL_ALTERNATION = ROUTING_TOKENS.map((symbol) => symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");

/**
 * The message each form's rule emails when it fires — the `message` of the
 * `notify` its builder emits under `notifyByEmail`. One fixed text per form:
 * the reader accepts the notify back only with its form's own text, and the
 * engine sends it verbatim under a subject that names the rule by its
 * internal name alone, so the text is what names the kind of automation.
 */
export const FORM_NOTIFY_MESSAGES = {
  routing: "Your Routing automation fired.",
  swap: "Your Swap automation fired.",
  dca: "Your DCA automation fired.",
} as const;

/**
 * The `notify` a form's rule ends its actions with when it emails each fire:
 * the email channel and `message`. It names no inbox; the engine mails the
 * document's `global.notification_email`.
 */
export function emailNotifyAction(message: string): DslMap {
  return { type: "notify", channel: "email", message };
}

/** How many characters of leading whitespace `line` has. */
function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/**
 * A rule's action lines with its first `notify` item taken out — that item's
 * `- type: notify` line and every line indented under it — and whether there
 * was one. Each form reader parses its own action from what is left, then its
 * re-emission check settles whether the notify was the form's own (the email
 * channel, the form's message, after the action): any other rebuilds to
 * different bytes and the reader answers `null`.
 */
export function actionLinesWithoutNotify(actionLines: readonly string[]): { lines: string[]; notifyByEmail: boolean } {
  const at = actionLines.findIndex((line) => /^\s*-\s*type:\s*notify\s*$/.test(line));
  if (at === -1) return { lines: [...actionLines], notifyByEmail: false };
  const itemIndent = indentOf(actionLines[at]);
  let end = at + 1;
  while (end < actionLines.length && actionLines[end].trim() !== "" && indentOf(actionLines[end]) > itemIndent) end += 1;
  return { lines: [...actionLines.slice(0, at), ...actionLines.slice(end)], notifyByEmail: true };
}

/**
 * The Routing rule as DSL YAML.
 *
 * Deliberately the narrow shape the engine can actually redeem: an
 * `incoming_tx` trigger and a `send_one`/`send_batch` whose every payee names
 * either a literal `<N> <TOKEN>` amount or a `trigger.value * <N>%` share of
 * the transfer that fired the rule. Both are genuinely resolved —
 * `core/engine/src/redeem/resolve.rs` evaluates every payee's value through
 * `eval_amount` against the firing's `trigger.value` — so neither is a shape
 * the engine would drop as Unsupported.
 *
 * `value` is emitted for every condition except `anyTx`, including the "any
 * amount" one, because `incoming_tx`'s `ValueRange` filter is also what names
 * the token: there is no `<range> of <TOKEN>` spelling separate from it. "Any
 * amount of `token`" is therefore the open-upper range `"0.. <TOKEN>"`
 * (minimum 0, no maximum) — `ValueRange::OpenHi` in the DSL
 * (`core/dsl/src/ast.rs`), confirmed against the parser
 * (`core/dsl/src/build.rs`'s `parse_value_range_text`, which accepts a
 * literal `0` magnitude).
 *
 * `anyTx` is the deliberate exception, and the way to express "any incoming
 * transaction": omitting `value` drops the token filter along with the amount
 * filter, so the rule watches every token the chain carries — its native coin
 * plus every token the engine has an address for
 * (`core/engine/src/triggers/incoming_tx.rs`'s `TokenWatch`), narrowed by
 * `global.token_allowlist` where a document sets one. The firing's
 * `trigger.value` carries whichever token arrived, so a `trigger.value * <N>%`
 * payee pays out in that same token.
 *
 * A payee with a bank account ({@link RoutingRecipient.bank}) is not part of
 * the send: each is an `off_ramp` action of its own, emitted after it — see
 * {@link offRampAction}. Under `notifyByEmail` the actions end with
 * {@link emailNotifyAction} and the Routing message
 * ({@link FORM_NOTIFY_MESSAGES}).
 */
export function buildRoutingDsl(form: RoutingForm): string {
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
        // (`TriggerValueWithoutIncomingTx`), and `routingIncompleteReason`
        // refuses it first with a reason the form can show — see its note.
        // `buildSwapDsl` treats a share under this trigger the same way.
        { type: "at_fixed_time", timestamps: [form.condition.timestamp] }
      : form.condition.kind === "anyTx"
        ? // No `value:` key at all — no amount filter and no token filter, so
          // the rule fires on any token the chain carries, native coin included.
          { type: "incoming_tx" }
        : { type: "incoming_tx", value: valueRangeText(form.condition, form.token) };
  const onChain = form.recipients.filter((r) => !r.bank);
  const send = onChain.length === 0 ? [] : [sendAction(onChain)];
  const offRamps = form.recipients.flatMap((r) => (r.bank ? [offRampAction(r, r.bank)] : []));
  const notify = form.notifyByEmail ? [emailNotifyAction(FORM_NOTIFY_MESSAGES.routing)] : [];
  return printRuleDocument(form.ruleName, { trigger, actions: [...send, ...offRamps, ...notify] });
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
 * One bank payee as the DSL's `off_ramp` action: Monerium burns the value in
 * EURe from the wallet and pays the same number of euros to `bank` by SEPA.
 *
 * The value keeps the send's two spellings: a literal `"<n> EURe"`, or
 * `"trigger.value * <n>%"` — which the DSL's typechecker accepts only when the
 * trigger's range names EURe, since an off-ramp's value must be an amount of
 * the token its provider redeems (`core/dsl/src/typecheck.rs`).
 *
 * One action per payee rather than one for them all: the action has a single
 * `to:`. The engine places each as its own order
 * (`core/engine/src/fold.rs`'s `enqueue_off_ramp_action`), apart from the
 * send's redemption, so a bank payee is not inside a `send_batch`'s
 * all-or-nothing guarantee.
 */
function offRampAction(recipient: RoutingRecipient, bank: BankPayee): DslMap {
  const holder: DslMap = bank.holder.kind === "person" ? { first_name: bank.holder.firstName, last_name: bank.holder.lastName } : { company_name: bank.holder.companyName };
  return {
    type: "off_ramp",
    provider: OFF_RAMP_PROVIDER,
    value: tokenAmountOrShareText(recipient.amount, recipient.amountUnit),
    to: { iban: bank.iban, ...holder, country: bank.country },
    ...(bank.memo === "" ? {} : { memo: bank.memo }),
  };
}

/**
 * An amount's text, in whichever of the two spellings its unit picks — a
 * payee's `value:` here, an exchange's `in:` in `exchangeDsl.ts`.
 *
 * A token unit is the literal `"<n> <TOKEN>"` the engine parses against that
 * token's decimals. `"percent"` is `"trigger.value * <n>%"` — the spelling
 * `core/dsl/examples/04_send_forms.yaml` uses, which
 * `core/engine/src/redeem/resolve.rs` resolves by multiplying the firing's own
 * `trigger.value` by the ratio. The percentage names no token because it
 * inherits the trigger's: the transfer that fired the rule is the thing being
 * shared out, so its asset is the only one the share could be denominated in.
 */
export function tokenAmountOrShareText(amount: string, unit: RoutingToken | "percent"): string {
  return unit === "percent" ? `trigger.value * ${amount}%` : `${amount} ${unit}`;
}

/**
 * Read one amount's text back into the amount and unit that produced it — the
 * inverse of {@link tokenAmountOrShareText}, and `null` for any other value
 * expression.
 *
 * `null` rather than a partial reading is what keeps the callers' contract
 * ({@link parseRoutingDsl}; `exchangeDsl.ts`'s readers): the DSL's value
 * grammar is a whole expression language (`min(...)`, `trigger.value * 2`, an
 * amount in a token these forms have no control for), and a document using any
 * of it is one a form must decline rather than approximate.
 */
export function parseTokenAmountOrShareText(text: string): Pick<RoutingRecipient, "amount" | "amountUnit"> | null {
  const literal = text.match(new RegExp(`^([\\d.]+)\\s+(${TOKEN_SYMBOL_ALTERNATION})$`));
  if (literal) return { amount: literal[1], amountUnit: literal[2] as RoutingToken };
  const percent = text.match(/^trigger\.value\s*\*\s*([\d.]+)%$/);
  if (percent) return { amount: percent[1], amountUnit: "percent" };
  return null;
}

/**
 * Read a Routing rule back out of its YAML — the inverse of
 * {@link buildRoutingDsl}, and the only way the form can show a user the rule
 * their wallet is actually running.
 *
 * `null` means "this document is not one this form can represent", which is a
 * real and expected answer rather than a failure: the chain accepts any DSL,
 * and a rule hand-authored in the console (multiple rules, a trigger this form
 * has no control for, an action other than one send, its `off_ramp`s and the
 * form's own email notify, a token outside {@link RoutingToken}) is a document
 * the form would have to lie about. A
 * caller must render the plaintext read-only in that case rather than seed a
 * form from a partial parse — seeding from a partial parse would let a user
 * "edit" a rule into something quietly different from what they were shown, and
 * commit it in one signature.
 *
 * A line reader over normal text (`normalLayout.ts`): that layout is what
 * `buildRoutingDsl` emits and what `splitDocument` hands every rule slice in,
 * so recognising exactly that shape is both the whole requirement and the
 * check that the shape is the one expected. A caller holding text in another
 * layout normalizes it first (`normalizeDocument`); this reader answers `null`
 * for it.
 *
 * Round-tripping is the contract in **both** directions:
 * `parseRoutingDsl(buildRoutingDsl(f), native)` equals `f` for every form the
 * UI can produce (given `f.token` is `native` wherever the form's condition is
 * the value-less `anyTx`), and a document is only read at all if
 * `buildRoutingDsl` reproduces it exactly — see the re-emission check at the
 * end of this function for why matching the recognised lines is not on its own
 * enough.
 *
 * `native` is the executing chain's own coin, and under the value-less `anyTx`
 * it is what {@link parseTrigger} reports as the *form placeholder* token — not
 * a claim about what such a rule watches, which is every token the chain
 * carries ({@link watchedTokenOf} is what answers that). A parameter rather
 * than a package constant because nativeness is a *(token, network)* fact (see
 * {@link RoutingToken}): ETH on Anvil and the Ethereum networks, OKB on X
 * Layer. This package never knows which chain the document will run on; the
 * caller does.
 */
export function parseRoutingDsl(yaml: string, native: RoutingToken): RoutingForm | null {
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
  // The form's email notify, when there is one, is read off first; the send
  // is then the one action left.
  const { lines: actionLines, notifyByEmail } = actionLinesWithoutNotify(lines.slice(split + 1));

  const find = (where: string[], re: RegExp): RegExpMatchArray | null => {
    for (const line of where) {
      const m = line.match(re);
      if (m) return m;
    }
    return null;
  };

  if (!find(triggerLines, /^\s*type:\s*incoming_tx\s*$/) && !find(triggerLines, /^\s*type:\s*at_fixed_time\s*$/)) return null;

  const recipients = parseActions(actionLines);
  if (!recipients) return null;

  const trigger = parseTrigger(triggerLines, native);
  if (trigger === null) return null;

  const form: RoutingForm = { ruleName, token: trigger.token, condition: trigger.condition, recipients, notifyByEmail };

  // Everything above finds the lines it is looking for and ignores every other
  // one, which is not enough on its own: the DSL admits fields this form has no
  // control for on exactly the elements it does read — `from:` on the trigger
  // (`core/dsl/src/build.rs`'s `incoming_tx` arm accepts `type`/`from`/`value`)
  // and `enabled:`/`expiry:` on the rule (its `build_rule`) — so a document
  // carrying one of them matched every pattern above and read back as though
  // the field were absent. That reading is worse than no reading: the caller
  // seeds its form from it, sees no difference against the chain, and reports
  // the rule as live over controls that say something else entirely — after
  // which one "commit" silently drops the sender filter, or re-enables a rule
  // committed as `enabled: false`.
  //
  // Re-emitting the form is the check, rather than tracking which lines were
  // consumed: this reader's whole contract is to accept what `buildRoutingDsl`
  // emits, and a document that regenerates itself byte for byte *is* such a
  // document — nothing can hide in a line the reader never thought to look at,
  // whatever field the DSL grows next.
  //
  // The standing cost of that strictness: the regexes above follow the normal
  // layout, so a change to that layout (`normalLayout.ts`) must change them
  // with it. A committed rule in any other layout still reads back, because
  // the split normalizes it first.
  return buildRoutingDsl(form) === yaml ? form : null;
}

/**
 * The asset the first rule's `incoming_tx` trigger watches, for a document
 * {@link parseRoutingDsl} may well refuse.
 *
 * This is the one fact a surface that lets a user *write* the document still
 * has to know about it: the balance it shows beside the editor answers for one
 * token, and reading the wrong one is not a cosmetic error — USDC and ETH are
 * twelve orders of magnitude apart. {@link parseRoutingDsl} cannot answer it,
 * by design: it declines the whole document the moment any part of it is
 * outside the form's vocabulary, including parts that have nothing to do with
 * the trigger.
 *
 * `null` when the document names no readable watched asset at all — no
 * `actions:` line to split at, no `incoming_tx` trigger before it, several
 * `value:` lines, or a range this reader does not recognise (a `$variable`, a
 * token outside {@link RoutingToken}). A trigger of any other type watches no
 * incoming transfer at all, which is `null` too.
 *
 * {@link ANY_WATCHED_TOKEN} for an `incoming_tx` with no range: it names no
 * token and so watches every one the chain carries (see
 * {@link buildRoutingDsl}). That is a real answer, not a missing one — hence
 * the sentinel rather than `null`, which callers read as "this document does
 * not say".
 *
 * Deliberately answers for the **first** rule only. A multi-rule document
 * watches several assets and has no single answer; the caller's balance line
 * shows one figure and names the token it belongs to, which is honest for the
 * first rule and no worse than silence for the rest.
 */
export function watchedTokenOf(yaml: string, native: RoutingToken): WatchedAsset | null {
  const lines = yaml.split("\n");
  const split = lines.findIndex((l) => /^\s*actions:\s*$/.test(l));
  if (split === -1) return null;
  const triggerLines = lines.slice(0, split);
  if (!triggerLines.some((l) => /^\s*type:\s*incoming_tx\s*$/.test(l))) return null;
  const trigger = parseTrigger(triggerLines, native);
  if (!trigger) return null;
  return trigger.condition.kind === "anyTx" ? ANY_WATCHED_TOKEN : trigger.token;
}

/**
 * The payees of a rule's actions: at most one send (`send_one`/`send_batch`),
 * first, then any number of `off_ramp`s — the order {@link buildRoutingDsl}
 * emits them in — and at least one payee overall. Each action is read against
 * its own lines only, so one action's `value:` cannot pose as another's.
 */
function parseActions(actionLines: string[]): RoutingForm["recipients"] | null {
  const blocks: { type: string; lines: string[] }[] = [];
  for (const line of actionLines) {
    const head = line.match(/^\s*-\s*type:\s*(\w+)\s*$/);
    if (head) blocks.push({ type: head[1], lines: [line] });
    else if (blocks.length > 0) blocks[blocks.length - 1].lines.push(line);
    else if (line.trim() !== "") return null;
  }
  const recipients: RoutingForm["recipients"] = [];
  for (const [i, block] of blocks.entries()) {
    let read: RoutingForm["recipients"] | null;
    if (block.type === "off_ramp") read = parseOffRamp(block.lines);
    else if (i > 0) return null;
    else if (block.type === "send_one") read = parseSendOne(block.lines);
    else if (block.type === "send_batch") read = parseSendBatch(block.lines);
    else return null;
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
  const holder: BankHolder = person ? { kind: "person", firstName, lastName } : { kind: "company", companyName: companyName as string };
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
 * The trigger's condition and the token its `value:` range names.
 *
 * A trigger with no range at all is `anyTx`, which names no token and watches
 * every one the chain carries. The `token` reported there is the caller's
 * `native`, and it is a *form placeholder*, not a claim about what the rule
 * watches: the form has to hold some token so that switching the condition
 * chip off `anyTx` produces a rule, and `anyTx` emits no `value:` line for it
 * to disagree with. {@link watchedTokenOf} is what answers "which asset does
 * this watch", and it reports the breadth instead.
 */
function parseTrigger(triggerLines: string[], native: RoutingToken): { condition: RoutingForm["condition"]; token: RoutingToken } | null {
  if (triggerLines.some((l) => /^\s*type:\s*at_fixed_time\s*$/.test(l))) {
    // Exactly the one-element list the builder emits, the same strictness
    // `parseSwapTrigger` applies: a multi-instant rule is real DSL, but not one
    // this form can show as a single "at" input. The token falls back to the
    // chain's native symbol for the reason `anyTx` does — the trigger names
    // none, and the field is still carried so switching back restores it.
    const ts = triggerLines.map((l) => l.match(/^\s*timestamps:\s*\["([^"]*)"\]\s*$/)).find((m) => m);
    return ts ? { condition: { kind: "atTime", timestamp: ts[1] }, token: native } : null;
  }
  const ranges = triggerLines.map((l) => l.match(/^\s*value:\s*"([^"]*)"\s*$/)).filter((m): m is RegExpMatchArray => m !== null);
  if (ranges.length === 0) return { condition: { kind: "anyTx" }, token: native };
  if (ranges.length !== 1) return null;
  return parseValueRangeText(ranges[0][1]);
}

/**
 * One `value:` range's text read back into the condition and token that
 * produced it — the inverse of {@link valueRangeText}, and `null` for any
 * range outside this form vocabulary (an exact value, a `$variable`, a token
 * outside {@link RoutingToken}). Shared with `exchangeDsl.ts`'s Swap reader,
 * which recognises the same three spellings on its own trigger.
 */
export function parseValueRangeText(text: string): { condition: RoutingCondition; token: RoutingToken } | null {
  const named = text.match(new RegExp(`^(.*) (${TOKEN_SYMBOL_ALTERNATION})$`));
  if (!named) return null;
  const [, bounds, token] = named;

  if (bounds === "0..") return { condition: { kind: "any" }, token: token as RoutingToken };
  const below = bounds.match(/^\.\.([\d.]+)$/);
  if (below) return { condition: { kind: "below", max: below[1] }, token: token as RoutingToken };
  const between = bounds.match(/^([\d.]+)\.\.([\d.]+)$/);
  if (between) return { condition: { kind: "between", min: between[1], max: between[2] }, token: token as RoutingToken };
  return null;
}

/**
 * The `<range> <TOKEN>` text for every condition that names one — the one
 * spelling of each range both builders emit (`buildRoutingDsl` here, the Swap
 * builder in `exchangeDsl.ts`), kept single so the two documents cannot
 * drift into two dialects of the same filter.
 */
export function valueRangeText(c: RoutingCondition, token: RoutingToken): string {
  if (c.kind === "any") return `0.. ${token}`;
  if (c.kind === "below") return `..${c.max} ${token}`;
  if (c.kind === "between") return `${c.min}..${c.max} ${token}`;
  // `anyTx` emits no range at all; callers must not reach here.
  throw new Error(`valueRangeText called for the value-less condition "${c.kind}"`);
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
    if (!Number.isSafeInteger(parent.version) || parent.version < 0) throw new Error(`parent version must be a non-negative integer, got ${parent.version}`);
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
