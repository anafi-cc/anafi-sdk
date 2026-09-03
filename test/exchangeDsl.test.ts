import { describe, expect, it } from "vitest";
import { buildRoutingDsl } from "../src/dsl";
import { buildDcaDsl, buildSwapDsl, parseDcaDsl, parseSwapDsl } from "../src/exchangeDsl";
import type { DcaForm, SwapForm } from "../src/types";

const AT_TIME_SWAP: SwapForm = {
  ruleName: "swap",
  fromToken: "USDT",
  toToken: "ETH",
  amount: "100",
  amountUnit: "fromToken",
  trigger: { kind: "atTime", timestamp: "2026-08-12T14:30:00Z" },
};

describe("buildSwapDsl", () => {
  it("emits a one-shot at_fixed_time exchange, the shape 05_exchange.yaml's action takes", () => {
    expect(buildSwapDsl(AT_TIME_SWAP)).toBe(
      `rules:\n  swap:\n    trigger:\n      type: at_fixed_time\n      timestamps: ["2026-08-12T14:30:00Z"]\n    actions:\n      - type: exchange\n        in: "100 USDT"\n        out: ETH\n`,
    );
  });

  it("emits the incoming-transfer conditions as the identical incoming_tx shape Routing uses", () => {
    const yaml = buildSwapDsl({ ...AT_TIME_SWAP, trigger: { kind: "between", min: "100", max: "500" } });
    expect(yaml).toContain(`      type: incoming_tx\n      value: "100..500 USDT"`);
  });

  it("emits a percent amount as the trigger.value share, naming no token", () => {
    const yaml = buildSwapDsl({ ...AT_TIME_SWAP, amountUnit: "percent", amount: "50", trigger: { kind: "any" } });
    expect(yaml).toContain(`        in: "trigger.value * 50%"`);
  });

  it("overrides the percent unit to a literal under the two value-less triggers", () => {
    // `atTime` fires with no `trigger.value` at all, and `anyTx`'s names
    // whichever token arrived — so neither gives a share one sellable token
    // to be a share *of*, and the unit falls back to the sold token the same
    // way the Routing form's watched token is overridden under `anyTx`.
    expect(buildSwapDsl({ ...AT_TIME_SWAP, amountUnit: "percent" })).toContain(`        in: "100 USDT"`);
    expect(buildSwapDsl({ ...AT_TIME_SWAP, amountUnit: "percent", trigger: { kind: "anyTx" } })).toContain(`        in: "100 USDT"`);
  });
});

describe("parseSwapDsl", () => {
  it("round-trips every trigger shape the form can hold", () => {
    const forms: SwapForm[] = [
      AT_TIME_SWAP,
      { ...AT_TIME_SWAP, trigger: { kind: "anyTx" } },
      { ...AT_TIME_SWAP, trigger: { kind: "any" } },
      { ...AT_TIME_SWAP, trigger: { kind: "below", max: "500" } },
      { ...AT_TIME_SWAP, trigger: { kind: "between", min: "100", max: "500" } },
      { ...AT_TIME_SWAP, amountUnit: "percent", amount: "50", trigger: { kind: "any" } },
    ];
    for (const form of forms) {
      expect(parseSwapDsl(buildSwapDsl(form))).toEqual(form);
    }
  });

  it("reads the sold token off the trigger's range for a percent amount", () => {
    const yaml = buildSwapDsl({ ...AT_TIME_SWAP, fromToken: "WBTC", toToken: "USDT", amountUnit: "percent", amount: "25", trigger: { kind: "any" } });
    expect(parseSwapDsl(yaml)?.fromToken).toBe("WBTC");
  });

  it("declines a Routing document — a send is not a swap", () => {
    const routing = buildRoutingDsl({
      ruleName: "route_incoming",
      token: "USDC",
      condition: { kind: "any" },
      recipients: [{ destination: "0x1111111111111111111111111111111111111111", amount: "50", amountUnit: "USDC" }],
    });
    expect(parseSwapDsl(routing)).toBeNull();
  });

  it("declines a DCA document — calendar is not one of this form's triggers", () => {
    expect(parseSwapDsl(buildDcaDsl(DAILY_DCA))).toBeNull();
  });

  it("declines a document selling a different token than the trigger watches", () => {
    // The form has no separate watched-token control, so "when ETH arrives,
    // swap 100 USDT" is real DSL it cannot represent. The reader takes the
    // sold token off the `in:` line; the re-emission check is what catches
    // the disagreeing trigger.
    const yaml = buildSwapDsl({ ...AT_TIME_SWAP, trigger: { kind: "any" } }).replace(`"0.. USDT"`, `"0.. ETH"`);
    expect(parseSwapDsl(yaml)).toBeNull();
  });

  it("declines a percent share under a trigger that names no swappable token", () => {
    const atTime = buildSwapDsl(AT_TIME_SWAP).replace(`"100 USDT"`, `"trigger.value * 50%"`);
    expect(parseSwapDsl(atTime)).toBeNull();
    const anyTx = buildSwapDsl({ ...AT_TIME_SWAP, trigger: { kind: "anyTx" } }).replace(`"100 USDT"`, `"trigger.value * 50%"`);
    expect(parseSwapDsl(anyTx)).toBeNull();
  });

  it("declines a document carrying a field the form has no control for", () => {
    // The DSL accepts `enabled:` on a rule; nothing above looks for it, so
    // only the re-emission check keeps it from silently vanishing into a
    // reading that then re-commits without it.
    const yaml = buildSwapDsl(AT_TIME_SWAP).replace(`    trigger:`, `    enabled: false\n    trigger:`);
    expect(parseSwapDsl(yaml)).toBeNull();
  });

  it("declines a multi-instant at_fixed_time — the form has one 'at' input", () => {
    const yaml = buildSwapDsl(AT_TIME_SWAP).replace(`["2026-08-12T14:30:00Z"]`, `["2026-08-12T14:30:00Z", "2026-08-13T14:30:00Z"]`);
    expect(parseSwapDsl(yaml)).toBeNull();
  });
});

