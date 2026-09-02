import { parseTokenAmountOrShareText, parseValueRangeText, tokenAmountOrShareText, valueRangeText } from "./dsl";
import {
  DCA_INTERVALS_SECONDS,
  DCA_MAX_ROUNDS,
  DCA_MIN_ROUNDS,
  DCA_QUOTE_TOKEN,
  ROUTING_TOKENS,
  triggerValueIsFromToken,
  type DcaForm,
  type RoutingToken,
  type SwapForm,
  type SwapTrigger,
} from "./types";

/**
 * The Swap and DCA rules as DSL YAML — the two forms built around the DSL's
 * `exchange` action (`core/dsl/examples/08_exchange.yaml`), which the engine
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

/**
 * The round count a schedule actually runs for: the typed
 * {@link DcaForm.rounds} when the user set an end, and {@link DCA_MAX_ROUNDS}
 * when they did not.
 *
 * One place answers this so the emitted document, the planned-cost figure, the
 * summary and the caveats table cannot disagree about how long a run with no
 * chosen end lasts.
 */
export function dcaEffectiveRounds(form: DcaForm): string {
  return form.boundedRounds ? form.rounds : String(DCA_MAX_ROUNDS);
}

/**
 * The instants a DCA fires at — `startAt`, then one every `intervalSeconds`,
 * {@link DcaForm.rounds} of them — or `null` when the form does not yet
 * describe a finite list: an unpicked or unparseable start, a spacing outside
 * {@link DCA_INTERVALS_SECONDS}, or a round count that is not a whole number
 * within [{@link DCA_MIN_ROUNDS}, {@link DCA_MAX_ROUNDS}].
 *
 * `null` is the *draft* answer, not an error: the card renders an incomplete
 * form long before it is committable, and {@link buildDcaDsl} shows the
 * half-written document rather than refusing to produce one.
 *
 * Each instant is re-spelled through `toISOString()` rather than concatenated,
 * so the emitted list is normalised UTC whatever spelling `startAt` arrived
 * in — which is what makes {@link parseDcaDsl}'s re-emission check a test of
 * meaning rather than of formatting.
 */
export function dcaInstants(form: DcaForm): string[] | null {
  const startMs = Date.parse(form.startAt);
  if (Number.isNaN(startMs)) return null;
  if (!(DCA_INTERVALS_SECONDS as readonly number[]).includes(form.intervalSeconds)) return null;
  // The typed shape, not `Number(...)`: `"3e1"`, `" 30"` and `"30."` all
  // coerce to a number and none of them is a round count this form emitted.
  const roundsText = dcaEffectiveRounds(form);
  if (!/^\d+$/.test(roundsText)) return null;
  const rounds = Number(roundsText);
  if (rounds < DCA_MIN_ROUNDS || rounds > DCA_MAX_ROUNDS) return null;
  return Array.from({ length: rounds }, (_, k) => new Date(startMs + k * form.intervalSeconds * 1000).toISOString());
}

/**
 * The DCA rule as DSL YAML: trade `amount` against {@link DCA_QUOTE_TOKEN}
 * at each of {@link dcaInstants}' instants — spending it when buying `token`,
 * receiving it when selling.
 *
 * **`at_fixed_time`, not `periodic`.** A recurring trade is the `periodic`
 * trigger's own shape, but that trigger cannot carry a chosen first
 * execution, which every rule this builder emits has: `periodic` takes
 * `interval_seconds` and nothing else, and fires on the absolute grid
 * `PERIODIC_ANCHOR + k·N` anchored at a fixed deployment origin —
 * "never at instance lifecycle, so no enable/disable/edit moves a boundary"
 * (`core/engine/src/triggers/time_periodic.rs`). A daily rule therefore fires
 * at 02:00 UTC because that is where the grid falls, not because anyone chose
 * it, and there is no field that would move it. The rule lifecycle offers no
 * way back either: it carries `enabled`, `start` and `expiry`
 * (`core/dsl/examples/11_lifecycle.yaml`), and both bounds only gate which
 * grid boundaries fire — `expiry` ends a schedule early, `start` defers its
 * first fire to a later boundary, and neither moves the boundary itself. This
 * builder emits no rule-level `start` today.
 *
 * Writing the instants out is the one encoding that expresses both halves of
 * what the form now asks for, and it is ordinary DSL the engine executes
 * today (`at_fixed_time` — "fire once at each listed absolute instant").
 *
 * **What it costs.** The list is finite, so this form can no longer emit a DCA
 * that runs until revoked; {@link DcaForm.rounds} is required for that reason,
 * and {@link DCA_MAX_ROUNDS} bounds the document's size. A rule committed by
 * an *earlier* build of this form is a `periodic` document, which
 * {@link parseDcaDsl} no longer reads — the card falls back to its
 * "not one this form can show" note, and the Manual tab still shows the text.
 *
 * The amount is always a literal in the spent token's units: an `at_fixed_time`
 * fire has no `trigger.value` for a share to be a share of, exactly as a
 * `periodic` one had none.
 */
