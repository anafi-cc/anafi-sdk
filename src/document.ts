/**
 * Split a multi-rule DSL document into its per-rule slices, and put it back
 * together — the seam that lets each tab of the Anafi dapp own ONE rule while the wallet
 * commits ONE document.
 *
 * Both halves use the normal layout in `normalLayout.ts`. A document accepted
 * by `normalizeDocument` splits, and every slice, preamble, and trailer is
 * normal text. For a rule produced by a builder, the rule's slice re-wrapped
 * as `rules:\n<body>` is exactly what that rule's builder emits. The per-rule
 * readers `parseRoutingDsl`, `parseSwapDsl`, and `parseDcaDsl` accept normal
 * text and can read it unchanged.
 *
 * The non-rule parts of a document must survive a form save, or the
 * save silently deletes what a hand author wrote: the **preamble** (the
 * top-level keys above `rules` — `variables:`, `global:`) and
 * the **trailer** (the top-level keys after it, e.g. `agent_envelope:`). Both
 * are carried as normal text. Comments do not survive: the normal layout has
 * none, and the Anafi dapp never writes one.
 *
 * Whether a document has any rules is {@link documentHasNoRules}'s question,
 * never a split's.
 */

import { isMap, parse, parseDocument } from "yaml";
import { canonicalNotificationEmail } from "./notificationEmail";
import {
  isNormalLayoutRefusal,
  normalizeDocument,
  normalTextWithGlobalMap,
  normalTextWithGlobalString,
  printTopLevel,
  readNormalTree,
  rulesKeyPair,
  type NormalTree,
} from "./normalLayout";
import { ROUTING_TOKENS, type RoutingToken } from "./types";

/** Selects one fixed token for all fees in a document. */
export interface FeesMethod {
  type: "fixed_token";
  token: RoutingToken;
}

/** One rule's slice: its name as the DSL reads it, and its lines — the
 * `  <name>:` line included — as `\n`-terminated normal text. */
export interface DocumentRule {
  name: string;
  body: string;
}

/** A document taken apart: `assembleDocument` gives back its normal text. */
export interface SplitDocument {
  /** The top-level keys above `rules`, as normal text (empty or `\n`-terminated). */
  preamble: string;
  rules: DocumentRule[];
  /** The top-level keys after `rules`, as normal text. */
  trailer: string;
  /** Whether the document has a `rules` key. One with none — an
   * `agent_envelope` document — keeps none until a form adds a rule; its
   * top-level keys are then the preamble, which is empty for the empty
   * mapping `{}`. */
  hasRulesKey: boolean;
}

/** The line that opens a document's rules block; a single-rule document is
 * this line and then that rule's slice. */
const RULES_HEADER = "rules:\n";

/**
 * Take a document apart into preamble, per-rule slices, and trailer — or
 * `null` for a text `normalizeDocument` refuses.
 */
export function splitDocument(yaml: string): SplitDocument | null {
  let tree: NormalTree;
  try {
    tree = readNormalTree(yaml);
  } catch (err) {
    if (isNormalLayoutRefusal(err)) return null;
    throw err;
  }
  if (tree.rules === null) return { preamble: printTopLevel(tree.before), rules: [], trailer: "", hasRulesKey: false };
  const rules = tree.rules.map((rule) => ({
    name: rule.name,
    body: printTopLevel([rulesKeyPair([rule])]).slice(RULES_HEADER.length),
  }));
  return { preamble: printTopLevel(tree.before), rules, trailer: printTopLevel(tree.after), hasRulesKey: true };
}

/**
 * The inverse of {@link splitDocument}: preamble, then the rules block, then
 * the trailer. Bodies are already `\n`-terminated, so they join with NO
 * separator. Zero rules emit `rules: {}` — a valid document with nothing to
 * run, never a bare `rules:`, which is a YAML null the DSL refuses — unless
 * the document never had a `rules` key. A split with nothing to assemble, the
 * empty mapping's, gives `{}\n`, that mapping's normal text.
 */
