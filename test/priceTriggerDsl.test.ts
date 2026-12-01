import { describe, expect, it } from "vitest";
import { normalizeDocument, printRuleDocument } from "../src";
import {
  isPriceUsdText,
  parsePriceCrossedTrigger,
  priceCrossedTriggerMap,
  priceUsdCanonicalText,
} from "../src/priceTriggerDsl";
import { PRICE_TRIGGER_ONE_SHOT_COOLDOWN_SECONDS, type PriceTrigger } from "../src/types";

const ETH_ABOVE_5000: PriceTrigger = {
  token: "ETH",
  direction: "above",
  priceUsd: "5000",
  holdSeconds: 300,
  cooldownSeconds: PRICE_TRIGGER_ONE_SHOT_COOLDOWN_SECONDS,
};

/** The lines of a one-rule document up to its `actions:` line, as the Builder reader hands them over. */
function triggerLinesOf(trigger: PriceTrigger): string[] {
  const text = printRuleDocument("r", {
    trigger: priceCrossedTriggerMap(trigger),
    actions: [{ type: "notify", channel: "email", message: "m" }],
  });
  const lines = text.split("\n");
  return lines.slice(0, lines.indexOf("    actions:"));
}

describe("priceCrossedTriggerMap", () => {
  it("prints the level as a plain number, in the key order of the DSL schema", () => {
    const text = printRuleDocument("r", { trigger: priceCrossedTriggerMap({ ...ETH_ABOVE_5000, priceUsd: "5000.5" }) });
    expect(text).toBe(
      "rules:\n  r:\n    trigger:\n      type: price_crossed\n      token: ETH\n      direction: above\n      price_usd: 5000.5\n      hold_seconds: 300\n      cooldown_seconds: 3153600000\n",
    );
    expect(normalizeDocument(text)).toEqual({ ok: true, text });
  });

  it("prints a level outside the grammar as 0, which the engine refuses, and never throws", () => {
    // "5000." is 5000 as typed (`priceUsdCanonicalText`), so it is not among these.
    for (const unfinished of ["", "5000,5", "1e3", "-5"]) {
      expect(
        printRuleDocument("r", { trigger: priceCrossedTriggerMap({ ...ETH_ABOVE_5000, priceUsd: unfinished }) }),
      ).toContain("      price_usd: 0\n");
    }
  });

  it("double-quotes a dotted token as the normal layout prints any string", () => {
    expect(triggerLinesOf({ ...ETH_ABOVE_5000, token: "USDC.e" })).toContain('      token: "USDC.e"');
  });
});

describe("priceUsdCanonicalText", () => {
  it("drops thousands separators and trailing zeros, and leaves anything else for the check to refuse", () => {
    expect(priceUsdCanonicalText("2500.50")).toBe("2500.5");
    expect(priceUsdCanonicalText(" 2,500.00 ")).toBe("2500");
    expect(priceUsdCanonicalText("2500,5")).toBe("2500,5");
    expect(priceUsdCanonicalText("abc")).toBe("abc");
  });

  it("drops a comma only where it cannot be a decimal comma", () => {
    // A point after the groups, or two groups or more, makes each comma a thousands separator.
    expect(priceUsdCanonicalText("2,500.50")).toBe("2500.5");
    expect(priceUsdCanonicalText("1,250,000")).toBe("1250000");
    // One comma before three digits reads as 1250 or as 1.25: it is refused, as a decimal comma is.
    for (const ambiguous of ["1,250", "1,25", "1.250,5", "0,5"]) {
      expect(priceUsdCanonicalText(ambiguous), ambiguous).toBe(ambiguous);
      expect(isPriceUsdText(priceUsdCanonicalText(ambiguous)), ambiguous).toBe(false);
    }
  });

  it("is what the trigger prints, so either typing signs the same rule", () => {
    const typed = printRuleDocument("r", {
      trigger: priceCrossedTriggerMap({ ...ETH_ABOVE_5000, priceUsd: "5,000.50" }),
    });
    const plain = printRuleDocument("r", {
      trigger: priceCrossedTriggerMap({ ...ETH_ABOVE_5000, priceUsd: "5000.5" }),
    });
    expect(typed).toBe(plain);
  });
});

describe("parsePriceCrossedTrigger", () => {
  it("round-trips forever and a duration cooldown, each direction, and the extreme levels", () => {
    const triggers: PriceTrigger[] = [
      ETH_ABOVE_5000,
      { ...ETH_ABOVE_5000, direction: "below", priceUsd: "5000.5", holdSeconds: 0, cooldownSeconds: 3600 },
      { ...ETH_ABOVE_5000, priceUsd: "0.0001", cooldownSeconds: 0 },
      { ...ETH_ABOVE_5000, token: "USDC.e", priceUsd: "999999999999.999", holdSeconds: 86400, cooldownSeconds: 604800 },
    ];
    for (const trigger of triggers) expect(parsePriceCrossedTrigger(triggerLinesOf(trigger))).toEqual(trigger);
  });

  it("reads any whole hold and cooldown in seconds", () => {
    const trigger: PriceTrigger = { ...ETH_ABOVE_5000, holdSeconds: 37, cooldownSeconds: 7_776_000 };
    expect(parsePriceCrossedTrigger(triggerLinesOf(trigger))).toEqual(trigger);
  });

  it("refuses a hold or cooldown that is not a whole number of seconds, a quoted level, and every level outside the grammar", () => {
    const lines = triggerLinesOf(ETH_ABOVE_5000);
    const replaced = (from: string, to: string) => lines.map((line) => (line === from ? to : line));
    for (const seconds of ["037", "-1", "3.5", "1e3", '"300"', "9007199254740993"]) {
      expect(
        parsePriceCrossedTrigger(replaced("      hold_seconds: 300", `      hold_seconds: ${seconds}`)),
        seconds,
      ).toBeNull();
      expect(
        parsePriceCrossedTrigger(replaced("      cooldown_seconds: 3153600000", `      cooldown_seconds: ${seconds}`)),
        seconds,
      ).toBeNull();
    }
    const levels = ['"5000"', "1e3", "5000.50", "05", "0.00001", "1000000000000", "1234567.123456789", "0"];
    for (const level of levels)
      expect(
        parsePriceCrossedTrigger(replaced("      price_usd: 5000", `      price_usd: ${level}`)),
        level,
      ).toBeNull();
  });

  it("refuses a key out of order, an extra key, an unknown token, and another trigger", () => {
    const lines = triggerLinesOf(ETH_ABOVE_5000);
    const swapped = [...lines];
    [swapped[4], swapped[5]] = [swapped[5], swapped[4]];
    expect(parsePriceCrossedTrigger(swapped)).toBeNull();
    expect(parsePriceCrossedTrigger([...lines, "      edge_only: true"])).toBeNull();
    expect(parsePriceCrossedTrigger(lines.map((l) => l.replace("token: ETH", "token: DOGE")))).toBeNull();
    expect(parsePriceCrossedTrigger(lines.map((l) => l.replace("price_crossed", "incoming_tx")))).toBeNull();
  });
});

describe("isPriceUsdText", () => {
  it("accepts the bounds and 15 significant digits, and refuses just past each", () => {
    for (const accepted of ["0.0001", "999999999999.999", "123456789012.345", "5000", "0.25"])
      expect(isPriceUsdText(accepted), accepted).toBe(true);
    for (const refused of [
      "0.00009999",
      "1000000000000",
      "999999999999.9999",
      "12345678901.2345678",
      "0",
      "",
      ".5",
      "5.",
      "+5",
    ])
      expect(isPriceUsdText(refused), refused).toBe(false);
  });
});