export function buildDcaDsl(form: DcaForm): string {
  const spent = form.side === "buy" ? DCA_QUOTE_TOKEN : form.token;
  const bought = form.side === "buy" ? form.token : DCA_QUOTE_TOKEN;
  // A block sequence, where `buildSwapDsl`'s one-shot writes a flow one. Both
  // are the same YAML, and the difference is deliberate: it is what keeps a
  // one-instant Swap document and a DCA document distinguishable by shape, so
  // neither reader can adopt the other's rule (each re-emits and compares, and
  // a flow list never reproduces a block one). It also keeps the card's DSL
  // preview readable at 30 instants, which one long line would not be.
  const instants = dcaInstants(form) ?? [];
  return [
    `rules:`,
    `  ${form.ruleName}:`,
    `    trigger:`,
    `      type: at_fixed_time`,
    `      timestamps:`,
    ...instants.map((t) => `        - "${t}"`),
    `    actions:`,
    ...exchangeActionLines(tokenAmountOrShareText(form.amount, spent), bought),
    ``,
  ].join("\n");
}

/**
 * Read a DCA rule back out of its YAML — the inverse of {@link buildDcaDsl},
 * under the same `null`-means-unrepresentable contract as the readers above.
 *
 * The schedule is recovered from the list itself: the first instant is the
 * chosen start, the count is the round count, and the gap between the first
 * two is the cadence — which is why {@link DCA_MIN_ROUNDS} is two. A
 * one-instant list names no gap, so no reading of it could be checked.
 *
 * The direction is read off which side is the quote token: spent means `buy`,
 * received means `sell`. Declined without a reading: a `periodic` document (an
 * earlier build of this form emitted those — see {@link buildDcaDsl}), an
 * unevenly spaced list, a spacing outside {@link DCA_INTERVALS_SECONDS} (the
 * form has chips, not a number field), a list longer than
 * {@link DCA_MAX_ROUNDS}, a pair with the quote token on neither side (a swap,
 * not a DCA — the Swap form's territory) or on both (names no pool; the engine
 * refuses it), and a percent amount (an `at_fixed_time` fire carries no
 * `trigger.value` for a share to be a share of).
 */
export function parseDcaDsl(yaml: string): DcaForm | null {
  const lines = yaml.split("\n");
  const ruleName = parseSingleRuleName(lines);
  if (ruleName === null) return null;
  const split = lines.findIndex((l) => /^\s*actions:\s*$/.test(l));
  if (split === -1) return null;
  const triggerLines = lines.slice(0, split);

  if (!triggerLines.some((l) => /^\s*type:\s*at_fixed_time\s*$/.test(l))) return null;
  // The block-sequence header this builder emits. A flow list (`buildSwapDsl`'s
  // spelling) leaves this unmatched and is declined here rather than at the
  // re-emission check, so a Swap one-shot never reaches the arithmetic below.
  if (!triggerLines.some((l) => /^\s*timestamps:\s*$/.test(l))) return null;
  const instants = triggerLines
    .map((l) => l.match(/^\s*-\s*"([^"]*)"\s*$/))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map((m) => m[1]);
  if (instants.length < DCA_MIN_ROUNDS || instants.length > DCA_MAX_ROUNDS) return null;

  const ms = instants.map((t) => Date.parse(t));
  if (ms.some((t) => Number.isNaN(t))) return null;
  const intervalSeconds = (ms[1] - ms[0]) / 1000;
  if (!(DCA_INTERVALS_SECONDS as readonly number[]).includes(intervalSeconds)) return null;
  // Evenness is checked here as well as by the re-emission below, to avoid
  // rendering a 27 KiB string just to discover the second instant disagreed
  // with the third.
  if (ms.some((t, k) => k > 0 && t - ms[k - 1] !== intervalSeconds * 1000)) return null;

  const action = parseExchangeAction(lines.slice(split + 1));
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
    intervalSeconds,
    startAt: instants[0],
    // A document of exactly `DCA_MAX_ROUNDS` instants is what *both* readings
    // emit — an unbounded run, and a bounded one whose count happens to be the
    // maximum — so the two are indistinguishable in the bytes and the reader
    // has to pick one. It picks unbounded, which is the form's own default and
    // the one that leaves the typed field empty rather than pre-filled with a
    // number the user never entered. Either reading re-emits identically, so
    // the round-trip check below is unaffected.
    boundedRounds: instants.length !== DCA_MAX_ROUNDS,
    rounds: instants.length === DCA_MAX_ROUNDS ? "" : String(instants.length),
  };
  return buildDcaDsl(form) === yaml ? form : null;
}