export function assembleDocument(doc: SplitDocument): string {
  const rulesBlock =
    doc.rules.length > 0
      ? `${RULES_HEADER}${doc.rules.map((r) => r.body).join("")}`
      : doc.hasRulesKey
        ? "rules: {}\n"
        : "";
  const text = `${doc.preamble}${rulesBlock}${doc.trailer}`;
  return text === "" ? "{}\n" : text;
}

/**
 * Whether a document defines zero rules, read off its parsed YAML structure
 * rather than its bytes — so every spelling the DSL accepts counts (`rules: {}`
 * with or without a final newline, with a trailing comment, followed by blank
 * lines).
 *
 * It follows the DSL's Rust build: the top level must be a mapping; a
 * `rules` key must hold a mapping, and an empty one means zero rules; a missing
 * `rules` means zero rules only beside an `agent_envelope`, the one other key
 * that makes a document valid. Anything else — text that does not parse, a
 * bare `rules:` (a YAML null the DSL refuses), a document with neither key —
 * answers `false`. It is not a validator: the other top-level keys are not
 * checked, and they cannot add a rule.
 */
export function documentHasNoRules(yaml: string): boolean {
  const doc = parseDocument(yaml);
  if (doc.errors.length > 0 || !isMap(doc.contents)) return false;
  const top = doc.contents;
  if (!top.has("rules")) return top.has("agent_envelope");
  const rules = top.get("rules", true);
  return isMap(rules) && rules.items.length === 0;
}

/**
 * One rule's slice as the single-rule document the per-rule readers accept —
 * byte-identical to what that rule's builder emits, when a builder built it.
 */
export function singleRuleDocument(rule: DocumentRule): string {
  return `${RULES_HEADER}${rule.body}`;
}

/**
 * Returns the body slice of a builder's single-rule output. The split keeps
 * an optional global map outside the body. Throws unless the normal document
 * has exactly 1 rule.
 */
export function ruleBodyOfBuilt(yaml: string): string {
  const document = splitDocument(yaml);
  if (document === null || document.rules.length !== 1) throw new Error("not a built single-rule document");
  return document.rules[0].body;
}

/** Returns the rule-only document from a builder's single-rule output. */
export function singleRuleDocumentOfBuilt(yaml: string): string {
  return `${RULES_HEADER}${ruleBodyOfBuilt(yaml)}`;
}

/** Parses a value from normal text. Normal text quotes every string the engine
 * reads as a string, so the `yaml` library reads the same strings back. */
function parseNormalTextValue(normalText: string): unknown {
  return parse(normalText, { intAsBigInt: true, stringKeys: true });
}

/** Reads the document-wide fixed fee token from valid normal text. */
export function readFeesMethod(yaml: string): FeesMethod | null {
  const normal = normalizeDocument(yaml);
  if (!normal.ok) return null;
  const value = (parseNormalTextValue(normal.text) as { global?: { fees_method?: unknown } } | null)?.global
    ?.fees_method;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== 2 || row.type !== "fixed_token" || typeof row.token !== "string") return null;
  return (ROUTING_TOKENS as readonly string[]).includes(row.token)
    ? { type: "fixed_token", token: row.token as RoutingToken }
    : null;
}

/** Returns the normal document text with `method` set or removed. */
export function documentWithFeesMethod(yaml: string, method: FeesMethod | null): string {
  return normalTextWithGlobalMap(
    yaml,
    "fees_method",
    method === null ? null : { type: method.type, token: method.token },
  );
}

/**
 * Every destination the document's actions name: the value of each `to` key
 * inside a rule's `actions` — a `send_one`'s, and each `send_batch` row's —
 * or `null` for a text `normalizeDocument` refuses. The `to` filter of an
 * `outgoing_tx` trigger watches a counterparty and pays nothing, so it is not
 * listed. A `to:` inside a string, such as a `notify` message, is text, not a
 * destination, and is not listed either.
 */
