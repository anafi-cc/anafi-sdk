import { describe, expect, it } from "vitest";
import {
  buildBuilderDsl,
  parseBuilderDsl,
  type BuilderAction,
  type BuilderForm,
  type BuilderPriceTrigger,
  type BuilderTransferDirection,
} from "../src/builderDsl";
import { buildRoutingDsl, FORM_NOTIFY_MESSAGES } from "../src/dsl";
import { buildDcaDsl, buildLimitDsl, buildSwapDsl } from "../src/exchangeDsl";
import { readFeesMethod } from "../src/document";
import { PRICE_TRIGGER_ONE_SHOT_COOLDOWN_SECONDS, type Hex } from "../src/types";

const PAYEE_A = "0x1111111111111111111111111111111111111111" as Hex;
const PAYEE_B = "0x2222222222222222222222222222222222222222" as Hex;
/** Another account that a transfer trigger watches, in mixed case, as a checksummed address is typed. */
const WATCHED_ACCOUNT = "0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa";
const LANDLORD = {
  iban: "DE89370400440532013000",
  holder: { kind: "person" as const, firstName: "Erika", lastName: "Mustermann" },
  country: "DE",
  memo: "Rent",
};
const SAVINGS = {
  iban: "GB82WEST12345698765432",
  holder: { kind: "company" as const, companyName: "Musterhaus GmbH" },
  country: "GB",
  memo: "",
};

const SEND_60_TO_A: BuilderAction = {
  kind: "send",
  recipients: [{ destination: PAYEE_A, amount: "60", amountUnit: "percent" }],
};
const SEND_40_TO_B: BuilderAction = {
  kind: "send",
  recipients: [{ destination: PAYEE_B, amount: "40", amountUnit: "percent" }],
};

/** The price half the reader fills in for `ETH` when a price does not fire the rule. */
const NO_PRICE_ON_ETH: BuilderPriceTrigger = {
  token: "ETH",
  direction: "above",
  priceUsd: "",
  holdSeconds: 0,
  cooldownSeconds: PRICE_TRIGGER_ONE_SHOT_COOLDOWN_SECONDS,
  expiresAt: "",
};

/** Any USDC fires the rule; the other halves are the placeholders the reader fills in. */
const ON_USDC: BuilderForm["trigger"] = {
  source: "transfer",
  transfer: { condition: { kind: "any" }, token: "USDC", direction: "incoming", account: null, counterparty: null },
  schedule: { cadence: "once", timezone: "UTC", startAt: "", expiresAt: "" },
  price: NO_PRICE_ON_ETH,
};

/** A daily schedule; the other halves are the placeholders the reader fills in for `ETH`. */
const DAILY: BuilderForm["trigger"] = {
  source: "schedule",
  transfer: { condition: { kind: "any" }, token: "ETH", direction: "incoming", account: null, counterparty: null },
  schedule: {
    cadence: "daily",
    timezone: "Europe/Berlin",
    startAt: "2026-12-01T08:00:00.000Z",
    expiresAt: "2027-01-01T08:00:00.000Z",
  },
  price: NO_PRICE_ON_ETH,
};

/** ETH above $5,000 for 5 minutes, once; the other halves are the placeholders the reader fills in for `ETH`. */
const ETH_ABOVE_5000: BuilderForm["trigger"] = {
  source: "price",
  transfer: { condition: { kind: "any" }, token: "ETH", direction: "incoming", account: null, counterparty: null },
  schedule: { cadence: "once", timezone: "UTC", startAt: "", expiresAt: "" },
  price: {
    token: "ETH",
    direction: "above",
    priceUsd: "5000",
    holdSeconds: 300,
    cooldownSeconds: PRICE_TRIGGER_ONE_SHOT_COOLDOWN_SECONDS,
    expiresAt: "",
  },
};

const SPLIT: BuilderForm = {
  ruleName: "split",
  trigger: ON_USDC,
  actions: [SEND_60_TO_A, SEND_40_TO_B],
  notifyByEmail: false,
};

