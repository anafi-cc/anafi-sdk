import { parseTokenAmountOrShareText, parseValueRangeText, tokenAmountOrShareText, valueRangeText } from "./dsl";
import {
  DCA_QUOTE_TOKEN,
  ROUTING_TOKENS,
  triggerValueIsFromToken,
  type DcaCadence,
  type DcaForm,
  type RoutingToken,
  type SwapForm,
  type SwapTrigger,
} from "./types";

/**
 * The Swap and DCA rules as DSL YAML — the two forms built around the DSL's
 * `exchange` action (`core/dsl/examples/05_exchange.yaml`), which the engine
 * lowers to a real router swap (`core/engine/src/redeem/resolve.rs`'s
 * `resolve_swap`: an exact-amount `approve` plus the Uniswap SwapRouter02
 * call, settled atomically in one redeem).
 *
 * Same contract as `dsl.ts`'s Routing pair, stated once there and honoured
 * here: each builder emits one fixed spelling, each reader accepts exactly
 * what its builder emits (hand-rolled line reader, no YAML dependency), and a
 * document is only read at all if its builder reproduces it byte for byte —
 * the re-emission check at the end of each parse, which is what keeps a field
 * these readers never thought to look at (`enabled:`, `expiry:`, a `from:`
 * filter) from hiding in a document that then reads back as though the field
 * were absent. The same compatibility warning carries over too: the emitted
 * bytes are what committed rules are recognised by, so a formatting change is
 * a migration, not a tidy-up.
 */

/** The one exchange action, `in` quoted (it carries spaces), `out` bare —
 * the example file's own spelling. */
function exchangeActionLines(inText: string, out: RoutingToken): string[] {
  return [`      - type: exchange`, `        in: "${inText}"`, `        out: ${out}`];
}

/** `symbol` as the closed token vocabulary, or `null` — the readers' guard
 * against adopting a symbol the engine's parser would refuse. */
function asRoutingToken(symbol: string): RoutingToken | null {
  return (ROUTING_TOKENS as readonly string[]).includes(symbol) ? (symbol as RoutingToken) : null;
}

/**
 * The Swap rule as DSL YAML: sell `amount` of `fromToken` for `toToken` when
 * `trigger` fires.
 *
 * The trigger is one of the Routing conditions — emitted as the identical
 * `incoming_tx` shape, ranges spelled by the shared {@link valueRangeText} —
 * or a one-shot `at_fixed_time`. For the value-carrying conditions the
 * watched asset is `fromToken` itself: what arrives is what is sold, which is
 * the one reading a form with no separate watched-token control can honestly
 * emit.
 *
 * The `"percent"` unit survives only under those value-carrying conditions
 * (see {@link triggerValueIsFromToken}); under `atTime` and `anyTx` the
 * emitted amount is the literal `"<n> <FROM>"` whatever `amountUnit` says —
 * an override, not a validation error, mirroring how `buildRoutingDsl`
 * overrides the watched token under `anyTx`. The reason is that neither
 * trigger gives a share a single asset to be a share *of*: `atTime` carries
 * no `trigger.value` at all, and `anyTx`'s carries whichever token happened
 * to arrive, which this form has nowhere to put — `fromToken` is one fixed
 * symbol, chosen before the fire. So there is no honest share to emit under
 * either, and the unit falls back to the sold token.
 */
export function buildSwapDsl(form: SwapForm): string {
  const trigger =
    form.trigger.kind === "atTime"
      ? [`      type: at_fixed_time`, `      timestamps: ["${form.trigger.timestamp}"]`]
      : form.trigger.kind === "anyTx"
        ? // No `value:` line — the same value-less shape `buildRoutingDsl`
          // documents. An `incoming_tx` names its token inside `value:`, so
          // dropping the range drops the token filter along with the amount
          // filter: the rule fires on every token the chain carries, not just
          // its native coin. Each of those fires sells the literal
          // `<amount> <fromToken>` emitted below, so a wallet taking arrivals
          // in several assets swaps that same fixed amount on each one —
          // materially more often than a rule watching one token.
          [`      type: incoming_tx`]
        : [`      type: incoming_tx`, `      value: "${valueRangeText(form.trigger, form.fromToken)}"`];
  const unit = form.amountUnit === "percent" && triggerValueIsFromToken(form.trigger) ? "percent" : form.fromToken;
  return [`rules:`, `  ${form.ruleName}:`, `    trigger:`, ...trigger, `    actions:`, ...exchangeActionLines(tokenAmountOrShareText(form.amount, unit), form.toToken), ``].join(
    "\n",
  );
}

