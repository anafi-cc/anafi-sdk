import { DslNumberText, type DslMap } from "./normalLayout";
import { PRICE_TRIGGER_OFFERED_COOLDOWN_SECONDS, PRICE_TRIGGER_OFFERED_HOLD_SECONDS, ROUTING_TOKENS, type PriceTrigger, type RoutingToken } from "./types";

/**
 * The DSL's `price_crossed` trigger (`core/dsl/docs/dsl_spec.schema`) as a
 * builder and a reader, under the contract of `dsl.ts`: the builder prints
 * through the normal layout, and the reader is a line reader over normal text.
 *
 * The level prints as a plain number scalar, so the engine reads it through
 * `serde_yaml` as an i64 or an f64 and prints it back with ryu's shortest
 * text (`core/dsl/src/build.rs`'s `as_text`). {@link isPriceUsdText} admits
 * only the texts that survive that trip unchanged: ryu prints exponent text
 * outside `1e-5 <= |v| < 1e16`, which the DSL's number grammar refuses, and
 * an f64 keeps every decimal of at most 15 significant digits. So the level
 * the engine prices is the level the form shows, and a document reads back
 * byte for byte.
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
 * The `price_crossed` trigger map of `trigger`, its keys in the order `type`,
 * `token`, `direction`, `price_usd`, `hold_seconds`, `cooldown_seconds`.
 *
 * A level {@link isPriceUsdText} refuses prints as `0`, which the engine
 * refuses at staging: the builder throws on no draft, however unfinished.
 */
export function priceCrossedTriggerMap(trigger: PriceTrigger): DslMap {
  return {
    type: "price_crossed",
    token: trigger.token,
    direction: trigger.direction,
    price_usd: new DslNumberText(isPriceUsdText(trigger.priceUsd) ? trigger.priceUsd : "0"),
    hold_seconds: trigger.holdSeconds,
    cooldown_seconds: trigger.cooldownSeconds,
  };
}

/** The keys of a `price_crossed` map, in the order {@link priceCrossedTriggerMap} prints them. */
const PRICE_CROSSED_KEYS = ["type", "token", "direction", "price_usd", "hold_seconds", "cooldown_seconds"];

/** `text` as a count of seconds out of `offered`, or `null`: a decimal
 * integer written as `String` prints it, and one of the offered values. */
function parseOfferedSeconds(text: string, offered: readonly number[]): number | null {
  const seconds = Number(text);
  return /^\d+$/.test(text) && String(seconds) === text && offered.includes(seconds) ? seconds : null;
}

/**
 * Reads a `price_crossed` trigger from the lines of a rule up to its
 * `actions:` line, or returns `null`.
 *
 * The lines after `trigger:` must be exactly the keys
 * {@link priceCrossedTriggerMap} prints, in its order: `token` a
 * {@link ROUTING_TOKENS} symbol, plain or double-quoted; `direction` `above`
 * or `below`; `price_usd` a plain level {@link isPriceUsdText} accepts;
 * `hold_seconds` one of {@link PRICE_TRIGGER_OFFERED_HOLD_SECONDS}; and
 * `cooldown_seconds` one of {@link PRICE_TRIGGER_OFFERED_COOLDOWN_SECONDS}.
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
  if ([...fields.keys()].join(",") !== PRICE_CROSSED_KEYS.join(",") || fields.get("type") !== "price_crossed") return null;
  const tokenText = fields.get("token")!.match(/^(?:"([^"]*)"|([A-Za-z_]\w*))$/);
  const symbol = tokenText ? (tokenText[1] ?? tokenText[2]) : "";
  const token = (ROUTING_TOKENS as readonly string[]).includes(symbol) ? (symbol as RoutingToken) : null;
  const direction = fields.get("direction");
  const priceUsd = fields.get("price_usd")!;
  const holdSeconds = parseOfferedSeconds(fields.get("hold_seconds")!, PRICE_TRIGGER_OFFERED_HOLD_SECONDS);
  const cooldownSeconds = parseOfferedSeconds(fields.get("cooldown_seconds")!, PRICE_TRIGGER_OFFERED_COOLDOWN_SECONDS);
  if (token === null || (direction !== "above" && direction !== "below") || !isPriceUsdText(priceUsd) || holdSeconds === null || cooldownSeconds === null) return null;
  return { token, direction, priceUsd, holdSeconds, cooldownSeconds };
}
