import {
  actionLinesWithoutNotify,
  emailNotifyAction,
  FORM_NOTIFY_MESSAGES,
  parseTokenAmountOrShareText,
  parseValueRangeText,
  tokenAmountOrShareText,
  valueRangeText,
} from "./dsl";
import { readFeesMethod, singleRuleDocument, splitDocument, type FeesMethod } from "./document";
import { printRuleDocument, type DslMap } from "./normalLayout";
import { parsePriceCrossedTrigger, priceCrossedTriggerMap } from "./priceTriggerDsl";
import { ROUTING_TOKENS, type DcaCadence, type DcaForm, type DcaSchedule, type LimitForm, type RoutingToken, type SwapForm, type SwapTrigger } from "./types";

/**
 * The Swap, DCA and Limit order rules as DSL YAML — the forms built around
 * the DSL's `exchange` action (`core/dsl/examples/05_exchange.yaml`), which
 * the engine prices through the chain's DEX aggregator and signs as one
 * atomic redeem (`core/engine/src/swap_pricer.rs`: an exact-amount `approve`,
 * the aggregator's router call, and the approval's reset).
 *
 * Same contract as `dsl.ts`'s Routing pair, stated once there and honoured
 * here: each builder prints its rule in the normal layout (`normalLayout.ts`),
 * each reader is a line reader over normal text only — a caller holding text
 * in another layout normalizes it first — and a document is only read at all
 * if its builder reproduces it byte for byte —
 * the re-emission check at the end of each parse, which is what keeps a field
 * these readers never thought to look at (`enabled:`, `expiry:`, a `from:`
 * filter) from hiding in a document that then reads back as though the field
 * were absent. The same compatibility note carries over too: the readers'
 * regexes follow the normal layout, so a change to that layout changes them
 * with it. And the same email notify: under `notifyByEmail` each builder ends
 * the actions with `dsl.ts`'s `emailNotifyAction` and its form's message, and
 * each reader reads it back.
 */

/** The one exchange action. `in` carries a space, so it prints in double
 * quotes; `out` is a token symbol, which prints plain unless it carries
 * punctuation (`USDC.e`), as the normal layout prints any string scalar. */
export function exchangeAction(inText: string, out: RoutingToken): DslMap {
  return { type: "exchange", in: inText, out };
}

/** `symbol` as the closed token vocabulary, or `null` — the readers' guard
 * against adopting a symbol the engine's parser would refuse. */
function asRoutingToken(symbol: string): RoutingToken | null {
  return (ROUTING_TOKENS as readonly string[]).includes(symbol) ? (symbol as RoutingToken) : null;
}

/**
 * The Swap rule as DSL YAML: sell `amount` (counted in `amountUnit`) for
 * `toToken` when `trigger` fires.
 *
 * The trigger is one of the Routing conditions — emitted as the identical
 * `incoming_tx` shape, ranges spelled by the shared {@link valueRangeText} in
 * `watchedToken` — or a one-shot `at_fixed_time`. The amount is spelled by the
 * shared {@link tokenAmountOrShareText}, exactly as a Routing payee's is, and
 * is not rewritten under any trigger: a `"percent"` amount under `atTime` is
 * emitted as written and the engine refuses it
 * (`TriggerValueWithoutIncomingTx`) — the treatment `buildRoutingDsl` gives a
 * share under the same trigger.
 *
 * Under `anyTx` a `"percent"` amount is emitted as written: a share of
 * whichever token arrives. The engine's route checks for that shape are
 * `validate_exchange_actions` and `resolve_swap`.
 */
export function buildSwapDsl(form: SwapForm, feesMethod?: FeesMethod): string {
  const trigger: DslMap =
    form.trigger.kind === "atTime"
      ? { type: "at_fixed_time", timestamps: [form.trigger.timestamp] }
      : form.trigger.kind === "anyTx"
        ? // No `value:` key — the same value-less shape `buildRoutingDsl`
          // documents. An `incoming_tx` names its token inside `value:`, so
          // dropping the range drops the token filter along with the amount
          // filter: the rule fires on every token the chain carries, not just
          // its native coin.
          { type: "incoming_tx" }
        : { type: "incoming_tx", value: valueRangeText(form.trigger, form.watchedToken) };
  const notify = form.notifyByEmail ? [emailNotifyAction(FORM_NOTIFY_MESSAGES.swap)] : [];
  const global = feesMethod ? { fees_method: { type: feesMethod.type, token: feesMethod.token } } : undefined;
  return printRuleDocument(
    form.ruleName,
    { trigger, actions: [exchangeAction(tokenAmountOrShareText(form.amount, form.amountUnit), form.toToken), ...notify] },
    global,
  );
}