/** The one rule name, at the two-space indent every builder here and in
 * `dsl.ts` emits it at — or `null` for any other document shape. */
function parseSingleRuleName(lines: string[]): string | null {
  const ruleNames = lines.map((l) => l.match(/^ {2}(\w+):\s*$/)).filter((m): m is RegExpMatchArray => m !== null);
  return ruleNames.length === 1 ? ruleNames[0][1] : null;
}

/** The trigger half of a Swap document: the {@link SwapTrigger} plus, for the
 * value-carrying conditions, the token the range names — `null` for the two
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

/** The action half of both documents here: exactly one action, and it is an
 * `exchange` whose `in` is an amount {@link parseTokenAmountOrShareText} can
 * read and whose `out` is a known symbol. */
function parseExchangeAction(actionLines: string[]): { amount: string; amountUnit: RoutingToken | "percent"; out: RoutingToken } | null {
  if (actionLines.filter((l) => /^\s*-\s*type:\s*/.test(l)).length !== 1) return null;
  if (!actionLines.some((l) => /^\s*-\s*type:\s*exchange\s*$/.test(l))) return null;
  const inText = actionLines.map((l) => l.match(/^\s*in:\s*"([^"]*)"\s*$/)).find((m) => m);
  const outText = actionLines.map((l) => l.match(/^\s*out:\s*(\w+)\s*$/)).find((m) => m);
  if (!inText || !outText) return null;
  const inValue = parseTokenAmountOrShareText(inText[1]);
  const out = asRoutingToken(outText[1]);
  if (!inValue || !out) return null;
  return { ...inValue, out };
}

/**
 * Read a Swap rule back out of its YAML — the inverse of {@link buildSwapDsl},
 * under the same contract as `parseRoutingDsl`: `null` means "not a document
 * this form can represent", a real answer the caller renders as read-only
 * text rather than a failure.
 *
 * The sold token is read off whichever half of the document names it: the
 * `in:` amount for a literal, the trigger's own range for a percent share
 * (whose spelling names no token — it inherits the trigger's). A literal
 * whose token differs from the trigger's range cannot survive the re-emission
 * check, so "watched = sold" is enforced without a rule of its own; a percent
 * under a trigger that names no token (`anyTx`, `atTime`) has no sold token
 * to read and is declined the same way the builder refuses to emit it.
 *
 * No `native` parameter, unlike `parseRoutingDsl`: every form this reader can
 * return names its sold token explicitly, so nativeness never decides a
 * reading. Whether the named tokens are *offered* on the executing chain is
 * the caller's question (the webapp checks its picker vocabulary before
 * seeding), not this document's.
 */
export function parseSwapDsl(yaml: string): SwapForm | null {
  const lines = yaml.split("\n");
  const ruleName = parseSingleRuleName(lines);
  if (ruleName === null) return null;
  const split = lines.findIndex((l) => /^\s*actions:\s*$/.test(l));
  if (split === -1) return null;

  const trigger = parseSwapTrigger(lines.slice(0, split));
  const action = parseExchangeAction(lines.slice(split + 1));
  if (!trigger || !action) return null;

  const fromToken = action.amountUnit === "percent" ? trigger.token : action.amountUnit;
  if (fromToken === null) return null;
  const form: SwapForm = {
    ruleName,
    fromToken,
    toToken: action.out,
    amount: action.amount,
    amountUnit: action.amountUnit === "percent" ? "percent" : "fromToken",
    trigger: trigger.trigger,
  };
  return buildSwapDsl(form) === yaml ? form : null;
}

/** The weekday tags `calendar.day_of_week` accepts, in en-US order — exactly
 * what `Intl`'s short en-US weekday lowercases to. */
const DCA_WEEKDAY_TAGS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

