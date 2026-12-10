/**
 * The Builder rule as DSL YAML: one trigger, then any number of action
 * blocks in order, then the optional email.
 *
 * Every part comes from the builder that another form uses for the same
 * part, and the whole rule prints through `printRuleDocument`, so a Builder
 * rule and the matching Routing, Swap or DCA rule are the same bytes. The
 * reader follows the contract of `dsl.ts`: a line reader over normal text
 * that accepts a document only when the builder reproduces it byte for byte.
 *
 * The trigger of each source:
 *
 * - A transfer emits `incoming_tx` or `outgoing_tx` by its direction, then
 *   `account` unless the account is this account, then a `value` range from
 *   `valueRangeText`, or none under `anyTx`. The other party, when the form
 *   names one, is a `to` before the range or a `from` after it, as the normal
 *   layout orders them. An incoming transfer on this account is the
 *   `incoming_tx` trigger that Routing emits.
 * - A schedule emits `dcaScheduleRuleFields`.
 * - A price source emits the `price_crossed` trigger of
 *   `priceCrossedTriggerMap`, then the rule's `expiry:` where the price part
 *   has an end. Without the email, a price source and one Swap block of a
 *   literal amount are a Limit order rule.
 */

import {
  actionLinesWithoutNotify,
  emailNotifyAction,
  FORM_NOTIFY_MESSAGES,
  parsePayeeActionItem,
  parseRoutingTrigger,
  parseTransferTriggerAccount,
  payeeActions,
  splitActionItems,
  tokenAmountOrShareText,
  valueRangeText,
} from "./dsl";
import { readFeesMethod, singleRuleDocument, splitDocument, type FeesMethod } from "./document";
import {
  dcaScheduleRuleFields,
  exchangeAction,
  normalisedInstant,
  parseDcaSchedule,
  parseExchangeAction,
  parseSingleRuleName,
} from "./exchangeDsl";
import { printRuleDocument, type DslMap } from "./normalLayout";
import { parsePriceCrossedTrigger, priceCrossedTriggerMap } from "./priceTriggerDsl";
import {
  PRICE_TRIGGER_ONE_SHOT_COOLDOWN_SECONDS,
  type DcaSchedule,
  type PriceTrigger,
  type RoutingCondition,
  type RoutingRecipient,
  type RoutingToken,
  type SwapForm,
} from "./types";

/** What fires a Builder rule: a transfer into or out of an account, a
 * schedule, or a token's price crossing a level. */
export type BuilderTriggerSource = "transfer" | "schedule" | "price";

/** The side of a transfer that the watched account is on: `incoming` when it
 * receives (`incoming_tx`), `outgoing` when it sends (`outgoing_tx`). */
export type BuilderTransferDirection = "incoming" | "outgoing";

/**
 * The trigger of a Builder rule. Every part is kept whatever
 * {@link source} says, so a switch back restores the part that was set.
 */
export interface BuilderTrigger {
  source: BuilderTriggerSource;
  /** The transfer that fires the rule: the condition and the token its range
   * names, as the Routing form holds them ({@link RoutingForm.condition},
   * {@link RoutingForm.token}), then the direction, the watched account and
   * the other party. `anyTx` ignores `token`. */
  transfer: {
    condition: RoutingCondition;
    token: RoutingToken;
    /** Which side of the transfer the watched account is on. */
    direction: BuilderTransferDirection;
    /** The watched account as a 0x address; `null` is this account. */
    account: string | null;
    /** The other party as a 0x address: the sender of an incoming transfer
     * (`from`), or the recipient of an outgoing one (`to`). `null` is any
     * address. */
    counterparty: string | null;
  };
  /** The schedule, as the DCA form holds it. */
  schedule: DcaSchedule;
  /** The price level whose cross fires the rule, and the rule's end under it. */
  price: BuilderPriceTrigger;
}

/** The price part of a Builder trigger: the `price_crossed` trigger, and
 * the instant the rule stops, as a Limit order rule carries it. */
export interface BuilderPriceTrigger extends PriceTrigger {
  /** RFC-3339 instant of the rule's `expiry:`, or `""` for no end. */
  expiresAt: string;
}

/** A block that pays one or more payees, on chain or to bank accounts. */
export interface BuilderSendAction {
  kind: "send";
  /** The payees, in row order. A valid block contains at least one. */
  recipients: RoutingRecipient[];
}

/** A block that sells an amount, or a share of the transfer that fired the rule, for
 * another token at market. The fields mean what they mean on {@link SwapForm}. */
export interface BuilderSwapAction extends Pick<SwapForm, "amount" | "amountUnit" | "toToken"> {
  kind: "swap";
}

/** One action block of a Builder rule. */
export type BuilderAction = BuilderSendAction | BuilderSwapAction;

/** The kind of a {@link BuilderAction}. */
export type BuilderActionKind = BuilderAction["kind"];

