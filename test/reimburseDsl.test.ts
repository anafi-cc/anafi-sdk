import { describe, expect, it } from "vitest";
import { buildBuilderDsl, parseBuilderDsl, type BuilderForm } from "../src/builderDsl";
import { readFeesMethod } from "../src/document";
import { buildReimburseDsl, parseReimburseDsl, type ReimburseForm } from "../src/reimburseDsl";
import { PRICE_TRIGGER_ONE_SHOT_COOLDOWN_SECONDS } from "../src/types";

const PARTNER = "0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa";
const STRANGER = "0x2222222222222222222222222222222222222222";
const USDC_FEES = { type: "fixed_token", token: "USDC" } as const;

/** Half of each partner payment of 1 to 500 USDC goes back to the partner. */
const HALF_BACK: ReimburseForm = {
  ruleName: "dapp_reimburse_5afe06",
  account: PARTNER,
  token: "USDC",
  condition: { kind: "between", min: "1", max: "500" },
  percent: "50",
  notifyByEmail: false,
};

describe("buildReimburseDsl", () => {
  it("watches the account's outbound transfers and pays the account a share of each", () => {
    expect(buildReimburseDsl(HALF_BACK)).toBe(
      [
        "rules:",
        "  dapp_reimburse_5afe06:",
        "    trigger:",
        "      type: outgoing_tx",
        `      account: "${PARTNER}"`,
        '      value: "1..500 USDC"',
        "    actions:",
        "      - type: send_one",
        `        to: "${PARTNER}"`,
        '        value: "trigger.value * 50%"',
        "",
      ].join("\n"),
    );
  });

  it("prints no value range under anyTx, and the percent as typed", () => {
    const yaml = buildReimburseDsl({ ...HALF_BACK, condition: { kind: "anyTx" }, percent: "12.5" });
    expect(yaml).toContain(`      type: outgoing_tx\n      account: "${PARTNER}"\n    actions:\n`);
    expect(yaml).toContain('        value: "trigger.value * 12.5%"\n');
  });

  it("ends the actions with the Reimburse email and writes the fee method into global", () => {
    const yaml = buildReimburseDsl({ ...HALF_BACK, notifyByEmail: true }, USDC_FEES);
    const tail =
      '        value: "trigger.value * 50%"\n      - type: notify\n        channel: email\n        message: "Your Reimburse automation fired."\n';
    expect(yaml.slice(-tail.length)).toBe(tail);
    expect(readFeesMethod(yaml)).toEqual(USDC_FEES);
  });
});

describe("parseReimburseDsl", () => {
  it("reads back each range shape, the email and the fee method", () => {
    const forms: ReimburseForm[] = [
      HALF_BACK,
      { ...HALF_BACK, condition: { kind: "any" } },
      { ...HALF_BACK, condition: { kind: "above", min: "10" } },
      { ...HALF_BACK, condition: { kind: "below", max: "100" } },
      { ...HALF_BACK, condition: { kind: "anyTx" }, token: "ETH", percent: "12.5" },
      { ...HALF_BACK, notifyByEmail: true },
    ];
    for (const form of forms) {
      expect(parseReimburseDsl(buildReimburseDsl(form), "ETH")).toEqual(form);
      expect(parseReimburseDsl(buildReimburseDsl(form, USDC_FEES), "ETH")).toEqual(form);
    }
  });

  it("reads the token of an anyTx rule as the native token it is given", () => {
    const anyTx: ReimburseForm = { ...HALF_BACK, condition: { kind: "anyTx" } };
    expect(parseReimburseDsl(buildReimburseDsl(anyTx), "POL")).toEqual({ ...anyTx, token: "POL" });
  });

  it("refuses a payment to an address other than the watched account", () => {
    const yaml = buildReimburseDsl(HALF_BACK).replace(`        to: "${PARTNER}"\n`, `        to: "${STRANGER}"\n`);
    expect(yaml, "the premise: the payee was changed").toContain(STRANGER);
    expect(parseReimburseDsl(yaml, "ETH")).toBeNull();
  });

  it("refuses a second action that is not the email", () => {
    const yaml = buildReimburseDsl(HALF_BACK);
    expect(
      parseReimburseDsl(`${yaml}      - type: send_one\n        to: "${STRANGER}"\n        value: "5 USDC"\n`, "ETH"),
    ).toBeNull();
    expect(
      parseReimburseDsl(`${yaml}      - type: exchange\n        in: "trigger.value * 10%"\n        out: ETH\n`, "ETH"),
    ).toBeNull();
  });

  it("refuses a receiver filter on the trigger", () => {
    // The normal layout prints `to` after `account` and before `value`.
    const yaml = buildReimburseDsl(HALF_BACK).replace(
      '      value: "1..500 USDC"\n',
      `      to: "${STRANGER}"\n      value: "1..500 USDC"\n`,
    );
    expect(yaml, "the premise: the filter was added").toContain(`      to: "${STRANGER}"\n`);
    expect(parseReimburseDsl(yaml, "ETH")).toBeNull();
  });

  it("refuses an incoming transfer, a trigger with no account, and a literal amount", () => {
    const yaml = buildReimburseDsl(HALF_BACK);
    expect(parseReimburseDsl(yaml.replace("      type: outgoing_tx\n", "      type: incoming_tx\n"), "ETH")).toBeNull();
    expect(parseReimburseDsl(yaml.replace(`      account: "${PARTNER}"\n`, ""), "ETH")).toBeNull();
    expect(parseReimburseDsl(yaml.replace("trigger.value * 50%", "50 USDC"), "ETH")).toBeNull();
  });

  it("refuses the Builder's email", () => {
    const yaml = buildReimburseDsl({ ...HALF_BACK, notifyByEmail: true }).replace(
      "Your Reimburse automation fired.",
      "Your Builder automation fired.",
    );
    expect(parseReimburseDsl(yaml, "ETH")).toBeNull();
  });
});

describe("the Reimburse rule under the Builder reader", () => {
  it("is the Builder rule of an outgoing trigger on the account and one Send block, while neither emails", () => {
    const yaml = buildReimburseDsl(HALF_BACK);
    const builder: BuilderForm = {
      ruleName: "dapp_reimburse_5afe06",
      trigger: {
        source: "transfer",
        transfer: {
          condition: { kind: "between", min: "1", max: "500" },
          token: "USDC",
          direction: "outgoing",
          account: PARTNER,
          counterparty: null,
        },
        schedule: { cadence: "once", timezone: "UTC", startAt: "", expiresAt: "" },
        price: {
          token: "ETH",
          direction: "above",
          priceUsd: "",
          holdSeconds: 0,
          cooldownSeconds: PRICE_TRIGGER_ONE_SHOT_COOLDOWN_SECONDS,
          expiresAt: "",
        },
      },
      actions: [{ kind: "send", recipients: [{ destination: PARTNER, amount: "50", amountUnit: "percent" }] }],
      notifyByEmail: false,
    };
    // Both readers accept these bytes. The Anafi dapp tries the Reimburse reader
    // before the Builder reader, so the rule opens in the Reimburse tab.
    expect(parseBuilderDsl(yaml, "ETH")).toEqual(builder);
    expect(buildBuilderDsl(builder)).toBe(yaml);
  });

  it("is no Builder rule with the Reimburse email", () => {
    expect(parseBuilderDsl(buildReimburseDsl({ ...HALF_BACK, notifyByEmail: true }), "ETH")).toBeNull();
  });
});