/**
 * The calendar half of a DCA schedule — {@link DcaForm.startAt}'s wall-clock
 * reading in {@link DcaForm.timezone}: the weekday tag, the day of month and
 * the `HH:MM`. `null` while the form does not yet name a readable instant
 * (unpicked or unparseable start, unknown timezone) — the *draft* answer, not
 * an error, exactly as the old enumerated-instant helper answered.
 *
 * Read through `Intl.DateTimeFormat` rather than the `Date` getters, so the
 * reading is in the form's own timezone wherever the code runs — which is what
 * lets a document drafted in Berlin re-emit byte-identically in New York.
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

/** How this builder spells "every day": the full week, Monday-first, in the
 * example file's own list style. The DSL refuses a `calendar` with *no* day
 * list ("calendar requires at least one of day_of_month or day_of_week",
 * `core/dsl/src/build.rs`), so daily cannot be spelled by omission. */
const DCA_DAILY_DAY_LINE = `      day_of_week: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]`;

/** The trigger block for one cadence — `periodic` for hourly, `calendar` for
 * the rest, with the day filter and `time_of_day` read off the first
 * execution's own wall clock. Empty values stand in while the schedule is not
 * yet readable, so a half-written draft still previews (commit is gated by the
 * card's incomplete check, not here). */
function dcaTriggerLines(form: DcaForm): string[] {
  if (form.cadence === "hourly") return [`      type: periodic`, `      interval_seconds: 3600`];
  const parts = dcaScheduleParts(form);
  const dayLine =
    form.cadence === "weekly"
      ? [`      day_of_week: ["${parts?.weekday ?? ""}"]`]
      : form.cadence === "monthly"
        ? [`      day_of_month: [${parts?.dayOfMonth ?? ""}]`]
        : [DCA_DAILY_DAY_LINE];
  return [`      type: calendar`, ...dayLine, `      time_of_day: "${parts?.timeOfDay ?? ""}"`, `      timezone: "${form.timezone}"`];
}

/** `at`'s instant re-spelled through `toISOString()` — normalised UTC whatever
 * spelling it arrived in, which is what makes the re-emission check a test of
 * meaning rather than of formatting — or `""` while unreadable. */
function normalisedInstant(at: string): string {
  const ms = Date.parse(at);
  return Number.isNaN(ms) ? "" : new Date(ms).toISOString();
}

/**
 * The DCA rule as DSL YAML: trade `amount` against {@link DCA_QUOTE_TOKEN} on
 * {@link DcaForm.cadence} — spending it when buying `token`, receiving it when
 * selling — from `start:` until `expiry:`, or until revoked when no end is
 * set.
 *
 * The schedule rides the engine's own recurring triggers. The three calendar
 * cadences anchor on the first execution's wall clock in the form's timezone
 * (`time_of_day`, plus the weekday or day of month), and the rule-level
 * `start:` is what defers the first fire to the chosen instant — a weekly rule
 * picked to start next month would otherwise fire this week. Hourly is
 * `periodic`: the engine's grid owns the minute (`PERIODIC_ANCHOR + k·3600`,
 * `core/engine/src/triggers/time_periodic.rs`), so the chosen minute only
 * gates the first boundary, through the same `start:`.
 *
 * A rule committed by an *earlier* build of this form is an `at_fixed_time`
 * list of enumerated instants, which {@link parseDcaDsl} no longer reads — the
 * card falls back to its "not one this form can show" note, and the DSL editor
 * still shows the text. A monthly rule anchored on day 29–31 skips the months
 * with no such day: the engine's day filter matches, never clamps.
 *
 * The amount is always a literal in the spent token's units: neither a
 * calendar nor a periodic fire has a `trigger.value` for a share to be a
 * share of.
 */
export function buildDcaDsl(form: DcaForm): string {
  const spent = form.side === "buy" ? DCA_QUOTE_TOKEN : form.token;
  const bought = form.side === "buy" ? form.token : DCA_QUOTE_TOKEN;
  return [
    `rules:`,
    `  ${form.ruleName}:`,
    `    trigger:`,
    ...dcaTriggerLines(form),
    `    actions:`,
    ...exchangeActionLines(tokenAmountOrShareText(form.amount, spent), bought),
    `    start: "${normalisedInstant(form.startAt)}"`,
    ...(form.expiresAt === "" ? [] : [`    expiry: "${normalisedInstant(form.expiresAt)}"`]),
    ``,
  ].join("\n");
}