/** Everything the Builder form collects. */
export interface BuilderForm {
  ruleName: string;
  trigger: BuilderTrigger;
  /** The action blocks, in the order the rule lists them. The engine runs
   * each action on its own, so the actions are not atomic as a group. */
  actions: BuilderAction[];
  /** Whether the rule emails its account's inbox each time it fires — see
   * {@link RoutingForm.notifyByEmail}. */
  notifyByEmail: boolean;
}

/** The trigger map that `trigger` emits; a schedule emits only its trigger
 * here, and a price its trigger and, with an end, the rule's `expiry`. */
function builderTriggerMap(trigger: BuilderTrigger): DslMap {
  if (trigger.source === "schedule") return dcaScheduleRuleFields(trigger.schedule);
  if (trigger.source === "price") {
    const { expiresAt } = trigger.price;
    return {
      trigger: priceCrossedTriggerMap(trigger.price),
      ...(expiresAt === "" ? {} : { expiry: normalisedInstant(expiresAt) }),
    };
  }
  const { condition, token, direction, account, counterparty } = trigger.transfer;
  return {
    trigger: {
      type: direction === "incoming" ? "incoming_tx" : "outgoing_tx",
      ...(account === null ? {} : { account }),
      ...(counterparty === null ? {} : { [TRANSFER_COUNTERPARTY_KEYS[direction]]: counterparty }),
      ...(condition.kind === "anyTx" ? {} : { value: valueRangeText(condition, token) }),
    },
  };
}

/** The trigger key that names the other party of a transfer on each side:
 * `from` on `incoming_tx`, `to` on `outgoing_tx`. */
const TRANSFER_COUNTERPARTY_KEYS: Record<BuilderTransferDirection, "from" | "to"> = {
  incoming: "from",
  outgoing: "to",
};

/** Reads the other party of a transfer trigger on `direction`'s side: the 0x
 * address of its `from: "0x…"` or `to: "0x…"` line, with its letter case
 * kept, or `null` when no such line exists. A key of the other side is left
 * unread, so the byte-for-byte check of {@link parseBuilderDsl} refuses it. */
function parseTransferTriggerCounterparty(
  triggerLines: readonly string[],
  direction: BuilderTransferDirection,
): string | null {
  const key = TRANSFER_COUNTERPARTY_KEYS[direction];
  const line = triggerLines
    .map((l) => l.match(new RegExp(`^\\s*${key}:\\s*"(0x[0-9a-fA-F]{40})"\\s*$`)))
    .find((m) => m);
  return line ? line[1] : null;
}

/** The actions that one block emits: {@link payeeActions} for a Send block,
 * one {@link exchangeAction} for a Swap block. */
function builderActionMaps(action: BuilderAction): DslMap[] {
  if (action.kind === "send") return payeeActions(action.recipients);
  return [exchangeAction(tokenAmountOrShareText(action.amount, action.amountUnit), action.toToken)];
}

/**
 * Builds the Builder rule as DSL YAML. The trigger has the layout of its
 * source that the module doc gives.
 *
 * Each block emits its actions in block order. A Send block emits
 * {@link payeeActions}, and a Swap block emits one `exchange`. Under
 * `notifyByEmail`, the actions end with {@link emailNotifyAction} and the
 * Builder message from {@link FORM_NOTIFY_MESSAGES}. `feesMethod` emits
 * `global.fees_method`.
 *
 * The builder refuses nothing: a share under a schedule is emitted as written.
 */
export function buildBuilderDsl(form: BuilderForm, feesMethod?: FeesMethod): string {
  const notify = form.notifyByEmail ? [emailNotifyAction(FORM_NOTIFY_MESSAGES.builder)] : [];
  const global = feesMethod ? { fees_method: { type: feesMethod.type, token: feesMethod.token } } : undefined;
  const actions = [...form.actions.flatMap(builderActionMaps), ...notify];
  return printRuleDocument(form.ruleName, { ...builderTriggerMap(form.trigger), actions }, global);
}

/** The placeholder schedule of a Builder rule that a schedule does not fire. */
const PLACEHOLDER_SCHEDULE: DcaSchedule = { cadence: "once", timezone: "UTC", startAt: "", expiresAt: "" };

/** The placeholder price trigger of a Builder rule that a price does not
 * fire: no level, on `native`, with no end. */
function buildPlaceholderPriceTrigger(native: RoutingToken): BuilderPriceTrigger {
  return {
    token: native,
    direction: "above",
    priceUsd: "",
    holdSeconds: 0,
    cooldownSeconds: PRICE_TRIGGER_ONE_SHOT_COOLDOWN_SECONDS,
    expiresAt: "",
  };
}

/** Reads the trigger of a Builder rule, or returns `null`. Each part that the
 * rule does not use holds a placeholder: an incoming transfer on this account
 * from anyone with `any` and `native`, {@link PLACEHOLDER_SCHEDULE}, or
 * {@link buildPlaceholderPriceTrigger}. A price trigger reads its end from the
 * rule's `expiry:` among `tailLines`. A transfer trigger reads its type, its
 * `account`, its other party ({@link parseTransferTriggerCounterparty}) and
 * its range. */