export function documentDestinations(yaml: string): string[] | null {
  const normal = normalizeDocument(yaml);
  if (!normal.ok) return null;
  const found: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (value === null || typeof value !== "object") return;
    for (const [key, item] of Object.entries(value)) {
      // Normal text quotes every address, so a number here is a `to` the
      // engine reads as a number and then refuses. It is listed as its
      // decimal, so a check of each destination refuses it, not misses it.
      if (key === "to" && (typeof item === "string" || typeof item === "bigint" || typeof item === "number"))
        found.push(String(item));
      walk(item);
    }
  };
  const rules = (parseNormalTextValue(normal.text) as { rules?: unknown } | null)?.rules;
  if (rules === null || typeof rules !== "object") return found;
  for (const rule of Object.values(rules)) walk((rule as { actions?: unknown } | null)?.actions);
  return found;
}

/** The key of an address filter of a transfer trigger: the watched
 * `account` of either type, the `from` sender of an `incoming_tx`, or the
 * `to` recipient of an `outgoing_tx`. */
export type TransferFilterKey = "account" | "from" | "to";

/** One address filter of a transfer trigger, as the document spells it. */
export interface TransferFilterAddress {
  /** The filter's key in the trigger. */
  key: TransferFilterKey;
  /** The filter's value: an address or a `$name` reference, as written. */
  address: string;
}

/** The address filters that each transfer trigger type reads, by its `type`.
 * A `Map`, so a `type` that the document writes, such as `constructor`,
 * never finds a property of `Object.prototype`. */
const TRANSFER_FILTER_KEYS_BY_TRIGGER_TYPE: ReadonlyMap<string, readonly TransferFilterKey[]> = new Map([
  ["incoming_tx", ["account", "from"]],
  ["outgoing_tx", ["account", "to"]],
]);

/**
 * Every address filter of the document's transfer triggers, in the order of
 * the document's normal text, or `null` for a text `normalizeDocument`
 * refuses: the `account` and `from` of an `incoming_tx`, and the `account`
 * and `to` of an `outgoing_tx`. A key that the trigger's type does not read
 * is not listed, and a `$name` reference is listed as written, as
 * {@link documentDestinations} lists one.
 */
export function documentTransferFilterAddresses(yaml: string): TransferFilterAddress[] | null {
  const normal = normalizeDocument(yaml);
  if (!normal.ok) return null;
  const found: TransferFilterAddress[] = [];
  const parsedDocument = parseNormalTextValue(normal.text);
  if (parsedDocument === null || typeof parsedDocument !== "object" || !("rules" in parsedDocument)) return found;
  const rules = parsedDocument.rules;
  if (rules === null || typeof rules !== "object") return found;
  for (const rule of Object.values(rules)) {
    if (rule === null || typeof rule !== "object" || !("trigger" in rule)) continue;
    const trigger = rule.trigger;
    if (trigger === null || typeof trigger !== "object" || !("type" in trigger)) continue;
    const filterKeys =
      typeof trigger.type === "string" ? TRANSFER_FILTER_KEYS_BY_TRIGGER_TYPE.get(trigger.type) : undefined;
    if (filterKeys === undefined) continue;
    for (const [key, item] of Object.entries(trigger)) {
      const filterKey = filterKeys.find((candidate) => candidate === key);
      if (filterKey === undefined) continue;
      // A number is a filter the engine reads as a number and then refuses,
      // listed as its decimal for the reason {@link documentDestinations} gives.
      if (typeof item === "string" || typeof item === "bigint" || typeof item === "number")
        found.push({ key: filterKey, address: String(item) });
    }
  }
  return found;
}

/**
 * Whether any rule of the document has an action of type `actionType` — an
 * item of a rule's `actions` list whose `type` is that value. Read off the
 * parsed tree, so the word inside a string, such as a `notify` message, is
 * not an action. `false` for a text `normalizeDocument` refuses.
 */
function documentHasActionOfType(yaml: string, actionType: string): boolean {
  const normal = normalizeDocument(yaml);
  if (!normal.ok) return false;
  const rules = (parseNormalTextValue(normal.text) as { rules?: unknown } | null)?.rules;
  if (rules === null || typeof rules !== "object") return false;
  return Object.values(rules).some((rule: unknown) => {
    const actions = (rule as { actions?: unknown } | null)?.actions;
    return (
      Array.isArray(actions) &&
      actions.some((action: unknown) => (action as { type?: unknown } | null)?.type === actionType)
    );
  });
}