/**
 * Read a DCA rule back out of its YAML — the inverse of {@link buildDcaDsl},
 * under the same `null`-means-unrepresentable contract as the readers above.
 *
 * The cadence is the trigger's shape: `periodic` at 3600 is hourly; `calendar`
 * with the full seven-day list ({@link DCA_DAILY_DAY_LINE}) is daily, with any
 * other `day_of_week` list weekly, with a `day_of_month` list monthly. A
 * dayless calendar is not read — the DSL itself refuses one, so this builder
 * never emitted it. `startAt` is the `start:` bound, `expiresAt` the
 * `expiry:` one (absent means no end), and the timezone rides back verbatim.
 * The re-emission check then re-derives the calendar fields from that start in
 * that timezone, so a hand-edited `time_of_day` that disagrees with `start:`
 * fails the byte compare — coherence enforced without a rule of its own.
 *
 * The direction is read off which side is the quote token: spent means `buy`,
 * received means `sell`. Declined without a reading: a `periodic` interval
 * other than 3600 (the form's one periodic cadence), an `at_fixed_time` list
 * (an earlier build of this form emitted those — see {@link buildDcaDsl}), a
 * calendar rule carrying both day filters, a pair with the quote token on
 * neither side (a swap, not a DCA — the Swap form's territory) or on both
 * (names no pool; the engine refuses it), and a percent amount (no
 * `trigger.value` to be a share of).
 */
export function parseDcaDsl(yaml: string): DcaForm | null {
  const lines = yaml.split("\n");
  const ruleName = parseSingleRuleName(lines);
  if (ruleName === null) return null;
  const split = lines.findIndex((l) => /^\s*actions:\s*$/.test(l));
  if (split === -1) return null;
  const triggerLines = lines.slice(0, split);
  const tailLines = lines.slice(split + 1);

  let cadence: DcaCadence;
  let timezone = "";
  if (triggerLines.some((l) => /^\s*type:\s*periodic\s*$/.test(l))) {
    if (!triggerLines.some((l) => /^\s*interval_seconds:\s*3600\s*$/.test(l))) return null;
    cadence = "hourly";
  } else if (triggerLines.some((l) => /^\s*type:\s*calendar\s*$/.test(l))) {
    const tz = triggerLines.map((l) => l.match(/^\s*timezone:\s*"([^"]*)"\s*$/)).find((m) => m);
    if (!tz) return null;
    timezone = tz[1];
    const daily = triggerLines.includes(DCA_DAILY_DAY_LINE);
    const weekly = !daily && triggerLines.some((l) => /^\s*day_of_week:/.test(l));
    const monthly = triggerLines.some((l) => /^\s*day_of_month:/.test(l));
    if ((weekly || daily) && monthly) return null;
    // A calendar with no day list at all is not this builder's (the DSL
    // refuses one); the re-emission check would decline it anyway, but the
    // explicit gate keeps the cadence honest rather than defaulting.
    if (!daily && !weekly && !monthly) return null;
    cadence = daily ? "daily" : weekly ? "weekly" : "monthly";
  } else {
    return null;
  }

  // The two lifecycle bounds, at the rule-level indent the builder emits them
  // at. No `start:` is no reading: every document this builder emits carries
  // one, and a schedule with no chosen first execution is not one this form
  // can show.
  const start = tailLines.map((l) => l.match(/^ {4}start:\s*"([^"]*)"\s*$/)).find((m) => m);
  if (!start) return null;
  const expiry = tailLines.map((l) => l.match(/^ {4}expiry:\s*"([^"]*)"\s*$/)).find((m) => m);

  const action = parseExchangeAction(tailLines);
  if (!action || action.amountUnit === "percent") return null;
  const spent = action.amountUnit;
  const side = spent === DCA_QUOTE_TOKEN ? "buy" : action.out === DCA_QUOTE_TOKEN ? "sell" : null;
  if (side === null) return null;
  const token = side === "buy" ? action.out : spent;
  if (token === DCA_QUOTE_TOKEN) return null;

  const form: DcaForm = {
    ruleName,
    side,
    token,
    amount: action.amount,
    cadence,
    startAt: start[1],
    timezone,
    expiresAt: expiry ? expiry[1] : "",
  };
  return buildDcaDsl(form) === yaml ? form : null;
}