describe("buildBuilderDsl", () => {
  it("emits one send per Send block, in block order, under the incoming_tx trigger", () => {
    expect(buildBuilderDsl(SPLIT)).toBe(
      [
        "rules:",
        "  split:",
        "    trigger:",
        "      type: incoming_tx",
        '      value: "0.. USDC"',
        "    actions:",
        "      - type: send_one",
        `        to: "${PAYEE_A}"`,
        '        value: "trigger.value * 60%"',
        "      - type: send_one",
        `        to: "${PAYEE_B}"`,
        '        value: "trigger.value * 40%"',
        "",
      ].join("\n"),
    );
  });

  it.each([
    { label: "this account", direction: "incoming", account: null, typeLines: ["      type: incoming_tx"] },
    {
      label: "another account",
      direction: "incoming",
      account: WATCHED_ACCOUNT,
      typeLines: ["      type: incoming_tx", `      account: "${WATCHED_ACCOUNT}"`],
    },
    { label: "this account", direction: "outgoing", account: null, typeLines: ["      type: outgoing_tx"] },
    {
      label: "another account",
      direction: "outgoing",
      account: WATCHED_ACCOUNT,
      typeLines: ["      type: outgoing_tx", `      account: "${WATCHED_ACCOUNT}"`],
    },
  ] satisfies { label: string; direction: BuilderTransferDirection; account: string | null; typeLines: string[] }[])(
    "prints an $direction transfer on $label, and reads it back with and without a fee method",
    ({ direction, account, typeLines }) => {
      const form: BuilderForm = {
        ...SPLIT,
        trigger: { ...ON_USDC, transfer: { ...ON_USDC.transfer, direction, account } },
      };
      const yaml = buildBuilderDsl(form);
      expect(yaml).toContain(["    trigger:", ...typeLines, '      value: "0.. USDC"', "    actions:", ""].join("\n"));
      expect(parseBuilderDsl(yaml, "ETH")).toEqual(form);
      expect(parseBuilderDsl(buildBuilderDsl(form, { type: "fixed_token", token: "USDC" }), "ETH")).toEqual(form);
    },
  );

  it("emits one Send block as the bytes the Routing builder emits for the same payees", () => {
    const recipients = [
      { destination: PAYEE_A, amount: "5", amountUnit: "USDC" as const },
      { destination: PAYEE_B, amount: "10", amountUnit: "percent" as const },
      { destination: "" as Hex, amount: "20", amountUnit: "EURe" as const, bank: LANDLORD },
    ];
    const builder = buildBuilderDsl({ ...SPLIT, actions: [{ kind: "send", recipients }] });
    expect(builder).toBe(
      buildRoutingDsl({
        ruleName: "split",
        token: "USDC",
        condition: { kind: "any" },
        recipients,
        notifyByEmail: false,
      }),
    );
  });

  it("emits a schedule and one Swap block as the bytes the DCA builder emits", () => {
    const swap: BuilderAction = { kind: "swap", amount: "100", amountUnit: "USDC", toToken: "WBTC" };
    for (const schedule of [DAILY.schedule, { ...DAILY.schedule, cadence: "once" as const, expiresAt: "" }]) {
      const builder = buildBuilderDsl({
        ruleName: "dca",
        trigger: { ...DAILY, schedule },
        actions: [swap],
        notifyByEmail: false,
      });
      expect(builder).toBe(
        buildDcaDsl({
          ruleName: "dca",
          fromToken: "USDC",
          toToken: "WBTC",
          amount: "100",
          ...schedule,
          notifyByEmail: false,
        }),
      );
    }
  });

  it("emits a share Swap block under anyTx as the bytes the Swap builder emits", () => {
    const builder = buildBuilderDsl({
      ...SPLIT,
      trigger: {
        ...ON_USDC,
        transfer: {
          condition: { kind: "anyTx" },
          token: "USDC",
          direction: "incoming",
          account: null,
          counterparty: null,
        },
      },
      actions: [{ kind: "swap", amount: "50", amountUnit: "percent", toToken: "ETH" }],
    });
    expect(builder).toBe(
      buildSwapDsl({
        ruleName: "split",
        trigger: { kind: "anyTx" },
        watchedToken: "USDC",
        amount: "50",
        amountUnit: "percent",
        toToken: "ETH",
        notifyByEmail: false,
      }),
    );
  });

  it("ends the actions with the Builder email and writes the fee method into global", () => {
    const yaml = buildBuilderDsl({ ...SPLIT, notifyByEmail: true }, { type: "fixed_token", token: "USDC" });
    expect(yaml).toMatch(
      /value: "trigger\.value \* 40%"\n {6}- type: notify\n {8}channel: email\n {8}message: "Your Builder automation fired\."\n$/,
    );
    expect(readFeesMethod(yaml)).toEqual({ type: "fixed_token", token: "USDC" });
  });

  it("emits the price_crossed trigger under the price source, and no bounds", () => {
    const yaml = buildBuilderDsl({
      ...SPLIT,
      trigger: ETH_ABOVE_5000,
      actions: [{ kind: "swap", amount: "1", amountUnit: "ETH", toToken: "USDC" }],
    });
    expect(yaml).toBe(`rules:
  split:
    trigger:
      type: price_crossed
      token: ETH
      direction: above
      price_usd: 5000
      hold_seconds: 300
      cooldown_seconds: 3153600000
    actions:
      - type: exchange
        in: "1 ETH"
        out: USDC
`);
  });

  it("ends a price rule at its end with the rule's expiry, as a Limit order rule does", () => {
    const swap: BuilderAction = { kind: "swap", amount: "1", amountUnit: "ETH", toToken: "USDC" };
    const ending = {
      ...ETH_ABOVE_5000,
      // Any spelling of the instant prints as the same UTC one.
      price: { ...ETH_ABOVE_5000.price, expiresAt: "2026-12-31T22:00:00+01:00" },
    };
    const yaml = buildBuilderDsl({ ...SPLIT, trigger: ending, actions: [swap] });
    expect(yaml).toBe(`rules:
  split:
    trigger:
      type: price_crossed
      token: ETH
      direction: above
      price_usd: 5000
      hold_seconds: 300
      cooldown_seconds: 3153600000
    actions:
      - type: exchange
        in: "1 ETH"
        out: USDC
    expiry: "2026-12-31T21:00:00.000Z"
`);
    expect(yaml).toBe(
      buildLimitDsl({
        ruleName: "split",
        trigger: ETH_ABOVE_5000.price,
        watchedTokenFollows: false,
        amount: "1",
        fromToken: "ETH",
        toToken: "USDC",
        expiresAt: "2026-12-31T21:00:00.000Z",
        notifyByEmail: false,
      }),
    );
    // The end is the price trigger's alone: another source emits no expiry.
    expect(buildBuilderDsl({ ...SPLIT, trigger: { ...ending, source: "transfer" } })).not.toContain("expiry");
  });
});