/**
 * Whether any rule of the document has an `off_ramp` action — an item of a
 * rule's `actions` list whose `type` is `off_ramp`. Read off the parsed tree,
 * so the word inside a string, such as a `notify` message, is not an action.
 * `false` for a text `normalizeDocument` refuses.
 */
export function documentHasOffRampAction(yaml: string): boolean {
  return documentHasActionOfType(yaml, "off_ramp");
}

/** One `exchange` action of a document: its rule and the tokens on both sides, read off the normal layout. */
export interface DocumentSwapTokens {
  /** The rule that holds the exchange. */
  rule: string;
  /** The token that the exchange spends, read from its `in` value. */
  sold: RoutingToken;
  /** The token that the exchange buys, its `out`, or `null` when `out` is not a {@link RoutingToken}. */
  bought: RoutingToken | null;
}

/** The tokens that the actions of a document name, read off its normal layout. */
export type DocumentActionTokens =
  /** Each send and each exchange input names its token. */
  | {
      kind: "named";
      /** The token of the fixed-token `global.fees_method`, or `null` when the document has none. */
      feeToken: RoutingToken | null;
      /** Each send token and each exchange input token one time, in first-seen order. */
      spentTokens: RoutingToken[];
      /** Each exchange in document order, with its rule and both sides. */
      swaps: DocumentSwapTokens[];
    }
  /** The first send or exchange input, in document order, whose value names no token, the rule that holds it, and
   * its action kind: `send` for a `send_one` or a `send_batch` row, `exchange` for an `exchange` input. */
  | { kind: "unnamed"; rule: string; actionKind: "send" | "exchange" }
  /** A text that `normalizeDocument` refuses. */
  | { kind: "unreadable" };

/** A decimal amount: digits, then an optional fraction. */
const ACTION_AMOUNT_DECIMAL = "[0-9]+(?:\\.[0-9]+)?";
/** A literal action value `"<amount> <symbol>"`; the group is the symbol. */
const LITERAL_ACTION_VALUE = new RegExp(`^${ACTION_AMOUNT_DECIMAL} (\\S+)$`);
/** The action value `"trigger.value"`, or the share `"trigger.value * <amount>%"`. */
const TRIGGER_ACTION_VALUE = new RegExp(`^trigger\\.value(?: \\* ${ACTION_AMOUNT_DECIMAL}%)?$`);

/** The last word of an `incoming_tx` or `outgoing_tx` trigger's `value` range, or `null` for another trigger or one with no range. */
function transferTriggerRangeSymbol(trigger: unknown): string | null {
  const fields = trigger as { type?: unknown; value?: unknown } | null;
  if ((fields?.type !== "incoming_tx" && fields?.type !== "outgoing_tx") || typeof fields.value !== "string")
    return null;
  const words = fields.value.trim().split(/\s+/);
  return words[words.length - 1];
}

/** The symbol that one send value or exchange input names: a literal's own symbol, `rangeSymbol` for the trigger value and its share, else `null`. */
function actionValueSymbol(value: unknown, rangeSymbol: string | null): string | null {
  if (typeof value !== "string") return null;
  const literal = LITERAL_ACTION_VALUE.exec(value);
  if (literal !== null) return literal[1];
  return TRIGGER_ACTION_VALUE.test(value) ? rangeSymbol : null;
}

/** `symbol` as a {@link RoutingToken}, or `null` when it is not a string of `ROUTING_TOKENS`. */
function routingToken(symbol: unknown): RoutingToken | null {
  return typeof symbol === "string" && (ROUTING_TOKENS as readonly string[]).includes(symbol)
    ? (symbol as RoutingToken)
    : null;
}

/** The send values of one action: a `send_one`'s `value`, each `send_batch` row's `value`, or `null` for another action type. */
function sendValuesOfAction(action: unknown): unknown[] | null {
  const fields = action as { type?: unknown; value?: unknown; recipients?: unknown } | null;
  if (fields?.type === "send_one") return [fields.value];
  if (fields?.type !== "send_batch") return null;
  // A batch with no list of rows names no token, so it reads as one value that is not a string.
  return Array.isArray(fields.recipients)
    ? fields.recipients.map((row: unknown) => (row as { value?: unknown } | null)?.value)
    : [undefined];
}

