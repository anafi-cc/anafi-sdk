import { readFeesMethod, singleRuleDocument, splitDocument, type FeesMethod } from "./document";
import {
  actionLinesWithoutNotify,
  emailNotifyAction,
  FORM_NOTIFY_MESSAGES,
  parsePayeeActions,
  parseRoutingTrigger,
  parseTransferTriggerAccount,
  tokenAmountOrShareText,
  valueRangeText,
} from "./dsl";
import { parseSingleRuleName } from "./exchangeDsl";
import { printRuleDocument, type DslMap } from "./normalLayout";
import type { RoutingCondition, RoutingToken } from "./types";

/**
 * Everything the Reimburse form collects: each time {@link account} sends a
 * transfer that {@link condition} matches, pay {@link percent} of that
 * transfer back to {@link account}.
 */
export interface ReimburseForm {
  ruleName: string;
  /** The account whose outbound transfers are reimbursed, a 0x address. */
  account: string;
  /** The token the `value` range names, as {@link RoutingForm.token}.
   * `anyTx` ignores it. */
  token: RoutingToken;
  /** The amount condition on the outbound transfer, one of the transfer
   * conditions of {@link RoutingCondition}. `anyTx` emits no range, so the
   * rule watches every token the chain carries. */
  condition: RoutingCondition;
  /** The share of each transfer that the wallet pays back, as the decimal text of a percent. */
  percent: string;
  /** Whether the rule emails its account's inbox each time it fires — see
   * {@link RoutingForm.notifyByEmail}. */
  notifyByEmail: boolean;
}

/**
 * The Reimburse rule as DSL YAML: an `outgoing_tx` trigger on `account` with
 * the `value` range {@link valueRangeText} spells, or none under `anyTx`; one
 * `send_one` that pays `account` `trigger.value * <percent>%`; then the email
 * `notify` when `notifyByEmail` is set. `feesMethod` emits
 * `global.fees_method`.
 *
 * Without the email, the text is the Builder rule of the same trigger and one
 * Send block, byte for byte. The builder refuses nothing: it prints the
 * percent as typed.
 */
export function buildReimburseDsl(form: ReimburseForm, feesMethod?: FeesMethod): string {
  const trigger: DslMap = {
    type: "outgoing_tx",
    account: form.account,
    ...(form.condition.kind === "anyTx" ? {} : { value: valueRangeText(form.condition, form.token) }),
  };
  const payBack: DslMap = {
    type: "send_one",
    to: form.account,
    value: tokenAmountOrShareText(form.percent, "percent"),
  };
  const notify = form.notifyByEmail ? [emailNotifyAction(FORM_NOTIFY_MESSAGES.reimburse)] : [];
  const global = feesMethod ? { fees_method: { type: feesMethod.type, token: feesMethod.token } } : undefined;
  return printRuleDocument(form.ruleName, { trigger, actions: [payBack, ...notify] }, global);
}

/**
 * Parses a Reimburse rule from its YAML, or returns `null`.
 *
 * Accepts one rule whose trigger is an `outgoing_tx` with an `account` that
 * {@link parseTransferTriggerAccount} reads and a range that
 * `parseRoutingTrigger` reads, whose actions are one payee that
 * `parsePayeeActions` reads as a share, and whose optional email carries the
 * Reimburse message; then only if {@link buildReimburseDsl} reproduces the
 * text byte for byte. That check refuses a payee other than the account, a
 * `to` filter, and any other action. `native` is the token of an `anyTx` rule.
 */
export function parseReimburseDsl(yaml: string, native: RoutingToken): ReimburseForm | null {
  const feesMethod = readFeesMethod(yaml);
  const document = splitDocument(yaml);
  if (document === null || document.rules.length !== 1) return null;
  const lines = singleRuleDocument(document.rules[0]).split("\n");
  const ruleName = parseSingleRuleName(lines);
  if (ruleName === null) return null;
  const split = lines.findIndex((l) => /^\s*actions:\s*$/.test(l));
  if (split === -1) return null;
  const triggerLines = lines.slice(0, split);
  if (!triggerLines.some((l) => /^\s*type:\s*outgoing_tx\s*$/.test(l))) return null;
  const account = parseTransferTriggerAccount(triggerLines);
  const trigger = parseRoutingTrigger(triggerLines, native);
  if (account === null || trigger === null || trigger.condition.kind === "atTime") return null;
  // The actions, with the email notify read off first.
  const { lines: actionLines, notifyByEmail } = actionLinesWithoutNotify(lines.slice(split + 1));
  const recipients = parsePayeeActions(actionLines);
  if (recipients === null || recipients.length !== 1 || recipients[0].amountUnit !== "percent") return null;

  const form: ReimburseForm = {
    ruleName,
    account,
    token: trigger.token,
    condition: trigger.condition,
    percent: recipients[0].amount,
    notifyByEmail,
  };
  return buildReimburseDsl(form, feesMethod ?? undefined) === yaml ? form : null;
}
