import { describe, expect, it } from "vitest";
import { buildBuilderDsl, parseBuilderDsl } from "../src/builderDsl";
import { buildDcaDsl } from "../src/exchangeDsl";
import { buildStandingOrderDsl, parseStandingOrderDsl } from "../src/standingOrderDsl";
import { PRICE_TRIGGER_ONE_SHOT_COOLDOWN_SECONDS, type Hex, type StandingOrderForm } from "../src/types";

const LANDLORD_ADDRESS = "0x1111111111111111111111111111111111111111" as Hex;
const LANDLORD_BANK = {
  iban: "DE89370400440532013000",
  holder: { kind: "person" as const, firstName: "Erika", lastName: "Mustermann" },
  country: "DE",
  memo: "Rent",
};

/** 1,000 USDC to one address on the 1st of every month at 09:00 Berlin time, through 2027. */
const RENT: StandingOrderForm = {
  ruleName: "dapp_standing_order_5afe05",
  recipients: [{ destination: LANDLORD_ADDRESS, amount: "1000", amountUnit: "USDC" }],
  cadence: "monthly",
  // 09:00 in Berlin on 2027-01-01 (CET, UTC+1).
  startAt: "2027-01-01T08:00:00.000Z",
  timezone: "Europe/Berlin",
  expiresAt: "2028-01-01T08:00:00.000Z",
  notifyByEmail: false,
};

describe("buildStandingOrderDsl", () => {
  it("pays every payee on the calendar day the first payment falls on, from that payment until the end", () => {
    expect(buildStandingOrderDsl(RENT)).toBe(
      [
        "rules:",
        "  dapp_standing_order_5afe05:",
        "    trigger:",
        "      type: calendar",
        "      day_of_month: [1]",
        '      time_of_day: "09:00"',
        '      timezone: "Europe/Berlin"',
        "    actions:",
        "      - type: send_one",
        `        to: "${LANDLORD_ADDRESS}"`,
        '        value: "1000 USDC"',
        '    start: "2027-01-01T08:00:00.000Z"',
        '    expiry: "2028-01-01T08:00:00.000Z"',
        "",
      ].join("\n"),
    );
  });

  it("pays a bank payee by an off_ramp after the on-chain send", () => {
    const form: StandingOrderForm = {
      ...RENT,
      recipients: [
        ...RENT.recipients,
        { destination: "" as Hex, bank: LANDLORD_BANK, amount: "200", amountUnit: "EURe" },
      ],
    };
    const yaml = buildStandingOrderDsl(form);
    expect(yaml.indexOf("type: send_one")).toBeLessThan(yaml.indexOf("type: off_ramp"));
    expect(yaml).toContain('value: "200 EURe"');
  });

  it("is the Builder rule of the same schedule and one Send block, byte for byte, while neither emails", () => {
    const builder = buildBuilderDsl({
      ruleName: RENT.ruleName,
      trigger: {
        source: "schedule",
        transfer: {
          condition: { kind: "any" },
          token: "ETH",
          direction: "incoming",
          account: null,
          counterparty: null,
        },
        schedule: { cadence: RENT.cadence, timezone: RENT.timezone, startAt: RENT.startAt, expiresAt: RENT.expiresAt },
        price: {
          token: "ETH",
          direction: "above",
          priceUsd: "",
          holdSeconds: 0,
          cooldownSeconds: PRICE_TRIGGER_ONE_SHOT_COOLDOWN_SECONDS,
          expiresAt: "",
        },
      },
      actions: [{ kind: "send", recipients: RENT.recipients }],
      notifyByEmail: false,
    });
    expect(buildStandingOrderDsl(RENT)).toBe(builder);
  });
});

describe("parseStandingOrderDsl", () => {
  it("reads back every cadence it offers, with an end or none, the email and the fee method", () => {
    const forms: StandingOrderForm[] = [
      RENT,
      { ...RENT, cadence: "weekly", expiresAt: "" },
      { ...RENT, cadence: "daily", notifyByEmail: true },
      {
        ...RENT,
        timezone: "UTC",
        recipients: [
          ...RENT.recipients,
          { destination: "" as Hex, bank: LANDLORD_BANK, amount: "200", amountUnit: "EURe" },
        ],
      },
    ];
    for (const form of forms) expect(parseStandingOrderDsl(buildStandingOrderDsl(form))).toEqual(form);
    const feesMethod = { type: "fixed_token", token: "USDC" } as const;
    expect(parseStandingOrderDsl(buildStandingOrderDsl(RENT, feesMethod))).toEqual(RENT);
  });

  it("declines a schedule it does not offer: once, or hourly", () => {
    const hourly = buildStandingOrderDsl({ ...RENT, cadence: "daily" }).replace(
      'time_of_day: "09:00"',
      'time_of_day: "*:00"',
    );
    expect(parseStandingOrderDsl(hourly)).toBeNull();
    const once = buildStandingOrderDsl(RENT).replace(
      / {4}trigger:\n(?: {6}.*\n)+/,
      '    trigger:\n      type: at_fixed_time\n      timestamps: ["2027-01-01T08:00:00.000Z"]\n',
    );
    expect(once).toContain("at_fixed_time");
    expect(parseStandingOrderDsl(once)).toBeNull();
  });

  it("declines a share, which a calendar fire has nothing to be a share of", () => {
    expect(
      parseStandingOrderDsl(
        buildStandingOrderDsl({
          ...RENT,
          recipients: [{ destination: LANDLORD_ADDRESS, amount: "50", amountUnit: "percent" }],
        }),
      ),
    ).toBeNull();
  });

  it("declines a rule that is not a payment: a DCA rule on the same schedule", () => {
    expect(
      parseStandingOrderDsl(
        buildDcaDsl({
          ruleName: RENT.ruleName,
          fromToken: "USDC",
          toToken: "ETH",
          amount: "1000",
          cadence: "monthly",
          startAt: RENT.startAt,
          timezone: RENT.timezone,
          expiresAt: "",
          notifyByEmail: false,
        }),
      ),
    ).toBeNull();
  });

  it("declines the Builder's email, and the Builder reader declines the Standing order's", () => {
    const builderEmail = buildStandingOrderDsl({ ...RENT, notifyByEmail: true }).replace(
      "Your Standing order automation fired.",
      "Your Builder automation fired.",
    );
    expect(parseStandingOrderDsl(builderEmail)).toBeNull();
    expect(parseBuilderDsl(buildStandingOrderDsl({ ...RENT, notifyByEmail: true }), "ETH")).toBeNull();
  });

  it("declines a time of day that disagrees with the first payment", () => {
    expect(
      parseStandingOrderDsl(buildStandingOrderDsl(RENT).replace('time_of_day: "09:00"', 'time_of_day: "10:00"')),
    ).toBeNull();
  });
});