/** Returns the name when exactly 1 line matches a two-space-indented word
 * followed by a colon. Returns `null` otherwise. */
export function parseSingleRuleName(lines: string[]): string | null {
  const ruleNames = lines.map((l) => l.match(/^ {2}(\w+):\s*$/)).filter((m): m is RegExpMatchArray => m !== null);
  return ruleNames.length === 1 ? ruleNames[0][1] : null;
}

/** The trigger half of a Swap document: the {@link SwapTrigger} plus, for the
 * conditions that name a token, the token the range names — `null` for the two
 * shapes that name none (`atTime`, `anyTx`). */
function parseSwapTrigger(triggerLines: string[]): { trigger: SwapTrigger; token: RoutingToken | null } | null {
  if (triggerLines.some((l) => /^\s*type:\s*at_fixed_time\s*$/.test(l))) {
    // Exactly the one-element list the builder emits: a multi-instant rule is
    // real DSL, but not one this form can show as a single "at" input.
    const ts = triggerLines.map((l) => l.match(/^\s*timestamps:\s*\["([^"]*)"\]\s*$/)).find((m) => m);
    return ts ? { trigger: { kind: "atTime", timestamp: ts[1] }, token: null } : null;
  }
  if (!triggerLines.some((l) => /^\s*type:\s*incoming_tx\s*$/.test(l))) return null;
  const ranges = triggerLines.map((l) => l.match(/^\s*value:\s*"([^"]*)"\s*$/)).filter((m): m is RegExpMatchArray => m !== null);
  if (ranges.length === 0) return { trigger: { kind: "anyTx" }, token: null };
  if (ranges.length !== 1) return null;
  const parsed = parseValueRangeText(ranges[0][1]);
  return parsed ? { trigger: parsed.condition, token: parsed.token } : null;
}

/** Reads lines that hold exactly one action, an `exchange` whose `in` is an
 * amount {@link parseTokenAmountOrShareText} can read and whose `out` is a
 * known symbol. Returns `null` for anything else. */
export function parseExchangeAction(actionLines: string[]): { amount: string; amountUnit: RoutingToken | "percent"; out: RoutingToken } | null {
  if (actionLines.filter((l) => /^\s*-\s*type:\s*/.test(l)).length !== 1) return null;
  if (!actionLines.some((l) => /^\s*-\s*type:\s*exchange\s*$/.test(l))) return null;
  const inText = actionLines.map((l) => l.match(/^\s*in:\s*"([^"]*)"\s*$/)).find((m) => m);
  // `out:` is plain for an identifier symbol and double-quoted for the dotted
  // `USDC.e`, as the normal layout prints a string scalar.
  const outText = actionLines.map((l) => l.match(/^\s*out:\s*(?:"([^"]*)"|([A-Za-z_]\w*))\s*$/)).find((m) => m);
  if (!inText || !outText) return null;
  const inValue = parseTokenAmountOrShareText(inText[1]);
  const out = asRoutingToken(outText[1] ?? outText[2]);
  if (!inValue || !out) return null;
  return { ...inValue, out };
}

/**
 * Parses a Swap rule from its YAML.
 *
 * Returns `null` when the document has no complete Swap form representation.
 *
 * `placeholderWatchedToken` becomes the returned form's `watchedToken` when
 * the trigger is `anyTx` or `atTime`. Neither trigger names a token. The
 * caller supplies a placeholder token that is valid for its chain.
 *
 * The parser accepts a literal amount in any token. It accepts a share under
 * any `incoming_tx` trigger. It rejects a share under `at_fixed_time`.
 */
export function parseSwapDsl(yaml: string, placeholderWatchedToken: RoutingToken): SwapForm | null {
  const feesMethod = readFeesMethod(yaml);
  const document = splitDocument(yaml);
  if (document === null || document.rules.length !== 1) return null;
  const lines = singleRuleDocument(document.rules[0]).split("\n");
  const ruleName = parseSingleRuleName(lines);
  if (ruleName === null) return null;
  const split = lines.findIndex((l) => /^\s*actions:\s*$/.test(l));
  if (split === -1) return null;

  const trigger = parseSwapTrigger(lines.slice(0, split));
  const { lines: actionLines, notifyByEmail } = actionLinesWithoutNotify(lines.slice(split + 1));
  const action = parseExchangeAction(actionLines);
  if (!trigger || !action) return null;
  if (trigger.trigger.kind === "atTime" && action.amountUnit === "percent") return null;

  const form: SwapForm = {
    ruleName,
    trigger: trigger.trigger,
    watchedToken: trigger.token ?? placeholderWatchedToken,
    amount: action.amount,
    amountUnit: action.amountUnit,
    toToken: action.out,
    notifyByEmail,
  };
  return buildSwapDsl(form, feesMethod ?? undefined) === yaml ? form : null;
}

/** The weekday tags `calendar.day_of_week` accepts, in en-US order — exactly
 * what `Intl`'s short en-US weekday lowercases to. */
const DCA_WEEKDAY_TAGS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

/**
 * Returns the calendar parts for {@link DcaForm.startAt} in
 * {@link DcaForm.timezone}. Returns `null` for an absent or unreadable start
 * or for an unknown timezone.
 *
 * The returned parts use the form timezone and do not depend on the runtime
 * timezone.
 */
export function dcaScheduleParts(form: Pick<DcaForm, "startAt" | "timezone">): { weekday: string; dayOfMonth: number; timeOfDay: string } | null {
  const startMs = Date.parse(form.startAt);
  if (Number.isNaN(startMs)) return null;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone: form.timezone,
      weekday: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(startMs));
  } catch {
    return null;
  }
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const weekday = part("weekday").toLowerCase();
  const dayOfMonth = Number(part("day"));
  if (!(DCA_WEEKDAY_TAGS as readonly string[]).includes(weekday) || !(dayOfMonth >= 1 && dayOfMonth <= 31)) return null;
  return { weekday, dayOfMonth, timeOfDay: `${part("hour")}:${part("minute")}` };
}