/** 2026-09-01 is a Tuesday, and `startAt` is spelled with milliseconds because
 * that is what the builder's `start:` bound emits (re-spelled through
 * `toISOString()`) — a fixture in any other spelling would not round-trip to a
 * form equal to itself. */
const DAILY_DCA: DcaForm = {
  ruleName: "dca",
  side: "buy",
  token: "ETH",
  amount: "100",
  cadence: "daily",
  startAt: "2026-09-01T09:00:00.000Z",
  timezone: "UTC",
  expiresAt: "",
};

/** The hourly counterpart of {@link DAILY_DCA}, started at a minute no hour
 * grid would have chosen — which is what the wildcard `time_of_day` has to
 * carry, and what a `:00` fixture could not tell apart from a default. */
const HOURLY_DCA: DcaForm = { ...DAILY_DCA, cadence: "hourly", startAt: "2026-09-01T12:45:00.000Z" };

describe("buildDcaDsl", () => {
  it("emits a daily buy as a calendar rule anchored on the first execution's wall clock", () => {
    expect(buildDcaDsl(DAILY_DCA)).toBe(
      `rules:\n  dca:\n    trigger:\n      type: calendar\n      day_of_week: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]\n      time_of_day: "09:00"\n      timezone: "UTC"\n    actions:\n      - type: exchange\n        in: "100 USDT"\n        out: ETH\n    start: "2026-09-01T09:00:00.000Z"\n`,
    );
  });

  it("reads the wall clock in the form's own timezone, not the runner's", () => {
    const yaml = buildDcaDsl({ ...DAILY_DCA, timezone: "Europe/Berlin" });
    expect(yaml).toContain(`      time_of_day: "11:00"`);
    expect(yaml).toContain(`      timezone: "Europe/Berlin"`);
  });

  it("anchors weekly on the start's weekday and monthly on its day of month", () => {
    expect(buildDcaDsl({ ...DAILY_DCA, cadence: "weekly" })).toContain(`      day_of_week: ["tue"]\n      time_of_day: "09:00"`);
    expect(buildDcaDsl({ ...DAILY_DCA, cadence: "monthly" })).toContain(`      day_of_month: [1]\n      time_of_day: "09:00"`);
  });

  it("emits hourly as a calendar rule on the wildcard hour, at the start's own minute", () => {
    expect(buildDcaDsl(HOURLY_DCA)).toContain(
      `      type: calendar\n      day_of_week: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]\n      time_of_day: "*:45"\n      timezone: "UTC"\n`,
    );
  });

  it("reads the hourly minute in the form's own timezone too", () => {
    // A half-hour offset moves the minute itself, not only the hour, so the
    // wildcard minute has to come through `Intl` like every other calendar
    // field rather than off the UTC instant.
    const yaml = buildDcaDsl({ ...HOURLY_DCA, timezone: "Asia/Kolkata" });
    expect(yaml).toContain(`      time_of_day: "*:15"`);
  });

  it("carries a chosen end as the rule-level expiry, and no end as no line at all", () => {
    expect(buildDcaDsl({ ...DAILY_DCA, expiresAt: "2026-12-31T22:59:59.000Z" })).toContain(`    start: "2026-09-01T09:00:00.000Z"\n    expiry: "2026-12-31T22:59:59.000Z"\n`);
    expect(buildDcaDsl(DAILY_DCA)).not.toContain("expiry");
  });

  it("emits empty schedule values for a draft with no readable start", () => {
    // The card renders a half-written form long before it is committable, so
    // the builder shows the document as far as it goes rather than refusing.
    // `dcaIncompleteReason` is what stops it being committed.
    const yaml = buildDcaDsl({ ...DAILY_DCA, startAt: "" });
    expect(yaml).toContain(`      time_of_day: ""`);
    expect(yaml).toContain(`    start: ""`);
  });

  it("re-spells the start bound as UTC, whatever spelling it arrived in", () => {
    // What makes `parseDcaDsl`'s re-emission check a test of meaning rather
    // than of formatting.
    const yaml = buildDcaDsl({ ...DAILY_DCA, startAt: "2026-09-01T11:00:00+02:00" });
    expect(yaml).toContain(`    start: "2026-09-01T09:00:00.000Z"`);
  });

  it("emits a sell as spending the traded token for the quote one", () => {
    const yaml = buildDcaDsl({ ...DAILY_DCA, side: "sell" });
    expect(yaml).toContain(`        in: "100 ETH"`);
    expect(yaml).toContain(`        out: USDT`);
  });
});

