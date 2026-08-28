import { describe, expect, it } from "vitest";
import { buildRoutingDsl } from "../src/dsl";
import { buildDcaDsl, buildSwapDsl, parseDcaDsl, parseSwapDsl } from "../src/exchangeDsl";
import { DCA_MAX_ROUNDS } from "../src/types";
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
  it("emits a one-shot at_fixed_time exchange, the shape 08_exchange.yaml's action takes", () => {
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

  it("declines a DCA document — periodic is not one of this form's triggers", () => {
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

const DAILY_DCA: DcaForm = {
  ruleName: "dca",
  side: "buy",
  token: "ETH",
  amount: "100",
  intervalSeconds: 86400,
  // Spelled with milliseconds because that is what the builder emits: every
  // instant is re-spelled through `toISOString()`, so a fixture in any other
  // spelling would not round-trip to itself.
  startAt: "2026-09-01T09:00:00.000Z",
  boundedRounds: true,
  rounds: "3",
};

describe("buildDcaDsl", () => {
  it("emits a buy as spending the quote token for the traded one, one instant per round", () => {
    expect(buildDcaDsl(DAILY_DCA)).toBe(
      `rules:\n  dca:\n    trigger:\n      type: at_fixed_time\n      timestamps:\n        - "2026-09-01T09:00:00.000Z"\n        - "2026-09-02T09:00:00.000Z"\n        - "2026-09-03T09:00:00.000Z"\n    actions:\n      - type: exchange\n        in: "100 USDT"\n        out: ETH\n`,
    );
  });

  it("emits an empty list for a draft whose schedule is not yet finite", () => {
    // The card renders a half-written form long before it is committable, so
    // the builder shows the document as far as it goes rather than refusing.
    // `dcaIncompleteReason` is what stops it being committed.
    const yaml = buildDcaDsl({ ...DAILY_DCA, startAt: "" });
    expect(yaml).toContain(`      timestamps:\n    actions:`);
  });

  it("re-spells the start as UTC, whatever spelling it arrived in", () => {
    // What makes `parseDcaDsl`'s re-emission check a test of meaning rather
    // than of formatting.
    const yaml = buildDcaDsl({ ...DAILY_DCA, startAt: "2026-09-01T11:00:00+02:00" });
    expect(yaml).toContain(`        - "2026-09-01T09:00:00.000Z"`);
  });

  it("emits a sell as spending the traded token for the quote one", () => {
    const yaml = buildDcaDsl({ ...DAILY_DCA, side: "sell" });
    expect(yaml).toContain(`        in: "100 ETH"`);
    expect(yaml).toContain(`        out: USDT`);
  });
});

describe("parseDcaDsl", () => {
  it("round-trips both directions at every offered interval", () => {
    for (const intervalSeconds of [3600, 86400, 604800, 2592000]) {
      for (const side of ["buy", "sell"] as const) {
        const form: DcaForm = { ...DAILY_DCA, side, intervalSeconds };
        expect(parseDcaDsl(buildDcaDsl(form))).toEqual(form);
      }
    }
  });

  it("declines a spacing outside the offered presets", () => {
    // The form schedules through chips, not a number field, so a 2-hour DCA
    // authored elsewhere is shown read-only rather than approximated by the
    // nearest chip. Written out by hand rather than through the builder, which
    // would emit no instants at all for an unoffered interval and so would
    // exercise the empty-list path instead of this one.
    const twoHourly = [
      "rules:",
      "  dca:",
      "    trigger:",
      "      type: at_fixed_time",
      "      timestamps:",
      '        - "2026-09-01T09:00:00.000Z"',
      '        - "2026-09-01T11:00:00.000Z"',
      "    actions:",
      "      - type: exchange",
      '        in: "100 USDT"',
      "        out: ETH",
      "",
    ].join("\n");
    expect(parseDcaDsl(twoHourly)).toBeNull();
  });

  it("reads a maximum-length list back as *unbounded*, the reading the form defaults to", () => {
    // Both readings emit the same bytes — an unbounded run and a bounded one
    // of exactly `DCA_MAX_ROUNDS` — so the reader has to pick, and it picks
    // the one that leaves the typed field empty. Re-emission is unaffected.
    const unbounded: DcaForm = { ...DAILY_DCA, boundedRounds: false, rounds: "" };
    const yaml = buildDcaDsl(unbounded);
    expect(yaml.match(/^ {8}- ".*"$/gm)).toHaveLength(DCA_MAX_ROUNDS);
    expect(parseDcaDsl(yaml)).toEqual(unbounded);
    // And the bounded spelling of the same count collapses onto it.
    expect(parseDcaDsl(buildDcaDsl({ ...DAILY_DCA, rounds: String(DCA_MAX_ROUNDS) }))).toEqual(unbounded);
  });

  it("declines a one-instant list — it names no spacing to read back", () => {
    // See `DCA_MIN_ROUNDS`: any interval would re-emit these same bytes, so
    // the re-emission check could not catch a wrong guess.
    const once = buildDcaDsl(DAILY_DCA)
      .replace('        - "2026-09-02T09:00:00.000Z"\n', "")
      .replace('        - "2026-09-03T09:00:00.000Z"\n', "");
    expect(parseDcaDsl(once)).toBeNull();
  });

  it("declines the `periodic` document an earlier build of this form emitted", () => {
    const periodic = [
      "rules:",
      "  dca:",
      "    trigger:",
      "      type: periodic",
      "      interval_seconds: 86400",
      "    actions:",
      "      - type: exchange",
      '        in: "100 USDT"',
      "        out: ETH",
      "",
    ].join("\n");
    expect(parseDcaDsl(periodic)).toBeNull();
  });

  it("declines an unevenly spaced list", () => {
    const uneven = buildDcaDsl(DAILY_DCA).replace('- "2026-09-03T09:00:00.000Z"', '- "2026-09-04T09:00:00.000Z"');
    expect(parseDcaDsl(uneven)).toBeNull();
  });

  it("declines a pair with the quote token on neither side, and on both", () => {
    const neither = buildDcaDsl({ ...DAILY_DCA, side: "sell", token: "ETH" }).replace(`out: USDT`, `out: WBTC`);
    expect(parseDcaDsl(neither)).toBeNull();
    const both = buildDcaDsl({ ...DAILY_DCA, token: "USDT" });
    expect(parseDcaDsl(both)).toBeNull();
  });

  it("declines a Swap document — an incoming_tx trigger is not a schedule", () => {
    expect(parseDcaDsl(buildSwapDsl(AT_TIME_SWAP))).toBeNull();
  });

  it("declines a document carrying a field the form has no control for", () => {
    const yaml = buildDcaDsl(DAILY_DCA).replace(`    trigger:`, `    expiry: "2027-01-01T00:00:00Z"\n    trigger:`);
    expect(parseDcaDsl(yaml)).toBeNull();
  });
});