/**
 * The `time_of_day` one cadence anchors on: the first execution's own
 * `"HH:MM"` for daily, weekly and monthly, and the wildcard `"*:MM"` for
 * hourly — the same minute past every local hour, which is the second of the
 * three forms the DSL's `TimeOfDay` grammar accepts (`core/dsl/src/ast.rs`).
 *
 * Hourly reads its minute off the chosen first execution: a run starting at
 * 12:45 fires at :45 of every hour. `null` while the start is not readable in
 * the form's timezone — {@link dcaScheduleParts}'s own draft answer, passed
 * straight through.
 */
export function dcaTimeOfDay(form: Pick<DcaForm, "cadence" | "startAt" | "timezone">): string | null {
  const parts = dcaScheduleParts(form);
  if (parts === null) return null;
  return form.cadence === "hourly" ? `*:${parts.timeOfDay.split(":")[1]}` : parts.timeOfDay;
}

/** How this builder spells "on every day of the week": the full week,
 * Monday-first. Both the hourly and the daily cadence emit it — they differ in
 * `time_of_day`, not in the day filter. The DSL refuses a `calendar` with *no*
 * day list ("calendar requires at least one of day_of_month or day_of_week",
 * `core/dsl/src/build.rs`), so neither can be spelled by omission. */
const DCA_EVERY_DAY: readonly string[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

/** {@link DCA_EVERY_DAY} as the line the normal layout prints it on. */
const DCA_EVERY_DAY_LINE = `      day_of_week: [${DCA_EVERY_DAY.join(", ")}]`;

/** Builds the trigger map for one cadence. All cadences use `calendar`, with
 * the day filter and `time_of_day` from the first execution's wall clock.
 * Empty values represent an unreadable schedule. */
function dcaTrigger(form: Pick<DcaSchedule, "cadence" | "startAt" | "timezone">): DslMap {
  const parts = dcaScheduleParts(form);
  const days: DslMap =
    form.cadence === "weekly"
      ? { day_of_week: [parts?.weekday ?? ""] }
      : form.cadence === "monthly"
        ? { day_of_month: parts ? [parts.dayOfMonth] : [] }
        : { day_of_week: DCA_EVERY_DAY };
  return { type: "calendar", ...days, time_of_day: dcaTimeOfDay(form) ?? "", timezone: form.timezone };
}

/** `at`'s instant re-spelled through `toISOString()` — normalised UTC whatever
 * spelling it arrived in, which is what makes the re-emission check a test of
 * meaning rather than of formatting — or `""` while unreadable. */
function normalisedInstant(at: string): string {
  const ms = Date.parse(at);
  return Number.isNaN(ms) ? "" : new Date(ms).toISOString();
}

/**
 * The rule-level fields that `schedule` emits.
 *
 * `once` is a one-shot `at_fixed_time` trigger at the first execution, with
 * no `start:` and no `expiry:`: the one instant is the whole schedule, and the
 * timezone and the end do not reach the document.
 *
 * Every other cadence rides the engine's `calendar` trigger, anchored on the
 * first execution's wall clock in the schedule's timezone: {@link dcaTimeOfDay}
 * plus, per cadence, the weekday, the day of month or the whole week. The
 * rule-level `start:` is what defers the first fire to the chosen instant — a
 * weekly rule picked to start next month would otherwise fire this week. An
 * end emits `expiry:`. A monthly rule anchored on day 29–31 skips the months
 * with no such day: the engine's day filter matches, never clamps.
 */
export function dcaScheduleRuleFields(schedule: DcaSchedule): DslMap {
  if (schedule.cadence === "once") return { trigger: { type: "at_fixed_time", timestamps: [normalisedInstant(schedule.startAt)] } };
  return {
    trigger: dcaTrigger(schedule),
    start: normalisedInstant(schedule.startAt),
    ...(schedule.expiresAt === "" ? {} : { expiry: normalisedInstant(schedule.expiresAt) }),
  };
}

/**
 * The DCA rule as DSL YAML: spend `amount` of `fromToken` for `toToken` on
 * the schedule {@link dcaScheduleRuleFields} emits.
 *
 * A `once` rule is the same document as a Swap rule on a schedule
 * ({@link buildSwapDsl}), apart from the email's message.
 *
 * A rule committed by an *earlier* build of this form is either an
 * `at_fixed_time` list of enumerated instants or a `periodic` hourly rule on
 * the engine's own grid, neither of which {@link parseDcaDsl} reads — the card
 * falls back to its "not one this form can show" note, and the DSL editor
 * still shows the text.
 *
 * The amount is always a literal in the spent token's units: a scheduled fire
 * has no `trigger.value` for a share to be a share of.
 */
export function buildDcaDsl(form: DcaForm, feesMethod?: FeesMethod): string {
  const notify = form.notifyByEmail ? [emailNotifyAction(FORM_NOTIFY_MESSAGES.dca)] : [];
  const global = feesMethod ? { fees_method: { type: feesMethod.type, token: feesMethod.token } } : undefined;
  const actions = [exchangeAction(tokenAmountOrShareText(form.amount, form.fromToken), form.toToken), ...notify];
  return printRuleDocument(form.ruleName, { ...dcaScheduleRuleFields(form), actions }, global);
}

/** The timezone a read-back `once` rule names: its document carries none, and the instant is absolute. */
const DCA_ONCE_READ_TIMEZONE = "UTC";

/**
 * Reads the schedule that {@link dcaScheduleRuleFields} emits back from a
 * rule's trigger lines and the lines after `actions:`, or returns `null`.
 *
 * The cadence is the `calendar` trigger's own shape. The day filter separates
 * three of the four: any other `day_of_week` list is weekly, a `day_of_month`
 * list is monthly, the full seven-day list ({@link DCA_EVERY_DAY_LINE}) is
 * hourly or daily. `time_of_day` then separates those two — a wildcard hour
 * (`"*:MM"`) is hourly, a plain `"HH:MM"` daily. A dayless calendar is not
 * read: the DSL itself refuses one, so no builder emits it.
 *
 * `startAt` is the `start:` bound, `expiresAt` the `expiry:` one (absent means
 * no end), and the timezone rides back verbatim. It does not check that
 * `time_of_day` agrees with `start:`, and it reads the stepped wildcard hour
 * the DSL also accepts (a `*` with an `N`-hour step) as daily; see
 * {@link parseDcaDsl} for what declines both.
 *
 * An `at_fixed_time` trigger with exactly one timestamp reads as `once`, with
 * that instant as `startAt`, no end, and the timezone
 * {@link DCA_ONCE_READ_TIMEZONE}, which a caller may replace without moving
 * the instant.
 *
 * Declined: any `periodic` rule, any `at_fixed_time` list of more than one
 * instant, and a calendar rule carrying both day filters.
 */
export function parseDcaSchedule(triggerLines: readonly string[], tailLines: readonly string[]): DcaSchedule | null {
  if (triggerLines.some((l) => /^\s*type:\s*at_fixed_time\s*$/.test(l))) {
    // Exactly the one-element list the builder emits; the re-emission check
    // declines anything else, `start:` and `expiry:` included.
    const at = triggerLines.map((l) => l.match(/^\s*timestamps:\s*\["([^"]*)"\]\s*$/)).find((m) => m);
    return at ? { cadence: "once", startAt: at[1], timezone: DCA_ONCE_READ_TIMEZONE, expiresAt: "" } : null;
  }
  if (!triggerLines.some((l) => /^\s*type:\s*calendar\s*$/.test(l))) return null;
  // A zone that is an identifier (`UTC`) prints plain in normal text; any
  // other (`Europe/Berlin`) prints in double quotes.
  const tz = triggerLines.map((l) => l.match(/^\s*timezone:\s*(?:"([^"]*)"|([A-Za-z_]\w*))\s*$/)).find((m) => m);
  if (!tz) return null;
  const timezone = tz[1] ?? tz[2];
  const everyDay = triggerLines.includes(DCA_EVERY_DAY_LINE);
  const weekly = !everyDay && triggerLines.some((l) => /^\s*day_of_week:/.test(l));
  const monthly = triggerLines.some((l) => /^\s*day_of_month:/.test(l));
  if ((weekly || everyDay) && monthly) return null;
  // A calendar with no day list at all is not this builder's (the DSL
  // refuses one); the re-emission check would decline it anyway, but the
  // explicit gate keeps the cadence honest rather than defaulting.
  if (!everyDay && !weekly && !monthly) return null;
  // Hourly and daily share the every-day filter, so the wildcard hour is what
  // tells them apart — `"*:MM"` fires every hour, `"HH:MM"` once a day.
  const hourly = everyDay && triggerLines.some((l) => /^\s*time_of_day:\s*"\*:\d\d"\s*$/.test(l));
  const cadence: DcaCadence = hourly ? "hourly" : everyDay ? "daily" : weekly ? "weekly" : "monthly";

  // The two lifecycle bounds, at the rule-level indent the builder emits them
  // at. No `start:` is no reading: every document this builder emits carries
  // one, and a schedule with no chosen first execution is not one this form
  // can show.
  const start = tailLines.map((l) => l.match(/^ {4}start:\s*"([^"]*)"\s*$/)).find((m) => m);
  if (!start) return null;
  const expiry = tailLines.map((l) => l.match(/^ {4}expiry:\s*"([^"]*)"\s*$/)).find((m) => m);
  return { cadence, startAt: start[1], timezone, expiresAt: expiry ? expiry[1] : "" };
}

/**
 * Read a DCA rule back out of its YAML — the inverse of {@link buildDcaDsl},
 * under the same `null`-means-unrepresentable contract as the readers above.
 * The schedule reads through {@link parseDcaSchedule}, and the rule is kept
 * only when {@link buildDcaDsl} reproduces it byte for byte. That compare
 * re-derives the calendar fields from the read `start:` in the read timezone,
 * so a hand-edited `time_of_day` that disagrees with `start:` is declined, and
 * so is the stepped wildcard hour, which reads as daily and prints otherwise.
 *
 * Declined without a reading, beyond what that reader declines: a pair naming
 * one token twice (names no pool; the engine refuses it), and a percent
 * amount (no `trigger.value` to be a share of).
 */
export function parseDcaDsl(yaml: string): DcaForm | null {
  const feesMethod = readFeesMethod(yaml);
  const document = splitDocument(yaml);
  if (document === null || document.rules.length !== 1) return null;
  const lines = singleRuleDocument(document.rules[0]).split("\n");
  const ruleName = parseSingleRuleName(lines);
  if (ruleName === null) return null;
  const split = lines.findIndex((l) => /^\s*actions:\s*$/.test(l));
  if (split === -1) return null;
  const triggerLines = lines.slice(0, split);
  // The actions, then the rule's own `start:`/`expiry:` bounds, with the
  // form's email notify read off first.
  const { lines: tailLines, notifyByEmail } = actionLinesWithoutNotify(lines.slice(split + 1));

  const action = parseExchangeAction(tailLines);
  if (!action || action.amountUnit === "percent" || action.amountUnit === action.out) return null;
  const schedule = parseDcaSchedule(triggerLines, tailLines);
  if (schedule === null) return null;

  const form: DcaForm = { ruleName, fromToken: action.amountUnit, toToken: action.out, amount: action.amount, ...schedule, notifyByEmail };
  return buildDcaDsl(form, feesMethod ?? undefined) === yaml ? form : null;
}

/**
 * The Limit order rule as DSL YAML: sell `amount` of `fromToken` for
 * `toToken` when `trigger` (a `price_crossed`) fires, until `expiresAt` when
 * set. Never throws on an unfinished draft: `priceCrossedTriggerMap` prints
 * an unfinished level as `0`, which the engine and {@link parseLimitDsl}
 * both refuse.
 */
export function buildLimitDsl(form: LimitForm, feesMethod?: FeesMethod): string {
  const notify = form.notifyByEmail ? [emailNotifyAction(FORM_NOTIFY_MESSAGES.limit)] : [];
  const global = feesMethod ? { fees_method: { type: feesMethod.type, token: feesMethod.token } } : undefined;
  return printRuleDocument(
    form.ruleName,
    {
      trigger: priceCrossedTriggerMap(form.trigger),
      actions: [exchangeAction(tokenAmountOrShareText(form.amount, form.fromToken), form.toToken), ...notify],
      ...(form.expiresAt === "" ? {} : { expiry: normalisedInstant(form.expiresAt) }),
    },
    global,
  );
}

/**
 * Parses a Limit order rule from its YAML: one rule, a `price_crossed`
 * trigger {@link parsePriceCrossedTrigger} accepts, exactly one `exchange`
 * with a literal amount, an optional `expiry:`, the optional email, and no
 * other rule field; then only if {@link buildLimitDsl} reproduces the text
 * byte for byte. That compare declines a `start:`, which the builder never
 * prints. `watchedTokenFollows` is `false`: a committed trigger never follows
 * a later trade edit.
 */
export function parseLimitDsl(yaml: string): LimitForm | null {
  const feesMethod = readFeesMethod(yaml);
  const document = splitDocument(yaml);
  if (document === null || document.rules.length !== 1) return null;
  const lines = singleRuleDocument(document.rules[0]).split("\n");
  const ruleName = parseSingleRuleName(lines);
  if (ruleName === null) return null;
  const split = lines.findIndex((l) => /^\s*actions:\s*$/.test(l));
  if (split === -1) return null;
  const trigger = parsePriceCrossedTrigger(lines.slice(0, split));
  if (trigger === null) return null;
  // The actions, then the rule's own `expiry:` bound, with the form's email
  // notify read off first.
  const { lines: tailLines, notifyByEmail } = actionLinesWithoutNotify(lines.slice(split + 1));
  const action = parseExchangeAction(tailLines);
  if (!action || action.amountUnit === "percent") return null;
  const expiry = tailLines.map((l) => l.match(/^ {4}expiry:\s*"([^"]*)"\s*$/)).find((m) => m);

  const form: LimitForm = {
    ruleName,
    trigger,
    watchedTokenFollows: false,
    amount: action.amount,
    fromToken: action.amountUnit,
    toToken: action.out,
    expiresAt: expiry ? expiry[1] : "",
    notifyByEmail,
  };
  return buildLimitDsl(form, feesMethod ?? undefined) === yaml ? form : null;
}