function parseBuilderTrigger(triggerLines: string[], tailLines: string[], native: RoutingToken): BuilderTrigger | null {
  const transferPlaceholder: BuilderTrigger["transfer"] = {
    condition: { kind: "any" },
    token: native,
    direction: "incoming",
    account: null,
    counterparty: null,
  };
  if (triggerLines.some((l) => /^\s*type:\s*price_crossed\s*$/.test(l))) {
    const crossed = parsePriceCrossedTrigger(triggerLines);
    if (crossed === null) return null;
    const expiry = tailLines.map((l) => l.match(/^ {4}expiry:\s*"([^"]*)"\s*$/)).find((m) => m);
    const price: BuilderPriceTrigger = { ...crossed, expiresAt: expiry ? expiry[1] : "" };
    return { source: "price", transfer: transferPlaceholder, schedule: PLACEHOLDER_SCHEDULE, price };
  }
  const transferType = triggerLines.map((l) => l.match(/^\s*type:\s*(incoming_tx|outgoing_tx)\s*$/)).find((m) => m);
  if (transferType) {
    const read = parseRoutingTrigger(triggerLines, native);
    if (read === null || read.condition.kind === "atTime") return null;
    const direction = transferType[1] === "incoming_tx" ? "incoming" : "outgoing";
    const transfer: BuilderTrigger["transfer"] = {
      condition: read.condition,
      token: read.token,
      direction,
      account: parseTransferTriggerAccount(triggerLines),
      counterparty: parseTransferTriggerCounterparty(triggerLines, direction),
    };
    return {
      source: "transfer",
      transfer,
      schedule: PLACEHOLDER_SCHEDULE,
      price: buildPlaceholderPriceTrigger(native),
    };
  }
  const schedule = parseDcaSchedule(triggerLines, tailLines);
  return schedule === null
    ? null
    : { source: "schedule", transfer: transferPlaceholder, schedule, price: buildPlaceholderPriceTrigger(native) };
}

/**
 * Reads the action blocks back from the lines of the actions.
 *
 * A `send_one` or a `send_batch` starts a Send block. An `off_ramp` joins
 * the Send block above it, or starts one when the block above is a Swap
 * block or there is none. An `exchange` is one Swap block. Any other action
 * returns `null`. Two adjacent Send blocks that make the same bytes as one
 * read back as one.
 */
function parseBuilderActions(actionLines: string[]): BuilderAction[] | null {
  const items = splitActionItems(actionLines);
  if (items === null) return null;
  const actions: BuilderAction[] = [];
  for (const item of items) {
    if (item.type === "exchange") {
      const exchange = parseExchangeAction(item.lines);
      if (exchange === null) return null;
      actions.push({ kind: "swap", amount: exchange.amount, amountUnit: exchange.amountUnit, toToken: exchange.out });
      continue;
    }
    const recipients = parsePayeeActionItem(item);
    if (recipients === null) return null;
    const above = actions[actions.length - 1];
    if (item.type === "off_ramp" && above?.kind === "send") above.recipients.push(...recipients);
    else actions.push({ kind: "send", recipients });
  }
  return actions;
}

/**
 * Parses a Builder rule from its YAML.
 *
 * Returns `null` when the document has no complete Builder form
 * representation. The parser accepts normal text from `normalLayout.ts`, and
 * only a document that {@link buildBuilderDsl} reproduces byte for byte.
 *
 * The returned form can differ from the source form. Each trigger part that
 * the rule does not use holds a placeholder: an incoming transfer on this
 * account with `native` and the `any` condition, a `once` schedule with no
 * instant, or a price trigger on `native` with no level. `native` is also the
 * token of an `anyTx` trigger. A `once` schedule reads in UTC. Adjacent Send
 * blocks merge as {@link parseBuilderActions} says.
 */
export function parseBuilderDsl(yaml: string, native: RoutingToken): BuilderForm | null {
  const feesMethod = readFeesMethod(yaml);
  const document = splitDocument(yaml);
  if (document === null || document.rules.length !== 1) return null;
  const lines = singleRuleDocument(document.rules[0]).split("\n");
  const ruleName = parseSingleRuleName(lines);
  if (ruleName === null) return null;
  const split = lines.findIndex((l) => /^\s*actions:\s*$/.test(l));
  if (split === -1) return null;
  const triggerLines = lines.slice(0, split);
  // The actions, then the rule's own `start:`/`expiry:` bounds at the rule's
  // indent, with the email notify read off first.
  const { lines: tailLines, notifyByEmail } = actionLinesWithoutNotify(lines.slice(split + 1));
  const boundsAt = tailLines.findIndex((l) => /^ {4}\w+:/.test(l));
  const actionLines = boundsAt === -1 ? tailLines : tailLines.slice(0, boundsAt);

  const trigger = parseBuilderTrigger(triggerLines, tailLines, native);
  const actions = parseBuilderActions(actionLines);
  if (trigger === null || actions === null) return null;
  const form: BuilderForm = { ruleName, trigger, actions, notifyByEmail };
  return buildBuilderDsl(form, feesMethod ?? undefined) === yaml ? form : null;
}
