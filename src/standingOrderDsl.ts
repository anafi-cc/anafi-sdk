import { readFeesMethod, singleRuleDocument, splitDocument, type FeesMethod } from "./document";
import { actionLinesWithoutNotify, emailNotifyAction, FORM_NOTIFY_MESSAGES, parsePayeeActions, payeeActions } from "./dsl";
import { dcaScheduleRuleFields, parseDcaSchedule, parseSingleRuleName } from "./exchangeDsl";
import { printRuleDocument } from "./normalLayout";
import { STANDING_ORDER_CADENCES, type StandingOrderCadence, type StandingOrderForm } from "./types";

/**
 * The Standing order rule as DSL YAML: pay `recipients` on the schedule
 * `dcaScheduleRuleFields` emits for the form's cadence, then the optional
 * email.
 *
 * The schedule is the DCA rule's and the payees are the Routing rule's
 * ({@link payeeActions}: one send, then one `off_ramp` per bank payee), so a
 * Standing order rule and the Builder rule of the same schedule and one Send
 * block are the same bytes, apart from the email's message. `feesMethod`
 * emits `global.fees_method`.
 *
 * The builder refuses nothing: a share is emitted as written, and the form's
 * own checks refuse it.
 */
export function buildStandingOrderDsl(form: StandingOrderForm, feesMethod?: FeesMethod): string {
  const notify = form.notifyByEmail ? [emailNotifyAction(FORM_NOTIFY_MESSAGES.standing_order)] : [];
  const global = feesMethod ? { fees_method: { type: feesMethod.type, token: feesMethod.token } } : undefined;
  return printRuleDocument(form.ruleName, { ...dcaScheduleRuleFields(form), actions: [...payeeActions(form.recipients), ...notify] }, global);
}

/** Whether `cadence` is one a standing order repeats on. */
function isStandingOrderCadence(cadence: string): cadence is StandingOrderCadence {
  return (STANDING_ORDER_CADENCES as readonly string[]).includes(cadence);
}

/**
 * Parses a Standing order rule from its YAML, or returns `null`.
 *
 * Accepts one rule whose schedule `parseDcaSchedule` reads under a
 * {@link StandingOrderCadence}, whose actions are the payees
 * `parsePayeeActions` reads with no share among them, and whose optional
 * email carries the Standing order message; then only if
 * {@link buildStandingOrderDsl} reproduces the text byte for byte.
 *
 * Declined: a `once` or an hourly schedule, any other action, and a share.
 */
export function parseStandingOrderDsl(yaml: string): StandingOrderForm | null {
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

  const schedule = parseDcaSchedule(triggerLines, tailLines);
  if (schedule === null || !isStandingOrderCadence(schedule.cadence)) return null;
  const recipients = parsePayeeActions(actionLines);
  if (recipients === null || recipients.some((r) => r.amountUnit === "percent")) return null;

  const form: StandingOrderForm = { ruleName, recipients, ...schedule, cadence: schedule.cadence, notifyByEmail };
  return buildStandingOrderDsl(form, feesMethod ?? undefined) === yaml ? form : null;
}