/**
 * Reads the tokens that the actions of `yaml` name, rule by rule in document
 * order, which an integer rule name does not change. A `send_one`'s `value`,
 * each `send_batch` row's `value` and each `exchange`'s `in` is read: a
 * literal `"<amount> <TOKEN>"` names `TOKEN`, and `"trigger.value"` or
 * `"trigger.value * <n>%"` names the token at the end of the `value` range of
 * the rule's `incoming_tx` or `outgoing_tx` trigger. The first of these values
 * that names no {@link RoutingToken} answers `unnamed` with its rule and its
 * action kind. Each `exchange` also gives a {@link DocumentSwapTokens} with
 * its `out` token. Other action types are not read.
 */
export function documentActionTokens(yaml: string): DocumentActionTokens {
  const document = splitDocument(yaml);
  if (document === null) return { kind: "unreadable" };
  const spentTokens: RoutingToken[] = [];
  const swaps: DocumentSwapTokens[] = [];
  const addSpentToken = (token: RoutingToken) => {
    if (!spentTokens.includes(token)) spentTokens.push(token);
  };
  for (const rule of document.rules) {
    // The single-rule document is a `rules:` mapping with one key, so its one value is this rule's body.
    const single = parseNormalTextValue(singleRuleDocument(rule)) as { rules: Record<string, unknown> };
    const fields = Object.values(single.rules)[0] as { trigger?: unknown; actions?: unknown } | null;
    const actions = fields?.actions;
    if (!Array.isArray(actions)) continue;
    const rangeSymbol = transferTriggerRangeSymbol(fields?.trigger);
    for (const action of actions) {
      const actionFields = action as { type?: unknown; in?: unknown; out?: unknown } | null;
      if (actionFields?.type === "exchange") {
        const sold = routingToken(actionValueSymbol(actionFields.in, rangeSymbol));
        if (sold === null) return { kind: "unnamed", rule: rule.name, actionKind: "exchange" };
        addSpentToken(sold);
        swaps.push({ rule: rule.name, sold, bought: routingToken(actionFields.out) });
        continue;
      }
      for (const value of sendValuesOfAction(action) ?? []) {
        const token = routingToken(actionValueSymbol(value, rangeSymbol));
        if (token === null) return { kind: "unnamed", rule: rule.name, actionKind: "send" };
        addSpentToken(token);
      }
    }
  }
  return { kind: "named", feeToken: readFeesMethod(yaml)?.token ?? null, spentTokens, swaps };
}

/**
 * The inbox `yaml` names as its `global.notification_email`, spelled as the
 * document spells it — or `null` for a document that names none, names a
 * value that is not a string, or that `normalizeDocument` refuses.
 */
export function documentNotificationEmail(yaml: string): string | null {
  const normal = normalizeDocument(yaml);
  if (!normal.ok) return null;
  const email = (parseNormalTextValue(normal.text) as { global?: { notification_email?: unknown } | null } | null)
    ?.global?.notification_email;
  return typeof email === "string" ? email : null;
}

/**
 * Returns `yaml` in the normal layout with `global.notification_email` set to
 * `canonicalEmail`.
 *
 * A document whose email already canonicalizes to `canonicalEmail` keeps its
 * own spelling of it. A document with no `global` gets one as its first key.
 * Throws for a text `normalizeDocument` refuses, with its reason, and for a
 * `global` that is neither a mapping nor null.
 */
export function documentWithNotificationEmail(yaml: string, canonicalEmail: string): string {
  if (canonicalNotificationEmail(canonicalEmail) !== canonicalEmail) {
    throw new Error("notification email must already be canonical");
  }
  const normal = normalizeDocument(yaml);
  if (!normal.ok) throw new Error(normal.reason);
  const current = documentNotificationEmail(normal.text);
  if (current !== null && canonicalNotificationEmail(current) === canonicalEmail) return normal.text;
  return normalTextWithGlobalString(normal.text, "notification_email", canonicalEmail);
}