describe("parseBuilderDsl", () => {
  it("round-trips every trigger shape and block kind the form can hold", () => {
    const forms: BuilderForm[] = [
      SPLIT,
      { ...SPLIT, notifyByEmail: true },
      {
        ...SPLIT,
        trigger: {
          ...ON_USDC,
          transfer: {
            condition: { kind: "anyTx" },
            token: "ETH",
            direction: "incoming",
            account: null,
            counterparty: null,
          },
        },
      },
      {
        ...SPLIT,
        trigger: {
          ...ON_USDC,
          transfer: {
            condition: { kind: "anyTx" },
            token: "ETH",
            direction: "outgoing",
            account: WATCHED_ACCOUNT,
            counterparty: PAYEE_B,
          },
        },
      },
      {
        ...SPLIT,
        trigger: {
          ...ON_USDC,
          transfer: {
            condition: { kind: "between", min: "100", max: "500" },
            token: "USDC",
            direction: "incoming",
            account: null,
            counterparty: PAYEE_A,
          },
        },
      },
      { ...SPLIT, actions: [SEND_60_TO_A, { kind: "swap", amount: "40", amountUnit: "percent", toToken: "WBTC" }] },
      {
        ...SPLIT,
        actions: [
          { kind: "swap", amount: "10", amountUnit: "USDC", toToken: "WBTC" },
          {
            kind: "send",
            recipients: [
              { destination: PAYEE_A, amount: "1", amountUnit: "USDC" },
              { destination: PAYEE_B, amount: "2", amountUnit: "USDC" },
              { destination: "" as Hex, amount: "3", amountUnit: "EURe", bank: SAVINGS },
            ],
          },
        ],
      },
      {
        ...SPLIT,
        trigger: DAILY,
        actions: [
          { kind: "swap", amount: "100", amountUnit: "USDC", toToken: "WBTC" },
          { kind: "send", recipients: [{ destination: PAYEE_A, amount: "5", amountUnit: "USDC" }] },
        ],
      },
      {
        ...SPLIT,
        trigger: { ...DAILY, schedule: { ...DAILY.schedule, cadence: "weekly", expiresAt: "" } },
        actions: [SEND_60_TO_A],
      },
      {
        ...SPLIT,
        trigger: {
          ...DAILY,
          schedule: { cadence: "once", timezone: "UTC", startAt: "2026-12-01T08:00:00.000Z", expiresAt: "" },
        },
        actions: [SEND_60_TO_A],
      },
      {
        ...SPLIT,
        trigger: ETH_ABOVE_5000,
        actions: [{ kind: "swap", amount: "1", amountUnit: "ETH", toToken: "USDC" }],
        notifyByEmail: true,
      },
      {
        ...SPLIT,
        trigger: {
          ...ETH_ABOVE_5000,
          price: {
            token: "USDC.e",
            direction: "below",
            priceUsd: "0.9995",
            holdSeconds: 0,
            cooldownSeconds: 86400,
            expiresAt: "",
          },
        },
        actions: [SEND_60_TO_A],
      },
      {
        ...SPLIT,
        trigger: { ...ETH_ABOVE_5000, price: { ...ETH_ABOVE_5000.price, expiresAt: "2026-12-31T21:00:00.000Z" } },
        actions: [{ kind: "swap", amount: "1", amountUnit: "ETH", toToken: "USDC" }],
      },
    ];
    for (const form of forms) {
      expect(parseBuilderDsl(buildBuilderDsl(form), "ETH")).toEqual(form);
      expect(parseBuilderDsl(buildBuilderDsl(form, { type: "fixed_token", token: "USDC" }), "ETH")).toEqual(form);
    }
  });

  it("reads two adjacent bank-only Send blocks back as one block with the same bytes", () => {
    const bankA: BuilderAction = {
      kind: "send",
      recipients: [{ destination: "" as Hex, amount: "10", amountUnit: "EURe", bank: LANDLORD }],
    };
    const bankB: BuilderAction = {
      kind: "send",
      recipients: [{ destination: "" as Hex, amount: "20", amountUnit: "EURe", bank: SAVINGS }],
    };
    const yaml = buildBuilderDsl({ ...SPLIT, actions: [bankA, bankB] });
    const read = parseBuilderDsl(yaml, "ETH");
    expect(read?.actions).toEqual([{ kind: "send", recipients: [...bankA.recipients, ...bankB.recipients] }]);
    expect(read && buildBuilderDsl(read)).toBe(yaml);
  });

  it("refuses an email that is not the last action, or carries another form's message", () => {
    const yaml = buildBuilderDsl({ ...SPLIT, notifyByEmail: true });
    const notify = `      - type: notify\n        channel: email\n        message: "${FORM_NOTIFY_MESSAGES.builder}"\n`;
    const notifyFirst = yaml.replace(notify, "").replace("    actions:\n", `    actions:\n${notify}`);
    expect(parseBuilderDsl(notifyFirst, "ETH")).toBeNull();
    expect(parseBuilderDsl(yaml.replace(FORM_NOTIFY_MESSAGES.builder, FORM_NOTIFY_MESSAGES.routing), "ETH")).toBeNull();
  });

  it("refuses an action no block emits, a field no control holds, and a periodic trigger", () => {
    const yaml = buildBuilderDsl(SPLIT);
    expect(
      parseBuilderDsl(`${yaml}      - type: notify\n        channel: telegram\n        message: "hi"\n`, "ETH"),
    ).toBeNull();
    // The normal layout prints a key outside its key order after `value`.
    const withMemo = yaml.replace('      value: "0.. USDC"\n', '      value: "0.. USDC"\n      memo: "rent"\n');
    expect(withMemo, "the premise: the field was added").not.toBe(yaml);
    expect(parseBuilderDsl(withMemo, "ETH")).toBeNull();
    expect(
      parseBuilderDsl(
        yaml.replace(
          '      type: incoming_tx\n      value: "0.. USDC"\n',
          "      type: periodic\n      interval_secs: 3600\n",
        ),
        "ETH",
      ),
    ).toBeNull();
  });

  it.each([
    {
      label: "a sender, on this account",
      direction: "incoming",
      account: null,
      triggerLines: ["      type: incoming_tx", '      value: "0.. USDC"', `      from: "${PAYEE_B}"`],
    },
    {
      label: "a sender, on another account",
      direction: "incoming",
      account: WATCHED_ACCOUNT,
      triggerLines: [
        "      type: incoming_tx",
        `      account: "${WATCHED_ACCOUNT}"`,
        '      value: "0.. USDC"',
        `      from: "${PAYEE_B}"`,
      ],
    },
    {
      label: "a recipient, on this account",
      direction: "outgoing",
      account: null,
      triggerLines: ["      type: outgoing_tx", `      to: "${PAYEE_B}"`, '      value: "0.. USDC"'],
    },
    {
      label: "a recipient, on another account",
      direction: "outgoing",
      account: WATCHED_ACCOUNT,
      triggerLines: [
        "      type: outgoing_tx",
        `      account: "${WATCHED_ACCOUNT}"`,
        `      to: "${PAYEE_B}"`,
        '      value: "0.. USDC"',
      ],
    },
  ] satisfies {
    label: string;
    direction: BuilderTransferDirection;
    account: string | null;
    triggerLines: string[];
  }[])("prints $label in the normal layout, and reads it back", ({ direction, account, triggerLines }) => {
    const form: BuilderForm = {
      ...SPLIT,
      trigger: { ...ON_USDC, transfer: { ...ON_USDC.transfer, direction, account, counterparty: PAYEE_B } },
    };
    const yaml = buildBuilderDsl(form);
    expect(yaml).toContain(["    trigger:", ...triggerLines, "    actions:", ""].join("\n"));
    expect(parseBuilderDsl(yaml, "ETH")).toEqual(form);
  });

  it("refuses the other side's party: a recipient on an incoming transfer, a sender on an outgoing one", () => {
    const incoming = buildBuilderDsl(SPLIT);
    // The normal layout prints `to` before `value`, and `from` after it.
    const incomingWithRecipient = incoming.replace(
      '      value: "0.. USDC"\n',
      `      to: "${PAYEE_B}"\n      value: "0.. USDC"\n`,
    );
    expect(incomingWithRecipient, "the premise: the recipient was added").not.toBe(incoming);
    expect(parseBuilderDsl(incomingWithRecipient, "ETH")).toBeNull();
    const outgoing = buildBuilderDsl({
      ...SPLIT,
      trigger: { ...ON_USDC, transfer: { ...ON_USDC.transfer, direction: "outgoing" } },
    });
    const outgoingWithSender = outgoing.replace(
      '      value: "0.. USDC"\n',
      `      value: "0.. USDC"\n      from: "${PAYEE_B}"\n`,
    );
    expect(outgoingWithSender, "the premise: the sender was added").not.toBe(outgoing);
    expect(parseBuilderDsl(outgoingWithSender, "ETH")).toBeNull();
  });

  it("refuses a price trigger with rule bounds or a level the form cannot hold", () => {
    const yaml = buildBuilderDsl({ ...SPLIT, trigger: ETH_ABOVE_5000 });
    expect(parseBuilderDsl(`${yaml}    expiry: "2027-01-01T00:00:00Z"\n`, "ETH")).toBeNull();
    expect(parseBuilderDsl(yaml.replace("price_usd: 5000", "price_usd: 5000.50"), "ETH")).toBeNull();
    expect(
      parseBuilderDsl(
        buildBuilderDsl({ ...SPLIT, trigger: { ...ETH_ABOVE_5000, price: { ...ETH_ABOVE_5000.price, priceUsd: "" } } }),
        "ETH",
      ),
    ).toBeNull();
  });
});