describe("parseDcaDsl", () => {
  it("round-trips both directions at every cadence", () => {
    for (const cadence of ["daily", "weekly", "monthly"] as const) {
      for (const side of ["buy", "sell"] as const) {
        const form: DcaForm = { ...DAILY_DCA, side, cadence };
        expect(parseDcaDsl(buildDcaDsl(form))).toEqual(form);
      }
    }
    // Hourly shares the daily cadence's day list, so its round trip is the one
    // that proves the wildcard hour alone tells the two apart.
    for (const side of ["buy", "sell"] as const) {
      const form: DcaForm = { ...HOURLY_DCA, side };
      expect(parseDcaDsl(buildDcaDsl(form))).toEqual(form);
    }
  });

  it("round-trips a foreign timezone and a chosen end", () => {
    const form: DcaForm = { ...DAILY_DCA, cadence: "weekly", timezone: "Europe/Berlin", expiresAt: "2026-12-31T22:59:59.000Z" };
    expect(parseDcaDsl(buildDcaDsl(form))).toEqual(form);
  });

  it("declines the periodic hourly rule an earlier build of this form emitted", () => {
    // Real DSL and a real hourly exchange, but on the engine's own grid
    // minute rather than the start's — shown read-only rather than re-read as
    // a schedule this form would now emit differently.
    const periodic = [
      "rules:",
      "  dca:",
      "    trigger:",
      "      type: periodic",
      "      interval_seconds: 3600",
      "    actions:",
      "      - type: exchange",
      '        in: "100 USDT"',
      "        out: ETH",
      '    start: "2026-09-01T09:00:00.000Z"',
      "",
    ].join("\n");
    expect(parseDcaDsl(periodic)).toBeNull();
  });

  it("declines the stepped wildcard hour the DSL also accepts — no cadence here reads it back", () => {
    const stepped = buildDcaDsl(HOURLY_DCA).replace(`time_of_day: "*:45"`, `time_of_day: "*/6:45"`);
    expect(parseDcaDsl(stepped)).toBeNull();
  });

  it("declines the enumerated at_fixed_time list an earlier build of this form emitted", () => {
    const enumerated = [
      "rules:",
      "  dca:",
      "    trigger:",
      "      type: at_fixed_time",
      "      timestamps:",
      '        - "2026-09-01T09:00:00.000Z"',
      '        - "2026-09-02T09:00:00.000Z"',
      "    actions:",
      "      - type: exchange",
      '        in: "100 USDT"',
      "        out: ETH",
      "",
    ].join("\n");
    expect(parseDcaDsl(enumerated)).toBeNull();
  });

  it("declines a hand-edited time_of_day that disagrees with the start bound", () => {
    // The reader recovers the schedule from `start:` in the document's own
    // timezone and re-emits; a wall clock the start does not name cannot
    // reproduce the bytes. Coherence enforced by the byte compare alone.
    const yaml = buildDcaDsl(DAILY_DCA).replace(`time_of_day: "09:00"`, `time_of_day: "10:00"`);
    expect(parseDcaDsl(yaml)).toBeNull();
  });

  it("declines a start bound in a spelling the builder would not re-emit", () => {
    const yaml = buildDcaDsl(DAILY_DCA).replace(`start: "2026-09-01T09:00:00.000Z"`, `start: "2026-09-01T11:00:00+02:00"`);
    expect(parseDcaDsl(yaml)).toBeNull();
  });

  it("declines a calendar rule carrying both day filters, and one with no timezone", () => {
    const both = buildDcaDsl({ ...DAILY_DCA, cadence: "weekly" }).replace(`      day_of_week: ["tue"]\n`, `      day_of_week: ["tue"]\n      day_of_month: [1]\n`);
    expect(parseDcaDsl(both)).toBeNull();
    const bare = buildDcaDsl(DAILY_DCA).replace(`      timezone: "UTC"\n`, "");
    expect(parseDcaDsl(bare)).toBeNull();
  });

  it("declines a pair with the quote token on neither side, and on both", () => {
    const neither = buildDcaDsl({ ...DAILY_DCA, side: "sell", token: "ETH" }).replace(`out: USDT`, `out: WBTC`);
    expect(parseDcaDsl(neither)).toBeNull();
    const both = buildDcaDsl({ ...DAILY_DCA, token: "USDT" });
    expect(parseDcaDsl(both)).toBeNull();
  });

  it("declines a Swap document — an at_fixed_time one-shot is not a schedule", () => {
    expect(parseDcaDsl(buildSwapDsl(AT_TIME_SWAP))).toBeNull();
  });

  it("declines a document carrying a field the form has no control for", () => {
    const yaml = buildDcaDsl(DAILY_DCA).replace(`    trigger:`, `    enabled: false\n    trigger:`);
    expect(parseDcaDsl(yaml)).toBeNull();
  });
});
