import { describe, expect, it } from "vitest";
import { buildRoutingDsl, FORM_NOTIFY_MESSAGES } from "../src/dsl";
import { buildDcaDsl, buildLimitDsl, buildSwapDsl, parseDcaDsl, parseLimitDsl, parseSwapDsl } from "../src/exchangeDsl";
import { readFeesMethod } from "../src/document";
import { normalizeDocument } from "../src/normalLayout";
import { PRICE_TRIGGER_ONE_SHOT_COOLDOWN_SECONDS, type DcaForm, type LimitForm, type SwapForm } from "../src/types";

const AT_TIME_SWAP: SwapForm = {
  ruleName: "swap",
  notifyByEmail: false,
  trigger: { kind: "atTime", timestamp: "2026-08-12T14:30:00Z" },
  watchedToken: "USDT",
  amount: "100",
  amountUnit: "USDT",
  toToken: "ETH",
};

const USDC_FEES = { type: "fixed_token", token: "USDC" } as const;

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

  it("emits a percent amount under any transaction as a share of whatever arrived, with no token filter", () => {
    const yaml = buildSwapDsl({ ...AT_TIME_SWAP, amountUnit: "percent", amount: "100", trigger: { kind: "anyTx" } });
    expect(yaml).toContain(
      `    trigger:\n      type: incoming_tx\n    actions:\n      - type: exchange\n        in: "trigger.value * 100%"\n        out: ETH\n`,
    );
  });

  it("emits a literal amount in its own token, whichever token the trigger watches", () => {
    const yaml = buildSwapDsl({ ...AT_TIME_SWAP, watchedToken: "USDC", amountUnit: "WBTC", trigger: { kind: "any" } });
    expect(yaml).toContain(`      value: "0.. USDC"`);
    expect(yaml).toContain(`        in: "100 WBTC"`);
  });

  it("builds and reads a Polygon swap from USDT0 to USDC without changing either symbol", () => {
    const polygonSwap: SwapForm = {
      ...AT_TIME_SWAP,
      trigger: { kind: "any" },
      watchedToken: "USDT0",
      amount: "50",
      amountUnit: "percent",
      toToken: "USDC",
    };
    const yaml = buildSwapDsl(polygonSwap);
    expect(yaml).toContain(`      value: "0.. USDT0"`);
    expect(yaml).toContain(`        in: "trigger.value * 50%"\n        out: USDC`);
    expect(parseSwapDsl(yaml, "POL")).toEqual(polygonSwap);
  });
});

describe("parseSwapDsl", () => {
  it("round-trips every trigger shape and amount unit the form can hold", () => {
    const forms: SwapForm[] = [
      AT_TIME_SWAP,
      { ...AT_TIME_SWAP, trigger: { kind: "anyTx" } },
      { ...AT_TIME_SWAP, trigger: { kind: "anyTx" }, amountUnit: "percent", amount: "50" },
      { ...AT_TIME_SWAP, trigger: { kind: "any" } },
      { ...AT_TIME_SWAP, trigger: { kind: "below", max: "500" } },
      { ...AT_TIME_SWAP, trigger: { kind: "between", min: "100", max: "500" } },
      { ...AT_TIME_SWAP, trigger: { kind: "any" }, amountUnit: "percent", amount: "50" },
      { ...AT_TIME_SWAP, trigger: { kind: "any" }, watchedToken: "USDC", amountUnit: "WBTC" },
    ];
    for (const form of forms) {
      expect(parseSwapDsl(buildSwapDsl(form), "USDT")).toEqual(form);
    }
  });

  it("reads the watched token off the trigger's range, and takes the placeholder where the trigger names none", () => {
    const watching = buildSwapDsl({
      ...AT_TIME_SWAP,
      watchedToken: "WBTC",
      toToken: "USDT",
      amountUnit: "percent",
      amount: "25",
      trigger: { kind: "any" },
    });
    expect(parseSwapDsl(watching, "USDC")?.watchedToken).toBe("WBTC");
    const anyTx = buildSwapDsl({ ...AT_TIME_SWAP, trigger: { kind: "anyTx" } });
    expect(parseSwapDsl(anyTx, "USDC")?.watchedToken).toBe("USDC");
  });

  it("declines a Routing document — a send is not a swap", () => {
    const routing = buildRoutingDsl({
      ruleName: "route_incoming",
      notifyByEmail: false,
      token: "USDC",
      condition: { kind: "any" },
      recipients: [{ destination: "0x1111111111111111111111111111111111111111", amount: "50", amountUnit: "USDC" }],
    });
    expect(parseSwapDsl(routing, "USDT")).toBeNull();
  });

  it("declines a DCA document — calendar is not one of this form's triggers", () => {
    expect(parseSwapDsl(buildDcaDsl(DAILY_DCA), "USDT")).toBeNull();
  });

  it("declines a percent share under at_fixed_time — a clock fire carries no trigger.value", () => {
    const atTime = buildSwapDsl(AT_TIME_SWAP).replace(`"100 USDT"`, `"trigger.value * 50%"`);
    expect(parseSwapDsl(atTime, "USDT")).toBeNull();
  });

  it("declines a document carrying a field the form has no control for", () => {
    // The DSL accepts `enabled:` on a rule; nothing above looks for it, so
    // only the re-emission check keeps it from silently vanishing into a
    // reading that then re-commits without it.
    const yaml = buildSwapDsl(AT_TIME_SWAP).replace(`    trigger:`, `    enabled: false\n    trigger:`);
    expect(parseSwapDsl(yaml, "USDT")).toBeNull();
  });

  it("declines a multi-instant at_fixed_time — the form has one 'at' input", () => {
    const yaml = buildSwapDsl(AT_TIME_SWAP).replace(
      `["2026-08-12T14:30:00Z"]`,
      `["2026-08-12T14:30:00Z", "2026-08-13T14:30:00Z"]`,
    );
    expect(parseSwapDsl(yaml, "USDT")).toBeNull();
  });
});

