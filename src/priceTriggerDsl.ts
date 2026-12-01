import { DslNumberText, type DslMap } from "./normalLayout";
import { ROUTING_TOKENS, type PriceTrigger, type RoutingToken } from "./types";

/**
 * The DSL's `price_crossed` trigger as a
 * builder and a reader, under the contract of `dsl.ts`: the builder prints
 * through the normal layout, and the reader is a line reader over normal text.
 *
 * {@link isPriceUsdText}'s bounds admit only levels the DSL reads back as
 * their own text, so a document carries its level byte for byte. A unit test
 * of the Rust DSL pins both ends.
 */

/** The level's decimal grammar: no sign, no leading zero, up to 8 decimals. */
const PRICE_USD_GRAMMAR = /^(0|[1-9]\d*)(?:\.(\d{1,8}))?$/;

/** The most significant digits a level may carry and still round-trip through an f64. */
const PRICE_USD_MAX_SIGNIFICANT_DIGITS = 15;

/** The smallest level, a hundredth of a cent, in units of 1e-8 dollars. */
const PRICE_USD_MIN_E8 = 10_000n;

/** The bound every level stays below, a trillion dollars, in units of 1e-8 dollars. */
const PRICE_USD_BOUND_E8 = 1_000_000_000_000n * 100_000_000n;

/**
 * `text`, a level as someone types it, in the form {@link isPriceUsdText}
 * reads: trimmed, its whole part without leading zeros ("007" is 7), its
 * fraction without trailing zeros ("2500.50" is 2500.5, "2500." is 2500),
 * and its commas dropped only where they can only be thousands separators:
 * groups of three digits after each comma, and either a point after them
 * ("2,500.50", and "2,500." is 2500) or two commas or more ("1,250,000"). A
 * single comma before three digits ("1,250") is a decimal comma in many
 * countries, so that text, and any other, comes back trimmed for the check to
 * refuse. A builder prints this form, so a level typed either way signs the
 * same rule.
 */
export function priceUsdCanonicalText(text: string): string {
  const typed = text.trim();
  const grouping = /^\d{1,3}(?:,\d{3})+(\.\d*)?$/.exec(typed);
  const unambiguous = grouping !== null && (grouping[1] !== undefined || (typed.match(/,/g) ?? []).length > 1);
  const grouped = unambiguous ? typed.replace(/,/g, "") : typed;
  const match = /^(\d+)(?:\.(\d*))?$/.exec(grouped);
  if (!match) return typed;
  const whole = match[1].replace(/^0+(?=\d)/, "");
  const fraction = (match[2] ?? "").replace(/0+$/, "");
  return fraction === "" ? whole : `${whole}.${fraction}`;
}

/**
 * Whether `text` is a level a price trigger may carry: a decimal of
 * `^(0|[1-9]\d*)(\.\d{1,8})?$` with no trailing zero in its fraction, at most
 * 15 significant digits, and a value from 0.0001 up to, but not including,
 * 1,000,000,000,000.
 */
export function isPriceUsdText(text: string): boolean {
  const match = PRICE_USD_GRAMMAR.exec(text);
  if (!match) return false;
  const [, whole, fraction = ""] = match;
  if (fraction.endsWith("0")) return false;
  if ((whole + fraction).replace(/^0+/, "").length > PRICE_USD_MAX_SIGNIFICANT_DIGITS) return false;
  const valueE8 = BigInt(whole) * 100_000_000n + BigInt(fraction.padEnd(8, "0"));
  return valueE8 >= PRICE_USD_MIN_E8 && valueE8 < PRICE_USD_BOUND_E8;
}

/**
 * The `price_crossed` trigger map of `trigger`. Never throws: a level
 * {@link isPriceUsdText} refuses prints as `0`, which that check also refuses.
 */
export function priceCrossedTriggerMap(trigger: PriceTrigger): DslMap {
  return {
    type: "price_crossed",
    token: trigger.token,
    direction: trigger.direction,
    price_usd: new DslNumberText(
      isPriceUsdText(priceUsdCanonicalText(trigger.priceUsd)) ? priceUsdCanonicalText(trigger.priceUsd) : "0",
    ),
    hold_seconds: trigger.holdSeconds,
    cooldown_seconds: trigger.cooldownSeconds,
  };
}

/** The keys of a `price_crossed` map, in the order {@link priceCrossedTriggerMap} prints them. */
const PRICE_CROSSED_KEYS = ["type", "token", "direction", "price_usd", "hold_seconds", "cooldown_seconds"];

/** `text` as a whole count of seconds, or `null`: a decimal integer written
 * as `String` prints it, no larger than a number holds exactly. The DSL takes
 * any natural number here, and the engine any it can hold. */
function parseWholeSeconds(text: string): number | null {
  const seconds = Number(text);
  return /^\d+$/.test(text) && String(seconds) === text && Number.isSafeInteger(seconds) ? seconds : null;
}

/**
 * Reads a `price_crossed` trigger from the lines of a rule up to its
 * `actions:` line, or returns `null`.
 *
 * The lines after `trigger:` must be exactly the keys
 * {@link priceCrossedTriggerMap} prints, in its order: `token` a
 * {@link ROUTING_TOKENS} symbol, plain or double-quoted; `direction` a
 * `PriceDirection`; `price_usd` a plain level {@link isPriceUsdText} accepts;
 * `hold_seconds` and `cooldown_seconds` whole numbers of seconds.
 */
export function parsePriceCrossedTrigger(triggerLines: readonly string[]): PriceTrigger | null {
  const at = triggerLines.findIndex((line) => /^\s*trigger:\s*$/.test(line));
  if (at === -1) return null;
  const fields = new Map<string, string>();
  for (const line of triggerLines.slice(at + 1)) {
    const field = line.match(/^\s+(\w+):\s*(.*?)\s*$/);
    if (!field || fields.has(field[1])) return null;
    fields.set(field[1], field[2]);
  }
  if ([...fields.keys()].join(",") !== PRICE_CROSSED_KEYS.join(",") || fields.get("type") !== "price_crossed")
    return null;
  const tokenText = fields.get("token")!.match(/^(?:"([^"]*)"|([A-Za-z_]\w*))$/);
  const symbol = tokenText ? (tokenText[1] ?? tokenText[2]) : "";
  const token = (ROUTING_TOKENS as readonly string[]).includes(symbol) ? (symbol as RoutingToken) : null;
  const direction = fields.get("direction");
  const priceUsd = fields.get("price_usd")!;
  const holdSeconds = parseWholeSeconds(fields.get("hold_seconds")!);
  const cooldownSeconds = parseWholeSeconds(fields.get("cooldown_seconds")!);
  if (
    token === null ||
    (direction !== "above" && direction !== "below") ||
    !isPriceUsdText(priceUsd) ||
    holdSeconds === null ||
    cooldownSeconds === null
  )
    return null;
  return { token, direction, priceUsd, holdSeconds, cooldownSeconds };
}