/** 2026-09-01 is a Tuesday, and `startAt` is spelled with milliseconds because
 * that is what the builder's `start:` bound emits (re-spelled through
 * `toISOString()`) — a fixture in any other spelling would not round-trip to a
 * form equal to itself. */
const DAILY_DCA: DcaForm = {
  ruleName: "dca",
  notifyByEmail: false,
  fromToken: "USDT",
  toToken: "ETH",
  amount: "100",
  cadence: "daily",
  startAt: "2026-09-01T09:00:00.000Z",
  timezone: "UTC",
  expiresAt: "",
};

describe("fee method round trips", () => {
  it("keeps the fee method through Swap and DCA form parsing", () => {
    const swap = buildSwapDsl(AT_TIME_SWAP, USDC_FEES);
    expect(readFeesMethod(swap)).toEqual(USDC_FEES);
    expect(parseSwapDsl(swap, "USDT")).toEqual(AT_TIME_SWAP);
    const dca = buildDcaDsl(DAILY_DCA, USDC_FEES);
    expect(readFeesMethod(dca)).toEqual(USDC_FEES);
    expect(parseDcaDsl(dca)).toEqual(DAILY_DCA);
  });
});

/** Defines the hourly counterpart to {@link DAILY_DCA} with a 12:45 start.
 * Its nonzero minute distinguishes preserved input from a default. */
const HOURLY_DCA: DcaForm = { ...DAILY_DCA, cadence: "hourly", startAt: "2026-09-01T12:45:00.000Z" };

describe("buildDcaDsl", () => {
  it("emits a daily buy as a calendar rule anchored on the first execution's wall clock", () => {
    expect(buildDcaDsl(DAILY_DCA)).toBe(
      `rules:\n  dca:\n    trigger:\n      type: calendar\n      day_of_week: [mon, tue, wed, thu, fri, sat, sun]\n      time_of_day: "09:00"\n      timezone: UTC\n    actions:\n      - type: exchange\n        in: "100 USDT"\n        out: ETH\n    start: "2026-09-01T09:00:00.000Z"\n`,
    );
  });

  it("reads the wall clock in the form's own timezone, not the runner's", () => {
    const yaml = buildDcaDsl({ ...DAILY_DCA, timezone: "Europe/Berlin" });
    expect(yaml).toContain(`      time_of_day: "11:00"`);
    expect(yaml).toContain(`      timezone: "Europe/Berlin"`);
  });

  it("anchors weekly on the start's weekday and monthly on its day of month", () => {
    expect(buildDcaDsl({ ...DAILY_DCA, cadence: "weekly" })).toContain(
      `      day_of_week: [tue]\n      time_of_day: "09:00"`,
    );
    expect(buildDcaDsl({ ...DAILY_DCA, cadence: "monthly" })).toContain(
      `      day_of_month: [1]\n      time_of_day: "09:00"`,
    );
  });

  it("emits hourly as a calendar rule on the wildcard hour, at the start's own minute", () => {
    expect(buildDcaDsl(HOURLY_DCA)).toContain(
      `      type: calendar\n      day_of_week: [mon, tue, wed, thu, fri, sat, sun]\n      time_of_day: "*:45"\n      timezone: UTC\n`,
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
    expect(buildDcaDsl({ ...DAILY_DCA, expiresAt: "2026-12-31T22:59:59.000Z" })).toContain(
      `    start: "2026-09-01T09:00:00.000Z"\n    expiry: "2026-12-31T22:59:59.000Z"\n`,
    );
    expect(buildDcaDsl(DAILY_DCA)).not.toContain("expiry");
  });

  it("emits empty schedule values for a draft with no readable start", () => {
    // An unreadable start produces a partial draft with empty schedule values.
    const yaml = buildDcaDsl({ ...DAILY_DCA, startAt: "" });
    expect(yaml).toContain(`      time_of_day: ""`);
    expect(yaml).toContain(`    start: ""`);
  });

  it("re-spells the start bound as UTC, whatever spelling it arrived in", () => {
    // The builder converts the start bound to UTC with milliseconds.
    // The parser accepts only the exact text the builder emits.
    const yaml = buildDcaDsl({ ...DAILY_DCA, startAt: "2026-09-01T11:00:00+02:00" });
    expect(yaml).toContain(`    start: "2026-09-01T09:00:00.000Z"`);
  });

  it("emits the pair as written — any two tokens, the pivot on neither side included", () => {
    const yaml = buildDcaDsl({ ...DAILY_DCA, fromToken: "ETH", toToken: "WBTC" });
    expect(yaml).toContain(`        in: "100 ETH"`);
    expect(yaml).toContain(`        out: WBTC`);
  });
});

describe("parseDcaDsl", () => {
  it("round-trips every pair at every cadence", () => {
    const pairs = [
      { fromToken: "USDT", toToken: "ETH" },
      { fromToken: "ETH", toToken: "USDT" },
      { fromToken: "ETH", toToken: "WBTC" },
    ] as const;
    for (const cadence of ["daily", "weekly", "monthly"] as const) {
      for (const pair of pairs) {
        const form: DcaForm = { ...DAILY_DCA, ...pair, cadence };
        expect(parseDcaDsl(buildDcaDsl(form))).toEqual(form);
      }
    }
    // Hourly shares the daily cadence's day list, so its round trip is the one
    // that proves the wildcard hour alone tells the two apart.
    for (const pair of pairs) {
      const form: DcaForm = { ...HOURLY_DCA, ...pair };
      expect(parseDcaDsl(buildDcaDsl(form))).toEqual(form);
    }
  });

  it("round-trips a foreign timezone and a chosen end", () => {
    const form: DcaForm = {
      ...DAILY_DCA,
      cadence: "weekly",
      timezone: "Europe/Berlin",
      expiresAt: "2026-12-31T22:59:59.000Z",
    };
    expect(parseDcaDsl(buildDcaDsl(form))).toEqual(form);
  });

  it("writes once as a one-shot at the first execution, with no bounds, and reads it back", () => {
    const form: DcaForm = { ...DAILY_DCA, cadence: "once", timezone: "UTC", expiresAt: "" };
    const yaml = buildDcaDsl({ ...form, expiresAt: "2026-12-31T22:59:59.000Z" });
    expect(yaml).toContain(`      type: at_fixed_time\n      timestamps: ["${DAILY_DCA.startAt}"]`);
    expect(yaml).not.toMatch(/start:|expiry:|calendar/);
    expect(parseDcaDsl(yaml)).toEqual(form);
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
    const yaml = buildDcaDsl(DAILY_DCA).replace(
      `start: "2026-09-01T09:00:00.000Z"`,
      `start: "2026-09-01T11:00:00+02:00"`,
    );
    expect(parseDcaDsl(yaml)).toBeNull();
  });

  it("declines a calendar rule carrying both day filters, and one with no timezone", () => {
    const both = buildDcaDsl({ ...DAILY_DCA, cadence: "weekly" }).replace(
      `      day_of_week: [tue]\n`,
      `      day_of_week: [tue]\n      day_of_month: [1]\n`,
    );
    expect(parseDcaDsl(both)).toBeNull();
    const bare = buildDcaDsl(DAILY_DCA).replace(`      timezone: UTC\n`, "");
    expect(parseDcaDsl(bare)).toBeNull();
  });

  it("declines a pair naming one token twice — it names no pool", () => {
    expect(parseDcaDsl(buildDcaDsl({ ...DAILY_DCA, toToken: "USDT" }))).toBeNull();
  });

  it("declines a Swap document — an at_fixed_time one-shot is not a schedule", () => {
    expect(parseDcaDsl(buildSwapDsl(AT_TIME_SWAP))).toBeNull();
  });

  it("declines a document carrying a field the form has no control for", () => {
    const yaml = buildDcaDsl(DAILY_DCA).replace(`    trigger:`, `    enabled: false\n    trigger:`);
    expect(parseDcaDsl(yaml)).toBeNull();
  });
});

describe("buildLimitDsl and parseLimitDsl", () => {
  const LIMIT: LimitForm = {
    ruleName: "dapp_limit_5afe04",
    trigger: {
      token: "ETH",
      direction: "above",
      priceUsd: "5000",
      holdSeconds: 300,
      cooldownSeconds: PRICE_TRIGGER_ONE_SHOT_COOLDOWN_SECONDS,
    },
    watchedTokenFollows: false,
    amount: "1",
    fromToken: "ETH",
    toToken: "USDC",
    expiresAt: "",
    notifyByEmail: false,
  };

  it("prints a one-shot limit order and reads it back", () => {
    const yaml = buildLimitDsl(LIMIT);
    expect(yaml).toBe(
      'rules:\n  dapp_limit_5afe04:\n    trigger:\n      type: price_crossed\n      token: ETH\n      direction: above\n      price_usd: 5000\n      hold_seconds: 300\n      cooldown_seconds: 3153600000\n    actions:\n      - type: exchange\n        in: "1 ETH"\n        out: USDC\n',
    );
    expect(parseLimitDsl(yaml)).toEqual(LIMIT);
  });

  it("prints the end and the email, and reads them back", () => {
    const form = {
      ...LIMIT,
      trigger: { ...LIMIT.trigger, direction: "below" as const, priceUsd: "0.0001", cooldownSeconds: 3600 },
      expiresAt: "2027-06-01T00:00:00.000Z",
      notifyByEmail: true,
    };
    const yaml = buildLimitDsl(form);
    expect(yaml).toContain('    expiry: "2027-06-01T00:00:00.000Z"\n');
    expect(yaml).toContain(
      '      - type: notify\n        channel: email\n        message: "Your Limit order automation fired."\n',
    );
    expect(parseLimitDsl(yaml)).toEqual(form);
  });

  it("keeps the fee method through a read", () => {
    const yaml = buildLimitDsl(LIMIT, USDC_FEES);
    expect(readFeesMethod(yaml)).toEqual(USDC_FEES);
    expect(parseLimitDsl(yaml)).toEqual(LIMIT);
  });

  it("prints an unfinished level as 0 and does not read it back", () => {
    const yaml = buildLimitDsl({ ...LIMIT, trigger: { ...LIMIT.trigger, priceUsd: "" } });
    expect(yaml).toContain("      price_usd: 0\n");
    expect(parseLimitDsl(yaml)).toBeNull();
  });

  it.each([
    ["a share amount", (y: string) => y.replace('in: "1 ETH"', 'in: "trigger.value * 50%"')],
    ["a start", (y: string) => `${y}    start: "2027-01-04T09:00:00.000Z"\n`],
    [
      "a second action",
      (y: string) =>
        `${y}      - type: send_one\n        to: "0x1111111111111111111111111111111111111111"\n        value: "1 USDC"\n`,
    ],
    ["a hold that is not whole seconds", (y: string) => y.replace("hold_seconds: 300", "hold_seconds: 3.5")],
    [
      "a cooldown written with a leading zero",
      (y: string) => y.replace("cooldown_seconds: 3153600000", "cooldown_seconds: 0437"),
    ],
  ])("refuses %s", (_name, edit) => {
    expect(parseLimitDsl(edit(buildLimitDsl(LIMIT)))).toBeNull();
  });

  it("reads any whole hold and cooldown, as the DSL takes them", () => {
    const yaml = buildLimitDsl(LIMIT)
      .replace("hold_seconds: 300", "hold_seconds: 37")
      .replace("cooldown_seconds: 3153600000", "cooldown_seconds: 437");
    expect(parseLimitDsl(yaml)?.trigger).toMatchObject({ holdSeconds: 37, cooldownSeconds: 437 });
  });
});

describe("the exchange pairs and the normal layout", () => {
  const SWAPS: SwapForm[] = [
    {
      ruleName: "swap_at",
      notifyByEmail: false,
      trigger: { kind: "atTime", timestamp: "2027-01-01T10:00:00.000Z" },
      watchedToken: "USDC",
      amount: "100",
      amountUnit: "USDC",
      toToken: "ETH",
    },
    {
      ruleName: "swap_any",
      notifyByEmail: false,
      trigger: { kind: "anyTx" },
      watchedToken: "USDC",
      amount: "50",
      amountUnit: "percent",
      toToken: "USDT",
    },
    {
      ruleName: "swap_range",
      notifyByEmail: false,
      trigger: { kind: "between", min: "1", max: "2" },
      watchedToken: "USDC",
      amount: "10",
      amountUnit: "USDC",
      toToken: "ETH",
    },
  ];
  const DCAS: DcaForm[] = [
    DAILY_DCA,
    { ...DAILY_DCA, cadence: "weekly" },
    { ...DAILY_DCA, cadence: "monthly", expiresAt: "2027-09-01T09:00:00.000Z" },
    { ...DAILY_DCA, cadence: "hourly", startAt: "2026-09-01T12:45:00.000Z" },
    { ...DAILY_DCA, timezone: "Europe/Berlin" },
  ];

  it.each(SWAPS)("emits normal text for $ruleName, and reads it back", (form) => {
    const yaml = buildSwapDsl(form);
    expect(normalizeDocument(yaml)).toEqual({ ok: true, text: yaml });
    expect(parseSwapDsl(yaml, "USDC")).toEqual(form);
  });

  it.each(DCAS)("emits normal text for the $cadence DCA in $timezone, and reads it back", (form) => {
    const yaml = buildDcaDsl(form);
    expect(normalizeDocument(yaml)).toEqual({ ok: true, text: yaml });
    expect(parseDcaDsl(yaml)).toEqual(form);
  });

  // A committed DCA with a quoted day list and a quoted zone.
  it("reads a DCA in the old quoted layout once it is normalized", () => {
    const old = buildDcaDsl(DAILY_DCA)
      .replace(
        "day_of_week: [mon, tue, wed, thu, fri, sat, sun]",
        'day_of_week: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]',
      )
      .replace("timezone: UTC", 'timezone: "UTC"');
    expect(parseDcaDsl(old)).toBeNull();
    const normal = normalizeDocument(old);
    expect(normal.ok && parseDcaDsl(normal.text)).toEqual(DAILY_DCA);
  });
});

describe("the Swap and DCA rules' email notify", () => {
  const notifyLines = (message: string) =>
    `      - type: notify\n        channel: email\n        message: "${message}"\n`;

  it("emits the Swap's notify after its exchange, with the Swap message", () => {
    expect(buildSwapDsl({ ...AT_TIME_SWAP, notifyByEmail: true })).toBe(
      `rules:\n  swap:\n    trigger:\n      type: at_fixed_time\n      timestamps: ["2026-08-12T14:30:00Z"]\n    actions:\n      - type: exchange\n        in: "100 USDT"\n        out: ETH\n${notifyLines(FORM_NOTIFY_MESSAGES.swap)}`,
    );
  });

  // The rule's own bounds follow its actions, so the notify sits between the
  // exchange and `start:`.
  it("emits the DCA's notify after its exchange and before the rule's bounds", () => {
    expect(buildDcaDsl({ ...DAILY_DCA, expiresAt: "2026-12-01T09:00:00.000Z", notifyByEmail: true })).toBe(
      `rules:\n  dca:\n    trigger:\n      type: calendar\n      day_of_week: [mon, tue, wed, thu, fri, sat, sun]\n      time_of_day: "09:00"\n      timezone: UTC\n    actions:\n      - type: exchange\n        in: "100 USDT"\n        out: ETH\n${notifyLines(FORM_NOTIFY_MESSAGES.dca)}    start: "2026-09-01T09:00:00.000Z"\n    expiry: "2026-12-01T09:00:00.000Z"\n`,
    );
  });

  it.each<SwapForm>([
    { ...AT_TIME_SWAP, notifyByEmail: true },
    { ...AT_TIME_SWAP, trigger: { kind: "anyTx" }, amountUnit: "percent", amount: "50", notifyByEmail: true },
  ])("reads a notifying $trigger.kind Swap back with the switch on, in normal text", (form) => {
    const yaml = buildSwapDsl(form);
    expect(normalizeDocument(yaml)).toEqual({ ok: true, text: yaml });
    expect(parseSwapDsl(yaml, "USDT")).toEqual(form);
  });

  it.each<DcaForm>([
    { ...DAILY_DCA, notifyByEmail: true },
    { ...HOURLY_DCA, expiresAt: "2026-12-01T09:00:00.000Z", notifyByEmail: true },
  ])("reads a notifying $cadence DCA back with the switch on, in normal text", (form) => {
    const yaml = buildDcaDsl(form);
    expect(normalizeDocument(yaml)).toEqual({ ok: true, text: yaml });
    expect(parseDcaDsl(yaml)).toEqual(form);
  });

  // Each form reads back only its own notify: the other form's text, or a
  // channel other than email, is a notify this form did not write.
  it("declines a notify it did not write", () => {
    const swap = buildSwapDsl({ ...AT_TIME_SWAP, notifyByEmail: true });
    expect(parseSwapDsl(swap.replace(FORM_NOTIFY_MESSAGES.swap, FORM_NOTIFY_MESSAGES.dca), "USDT")).toBeNull();
    expect(parseSwapDsl(swap.replace("channel: email", "channel: telegram"), "USDT")).toBeNull();
    const dca = buildDcaDsl({ ...DAILY_DCA, notifyByEmail: true });
    expect(parseDcaDsl(dca.replace(FORM_NOTIFY_MESSAGES.dca, "Bought"))).toBeNull();
    expect(parseDcaDsl(`${dca}${notifyLines(FORM_NOTIFY_MESSAGES.dca)}`)).toBeNull();
  });
});

describe("the case-kept symbols", () => {
  it("round-trips a swap into the mixed-case symbols, which print plain", () => {
    for (const toToken of ["xETH", "wSPYx", "wNVDAx", "PAXGy"] as const) {
      const form: SwapForm = { ...AT_TIME_SWAP, amountUnit: "USDT0", watchedToken: "USDT0", toToken };
      const yaml = buildSwapDsl(form);
      expect(yaml).toContain(`        out: ${toToken}\n`);
      expect(parseSwapDsl(yaml, "USDT0")).toEqual(form);
    }
  });

  // The normal layout double-quotes any string scalar that is not an
  // identifier, so the dot puts USDC.e in quotes on the `out:` line.
  it("round-trips a swap into the dotted symbol, which prints in double quotes", () => {
    const form: SwapForm = { ...AT_TIME_SWAP, amountUnit: "USDT0", watchedToken: "USDT0", toToken: "USDC.e" };
    const yaml = buildSwapDsl(form);
    expect(yaml).toContain(`        out: "USDC.e"\n`);
    expect(parseSwapDsl(yaml, "USDT0")).toEqual(form);
  });

  it("round-trips a DCA between two case-kept symbols, the dotted one included", () => {
    for (const form of [
      { ...DAILY_DCA, fromToken: "USDG", toToken: "xBTC" },
      { ...DAILY_DCA, fromToken: "USDC", toToken: "USDC.e" },
      { ...DAILY_DCA, fromToken: "USDC.e", toToken: "WETH" },
    ] satisfies DcaForm[]) {
      expect(parseDcaDsl(buildDcaDsl(form))).toEqual(form);
    }
  });

  it("declines a re-cased symbol rather than reading it as the token it resembles", () => {
    const yaml = buildSwapDsl({ ...AT_TIME_SWAP, toToken: "xETH" }).replace("out: xETH", "out: XETH");
    expect(parseSwapDsl(yaml, "USDT0")).toBeNull();
  });
});
