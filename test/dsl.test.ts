import { bytesToHex } from "viem";
import { describe, expect, it } from "vitest";
import vectors from "./vectors.json";
import { documentWithNotificationEmail, readFeesMethod, singleRuleDocument, splitDocument } from "../src/document";
import {
  buildRoutingDsl,
  dslCommitment,
  dslStagePayload,
  dslUploadPayload,
  FORM_NOTIFY_MESSAGES,
  parseRoutingDsl,
  watchedTokenOf,
} from "../src/dsl";
import { buildDcaDsl, buildLimitDsl, buildSwapDsl, parseDcaDsl, parseLimitDsl, parseSwapDsl } from "../src/exchangeDsl";
import { normalizeDocument } from "../src/normalLayout";
import { buildReimburseDsl, parseReimburseDsl, type ReimburseForm } from "../src/reimburseDsl";
import { buildStandingOrderDsl, parseStandingOrderDsl } from "../src/standingOrderDsl";
import { ANY_WATCHED_TOKEN, PRICE_TRIGGER_ONE_SHOT_COOLDOWN_SECONDS } from "../src/types";
import type {
  DcaForm,
  Hex,
  LimitForm,
  OnChainDsl,
  RoutingForm,
  RoutingToken,
  StandingOrderForm,
  SwapForm,
} from "../src/types";

const ROUTING: RoutingForm = {
  ruleName: "route_incoming",
  notifyByEmail: false,
  token: "USDC",
  condition: { kind: "any" },
  recipients: [{ destination: "0x1111111111111111111111111111111111111111", amount: "50", amountUnit: "USDC" }],
};

const USDC_FEES = { type: "fixed_token", token: "USDC" } as const;

describe("dslCommitment", () => {
  it("matches the Rust vector", () => {
    const { saltHex, yaml, expected } = vectors.dslCommitment;
    expect(dslCommitment(saltHex as `0x${string}`, yaml)).toBe(expected);
  });
});

describe("buildRoutingDsl", () => {
  it("writes and reads a non-native fee method", () => {
    const yaml = buildRoutingDsl(ROUTING, USDC_FEES);
    expect(yaml).toMatch(/^global:\n {2}fees_method:\n {4}type: fixed_token\n {4}token: USDC\nrules:\n/);
    expect(readFeesMethod(yaml)).toEqual(USDC_FEES);
    expect(parseRoutingDsl(yaml, "ETH")).toEqual(ROUTING);
  });

  it("omits the native default", () => {
    expect(buildRoutingDsl(ROUTING)).not.toContain("fees_method");
    expect(readFeesMethod(buildRoutingDsl(ROUTING))).toBeNull();
  });

  it("emits an any-amount rule as an open-upper range naming the token, not a value-less trigger", () => {
    // A value-less `incoming_tx` watches every token the chain carries, not
    // only the selected token. "Any amount" must name the token through
    // `ValueRange::OpenHi`, or unrelated token transfers can fire the rule.
    expect(
      buildRoutingDsl({
        ruleName: "route_incoming",
        notifyByEmail: false,
        token: "USDC",
        condition: { kind: "any" },
        recipients: [
          { destination: "0x1111111111111111111111111111111111111111", amount: "50", amountUnit: "USDC" as const },
        ],
      }),
    ).toBe(
      `rules:\n  route_incoming:\n    trigger:\n      type: incoming_tx\n      value: "0.. USDC"\n    actions:\n      - type: send_one\n        to: "0x1111111111111111111111111111111111111111"\n        value: "50 USDC"\n`,
    );
  });

  it("emits a bounded range for the between condition", () => {
    const yaml = buildRoutingDsl({
      ruleName: "route_incoming",
      notifyByEmail: false,
      token: "USDC",
      condition: { kind: "between", min: "100", max: "500" },
      recipients: [
        { destination: "0x1111111111111111111111111111111111111111", amount: "50", amountUnit: "USDC" as const },
      ],
    });
    expect(yaml).toContain(`      value: "100..500 USDC"`);
  });

  it("emits an open-lower range for the below condition", () => {
    const yaml = buildRoutingDsl({
      ruleName: "route_incoming",
      notifyByEmail: false,
      token: "USDC",
      condition: { kind: "below", max: "500" },
      recipients: [
        { destination: "0x1111111111111111111111111111111111111111", amount: "50", amountUnit: "USDC" as const },
      ],
    });
    expect(yaml).toContain(`      value: "..500 USDC"`);
  });
});

describe("dslUploadPayload", () => {
  it("concatenates the 32-byte salt with the UTF-8 YAML", () => {
    const { saltHex, yaml } = vectors.dslCommitment;
    const salt = saltHex as `0x${string}`;
    const payload = dslUploadPayload(salt, yaml);

    expect(payload.length).toBe(32 + new TextEncoder().encode(yaml).length);
    expect(bytesToHex(payload.slice(0, 32))).toBe(salt);
    expect(new TextDecoder().decode(payload.slice(32))).toBe(yaml);
  });

  it("rejects a salt that is not exactly 32 bytes", () => {
    expect(() => dslUploadPayload("0x1111", "yaml")).toThrow();
  });

  it("rejects a 63-hex-nibble salt instead of silently corrupting it", () => {
    // Regression: viem's hexToBytes left-pads an odd-length hex string with
    // a leading zero nibble rather than rejecting it, so a post-decode
    // `length !== 32` check alone would let a one-nibble-short salt through
    // with its first byte corrupted (e.g. 0x11...1 (63 nibbles) decoding to
    // 0x0111...1 (32 bytes)).
    const salt63 = `0x${"1".repeat(63)}` as `0x${string}`;
    expect(() => dslUploadPayload(salt63, "yaml")).toThrow();
  });
});

describe("dslStagePayload", () => {
  /** The parent a vector entry names, as the SDK's identity: `(0, zero)` is no document. */
  function vectorParent(entry: { parentVersion: string; parentHash: string }): OnChainDsl | null {
    return entry.parentVersion === "0" ? null : { hash: entry.parentHash as Hex, version: Number(entry.parentVersion) };
  }

  it("matches the generated bare-frame vector built on a parent", () => {
    const entry = vectors.dslStagePayload;
    expect(
      bytesToHex(dslStagePayload(entry.adapter as Hex, entry.saltHex as Hex, entry.yaml, vectorParent(entry))),
    ).toBe(entry.expected);
  });

  it("encodes no parent as version 0 and the zero hash, matching the generated vector", () => {
    const entry = vectors.dslStagePayloadNoParent;
    expect(vectorParent(entry)).toBeNull();
    expect(bytesToHex(dslStagePayload(entry.adapter as Hex, entry.saltHex as Hex, entry.yaml, null))).toBe(
      entry.expected,
    );
  });

  it("frames adapter, parent, salt and YAML without changing the commitment preimage", () => {
    const entry = vectors.dslStagePayload;
    const staged = dslStagePayload(entry.adapter as Hex, entry.saltHex as Hex, entry.yaml, vectorParent(entry));
    expect(staged[0]).toBe(0x02);
    expect(bytesToHex(staged.slice(1, 21))).toBe(entry.adapter);
    expect(new DataView(staged.buffer, staged.byteOffset + 21, 8).getBigUint64(0)).toBe(3n);
    expect(bytesToHex(staged.slice(29, 61))).toBe(entry.parentHash);
    expect(bytesToHex(staged.slice(61, 93))).toBe(entry.saltHex);
    expect(new TextDecoder().decode(staged.slice(93))).toBe(entry.yaml);
    expect(dslCommitment(entry.saltHex as Hex, entry.yaml)).toBe(vectors.dslCommitment.expected);
  });

  it("rejects a malformed adapter, salt or parent hash before decoding", () => {
    const { adapter, saltHex } = vectors.dslStagePayload;
    expect(() => dslStagePayload("0x1111", saltHex as Hex, "yaml", null)).toThrow(/adapter/);
    expect(() => dslStagePayload(adapter as Hex, "0x1111", "yaml", null)).toThrow(/salt/);
    expect(() => dslStagePayload(adapter as Hex, saltHex as Hex, "yaml", { hash: "0x22", version: 1 })).toThrow(
      /parent hash/,
    );
  });

  it("refuses a parent version the frame's u64 cannot carry", () => {
    const { adapter, saltHex, parentHash } = vectors.dslStagePayload;
    expect(() =>
      dslStagePayload(adapter as Hex, saltHex as Hex, "yaml", { hash: parentHash as Hex, version: -1 }),
    ).toThrow(/parent version/);
    expect(() =>
      dslStagePayload(adapter as Hex, saltHex as Hex, "yaml", { hash: parentHash as Hex, version: 1.5 }),
    ).toThrow(/parent version/);
  });
});

describe("dslCommitment salt validation", () => {
  it("rejects a salt that is not exactly 32 bytes", () => {
    expect(() => dslCommitment("0x1111", "yaml")).toThrow();
  });

  it("rejects a 63-hex-nibble salt instead of silently corrupting it", () => {
    const salt63 = `0x${"1".repeat(63)}` as `0x${string}`;
    expect(() => dslCommitment(salt63, "yaml")).toThrow();
  });
});

describe("buildRoutingDsl — token and value-less triggers", () => {
  const DEST = "0x1111111111111111111111111111111111111111" as `0x${string}`;
  /** A rule watching `token` and paying one payee in the same token — the
   * single-asset shape these cases are about. */
  const rule = (token: RoutingToken, condition: RoutingForm["condition"]): RoutingForm => ({
    ruleName: "route_incoming",
    notifyByEmail: false,
    token,
    condition,
    recipients: [{ destination: DEST, amount: "10", amountUnit: token }],
  });

  it("omits `value` entirely for `anyTx`, which is what makes it watch the native coin", () => {
    // Not cosmetic: `watched_tokens_for`'s `None` arm resolves to
    // `network.native_token()`, so an omitted `value` is the only spelling that
    // fires on a plain ETH send. Emitting `"0.. ETH"` instead would name a
    // token and take the registry path.
    const yaml = buildRoutingDsl(rule("ETH", { kind: "anyTx" }));
    expect(yaml).toContain("type: incoming_tx");
    expect(yaml).not.toContain('value: "0..');
    // The action still names its amount and token — only the trigger is bare.
    expect(yaml).toContain('value: "10 ETH"');
  });

  it("names the selected token in both the trigger range and the action", () => {
    const yaml = buildRoutingDsl(rule("ETH", { kind: "any" }));
    expect(yaml).toContain('value: "0.. ETH"');
    expect(yaml).toContain('value: "10 ETH"');
  });

  it("still emits a bounded range against the selected token", () => {
    const yaml = buildRoutingDsl(rule("ETH", { kind: "between", min: "1", max: "5" }));
    expect(yaml).toContain('value: "1..5 ETH"');
  });
});

describe("buildRoutingDsl — payee count picks the send form", () => {
  const DEST = "0x1111111111111111111111111111111111111111" as `0x${string}`;
  const DEST2 = "0x2222222222222222222222222222222222222222" as `0x${string}`;

  it("emits send_one for a single payee, not a one-row batch", () => {
    const yaml = buildRoutingDsl({
      ruleName: "r",
      notifyByEmail: false,
      token: "USDC",
      condition: { kind: "any" },
      recipients: [{ destination: DEST, amount: "50", amountUnit: "USDC" }],
    });
    expect(yaml).toContain("- type: send_one");
    expect(yaml).not.toContain("send_batch");
  });

  // `send_batch` is one atomic redemption for the whole list
  // (`core/engine/src/redeem/resolve.rs`), which is the reason a split is one
  // rule with several payees rather than several rules.
  it("emits send_batch with one row per payee once there is more than one", () => {
    const yaml = buildRoutingDsl({
      ruleName: "r",
      notifyByEmail: false,
      token: "USDC",
      condition: { kind: "any" },
      recipients: [
        { destination: DEST, amount: "30", amountUnit: "USDC" },
        { destination: DEST2, amount: "20", amountUnit: "USDC" },
      ],
    });
    expect(yaml).toContain("- type: send_batch");
    expect(yaml).toContain(
      `          - to: "${DEST}"\n            value: "30 USDC"\n          - to: "${DEST2}"\n            value: "20 USDC"\n`,
    );
    expect(yaml).not.toContain("send_one");
  });
});

describe("buildRoutingDsl — a percent payee is a trigger.value expression", () => {
  const DEST = "0x1111111111111111111111111111111111111111" as `0x${string}`;
  const DEST2 = "0x2222222222222222222222222222222222222222" as `0x${string}`;

  // The spelling `core/dsl/examples/04_send_forms.yaml` uses, and one the
  // engine genuinely resolves: `core/engine/src/redeem/resolve.rs` evaluates
  // every payee's value through `eval_amount` against the firing's own
  // `trigger.value`. The percentage names no token on purpose — `eval_amount`
  // keeps the trigger value's symbol, so the share is paid in whatever asset
  // arrived, and a token here would be a second answer to a settled question.
  it("emits `trigger.value * <n>%` with no token beside it", () => {
    const yaml = buildRoutingDsl({
      ruleName: "route_incoming",
      notifyByEmail: false,
      token: "USDC",
      condition: { kind: "any" },
      recipients: [{ destination: DEST, amount: "50", amountUnit: "percent" }],
    });
    expect(yaml).toContain('value: "trigger.value * 50%"');
    // The trigger still names its own token — only the action's value does not.
    expect(yaml).toContain('value: "0.. USDC"');
  });

  it("mixes literal and percent payees in one batch", () => {
    const yaml = buildRoutingDsl({
      ruleName: "split_incoming",
      notifyByEmail: false,
      token: "USDC",
      condition: { kind: "any" },
      recipients: [
        { destination: DEST, amount: "20", amountUnit: "USDC" },
        { destination: DEST2, amount: "12.5", amountUnit: "percent" },
      ],
    });
    expect(yaml).toContain(
      `          - to: "${DEST}"\n            value: "20 USDC"\n          - to: "${DEST2}"\n            value: "trigger.value * 12.5%"\n`,
    );
  });

  // A value-less `incoming_tx` supplies `trigger.value` with the matched
  // transfer's token and amount. A percent payee receives a share in that
  // token. Time triggers supply no `trigger.value`, and validation rejects
  // expressions that read it under those triggers.
  it("is a sound combination with the value-less anyTx trigger", () => {
    const yaml = buildRoutingDsl({
      ruleName: "route_incoming",
      notifyByEmail: false,
      token: "ETH",
      condition: { kind: "anyTx" },
      recipients: [{ destination: DEST, amount: "100", amountUnit: "percent" }],
    });
    expect(yaml).not.toContain('value: "0..');
    expect(yaml).toContain('value: "trigger.value * 100%"');
  });
});

describe("parseRoutingDsl", () => {
  const DEST = "0x1111111111111111111111111111111111111111" as `0x${string}`;
  const DEST2 = "0x2222222222222222222222222222222222222222" as `0x${string}`;
  const DEST3 = "0x3333333333333333333333333333333333333333" as `0x${string}`;

  // The contract that makes seeding the form from the chain safe: whatever the
  // UI can build, this reads back identically. A drift here means a user is
  // shown a rule that differs from the one their wallet runs — and can then
  // "edit" it into something else in one signature.
  it.each<RoutingForm>([
    {
      ruleName: "route_incoming",
      notifyByEmail: false,
      token: "USDC",
      condition: { kind: "any" },
      recipients: [{ destination: DEST, amount: "50", amountUnit: "USDC" }],
    },
    {
      ruleName: "route_incoming",
      notifyByEmail: false,
      token: "ETH",
      condition: { kind: "anyTx" },
      recipients: [{ destination: DEST, amount: "5", amountUnit: "ETH" }],
    },
    {
      ruleName: "large_inflows",
      notifyByEmail: false,
      token: "USDC",
      condition: { kind: "above", min: "1000" },
      recipients: [{ destination: DEST, amount: "10", amountUnit: "USDC" }],
    },
    {
      ruleName: "savings",
      notifyByEmail: false,
      token: "USDC",
      condition: { kind: "below", max: "100" },
      recipients: [{ destination: DEST, amount: "10", amountUnit: "USDC" }],
    },
    {
      ruleName: "route_incoming",
      notifyByEmail: false,
      token: "ETH",
      condition: { kind: "between", min: "1", max: "5" },
      recipients: [{ destination: DEST, amount: "0.5", amountUnit: "ETH" }],
    },
    // Several payees — `send_batch`, which the engine redeems atomically.
    {
      ruleName: "split_incoming",
      notifyByEmail: false,
      token: "USDC",
      condition: { kind: "any" },
      recipients: [
        { destination: DEST, amount: "30", amountUnit: "USDC" },
        { destination: DEST2, amount: "20", amountUnit: "USDC" },
        { destination: DEST3, amount: "1.5", amountUnit: "USDC" },
      ],
    },
    // Watch one asset, pay another — and pay two payees in two different
    // assets. Each recipient's value is resolved on its own by the engine, so
    // nothing here has to agree with anything else.
    {
      ruleName: "mixed",
      notifyByEmail: false,
      token: "USDC",
      condition: { kind: "any" },
      recipients: [
        { destination: DEST, amount: "5", amountUnit: "ETH" },
        { destination: DEST2, amount: "20", amountUnit: "USDC" },
      ],
    },
    // A share of the incoming transfer rather than a literal amount — a
    // `send_one` whose value is a `trigger.value` expression, which has to read
    // back as `"percent"` and not as some token amount.
    {
      ruleName: "route_half",
      notifyByEmail: false,
      token: "USDC",
      condition: { kind: "any" },
      recipients: [{ destination: DEST, amount: "50", amountUnit: "percent" }],
    },
    // A fractional percentage, since the DSL's lexer admits one
    // (`[0-9]{1,19}\.[0-9]{1,18}%`) and truncating it would move money.
    {
      ruleName: "route_sliver",
      notifyByEmail: false,
      token: "ETH",
      condition: { kind: "anyTx" },
      recipients: [{ destination: DEST, amount: "12.5", amountUnit: "percent" }],
    },
    // This batch combines literal amounts in different tokens with a
    // percentage of the transfer. Each row must retain its own amount and unit.
    {
      ruleName: "split_and_share",
      notifyByEmail: false,
      token: "USDC",
      condition: { kind: "between", min: "100", max: "500" },
      recipients: [
        { destination: DEST, amount: "20", amountUnit: "USDC" },
        { destination: DEST2, amount: "50", amountUnit: "percent" },
        { destination: DEST3, amount: "0.25", amountUnit: "ETH" },
      ],
    },
  ])("round-trips $token/$condition.kind", (form) => {
    expect(parseRoutingDsl(buildRoutingDsl(form), "ETH")).toEqual(form);
  });

  // The form's own token follows the caller's chain rather than a baked-in
  // ETH, and `USDT` is an ordinary literal token like any other: the parser
  // reads the SDK vocabulary, not a chain's table, so a symbol X Layer carries
  // no contract for (its Tether is `USDT0`) round-trips all the same. The
  // watched asset is a separate question: a value-less trigger names no token
  // at all, so it watches every one the chain carries rather than that
  // placeholder.
  it("round-trips X Layer's vocabulary under its own native coin", () => {
    const form: RoutingForm = {
      ruleName: "route_incoming",
      notifyByEmail: false,
      token: "OKB",
      condition: { kind: "anyTx" },
      recipients: [{ destination: DEST, amount: "5", amountUnit: "USDT" }],
    };
    const yaml = buildRoutingDsl(form);
    expect(parseRoutingDsl(yaml, "OKB")).toEqual(form);
    expect(watchedTokenOf(yaml, "OKB")).toBe(ANY_WATCHED_TOKEN);
  });

  // Whenever this reader accepts a document, its result re-emits that document
  // byte for byte.
  it.each([
    `rules:\n  r:\n    trigger:\n      type: incoming_tx\n      value: "0.. USDC"\n    actions:\n      - type: send_one\n        to: "${DEST}"\n        value: "50 USDC"\n`,
    `rules:\n  r:\n    trigger:\n      type: incoming_tx\n    actions:\n      - type: send_one\n        to: "${DEST}"\n        value: "trigger.value * 25%"\n`,
    `rules:\n  split:\n    trigger:\n      type: incoming_tx\n      value: "100..500 USDC"\n    actions:\n      - type: send_batch\n        recipients:\n          - to: "${DEST}"\n            value: "30 USDC"\n          - to: "${DEST2}"\n            value: "0.5 ETH"\n`,
  ])("re-emits every document it accepts, byte for byte", (yaml) => {
    const form = parseRoutingDsl(yaml, "ETH");
    expect(form).not.toBeNull();
    expect(buildRoutingDsl(form!)).toBe(yaml);
  });

  // Stray whitespace produces a document that the engine accepts but this
  // reader refuses.
  it("cannot read back a rule whose amount was interpolated with stray whitespace", () => {
    const untrimmed = buildRoutingDsl({
      ruleName: "route_incoming",
      notifyByEmail: false,
      token: "USDC",
      condition: { kind: "any" },
      recipients: [{ destination: DEST, amount: " 5", amountUnit: "USDC" }],
    });
    expect(untrimmed).toContain('value: " 5 USDC"');
    expect(parseRoutingDsl(untrimmed, "ETH")).toBeNull();
  });

  // Only the literal `0..` is the `any` range. Another spelling of a zero
  // minimum is not `above`, which needs a positive minimum, so the rule stays
  // outside the form.
  it("returns null for a zero minimum spelled other than `0..`", () => {
    for (const range of ["0.0.. USDC", "00.. USDC", "0.000.. USDC"]) {
      expect(
        parseRoutingDsl(
          `rules:\n  r:\n    trigger:\n      type: incoming_tx\n      value: "${range}"\n    actions:\n      - type: send_one\n        to: "${DEST}"\n        value: "1 USDC"\n`,
          "ETH",
        ),
      ).toBeNull();
    }
  });

  // These inputs include invalid documents and documents outside the form's
  // supported shapes. The parser must return null instead of a partial form
  // that misrepresents the document.
  it("returns null for a document the form cannot represent", () => {
    // Two rules — the form edits exactly one.
    expect(
      parseRoutingDsl(
        `rules:\n  a:\n    trigger:\n      type: incoming_tx\n    actions:\n      - type: send_one\n        to: "${DEST}"\n        value: "1 USDC"\n  b:\n    trigger:\n      type: incoming_tx\n`,
        "ETH",
      ),
    ).toBeNull();
    // An `at_fixed_time` trigger without its required timestamps.
    expect(
      parseRoutingDsl(
        `rules:\n  r:\n    trigger:\n      type: at_fixed_time\n    actions:\n      - type: send_one\n        to: "${DEST}"\n        value: "1 USDC"\n`,
        "ETH",
      ),
    ).toBeNull();
    // An action that is not a single-recipient send.
    expect(
      parseRoutingDsl(
        `rules:\n  r:\n    trigger:\n      type: incoming_tx\n    actions:\n      - type: notify\n        to: "a@b.c"\n`,
        "ETH",
      ),
    ).toBeNull();
    // Two actions, even though the first is the right shape.
    expect(
      parseRoutingDsl(
        `rules:\n  r:\n    trigger:\n      type: incoming_tx\n    actions:\n      - type: send_one\n        to: "${DEST}"\n        value: "1 USDC"\n      - type: notify\n        to: "a@b.c"\n`,
        "ETH",
      ),
    ).toBeNull();
    // A token outside `RoutingToken` — the form has no control that selects it.
    expect(
      parseRoutingDsl(
        `rules:\n  r:\n    trigger:\n      type: incoming_tx\n    actions:\n      - type: send_one\n        to: "${DEST}"\n        value: "1 DAI"\n`,
        "ETH",
      ),
    ).toBeNull();
    // A `trigger.value` expression the unit picker cannot express: this form
    // offers a percentage of the trigger, not an arbitrary multiple of it, and
    // a bare `trigger.value` (100%) is spelled differently again. Reading
    // either as "some percent" would show a rule that is not the one on chain.
    expect(
      parseRoutingDsl(
        `rules:\n  r:\n    trigger:\n      type: incoming_tx\n    actions:\n      - type: send_one\n        to: "${DEST}"\n        value: "trigger.value * 2"\n`,
        "ETH",
      ),
    ).toBeNull();
    expect(
      parseRoutingDsl(
        `rules:\n  r:\n    trigger:\n      type: incoming_tx\n    actions:\n      - type: send_one\n        to: "${DEST}"\n        value: "trigger.value"\n`,
        "ETH",
      ),
    ).toBeNull();
    expect(parseRoutingDsl("", "ETH")).toBeNull();
  });

  // An extra field makes a partial parse unsafe. A later commit could omit the
  // field and change the rule.
  it("returns null for a document carrying a field this form has no control for", () => {
    const body = `    actions:\n      - type: send_one\n        to: "${DEST}"\n        value: "1 USDC"\n`;
    // `from:` — a legal `incoming_tx` field (`core/dsl/src/build.rs`'s
    // `incoming_tx` arm admits `["type", "from", "value"]`). The rule fires
    // only for that payer; a form with no sender control cannot say so.
    expect(
      parseRoutingDsl(`rules:\n  r:\n    trigger:\n      type: incoming_tx\n      from: "${DEST2}"\n${body}`, "ETH"),
    ).toBeNull();
    // `enabled: false` — a legal rule field (`build_rule` admits
    // `["trigger", "actions", "enabled", "start", "expiry"]`), and the one
    // whose loss is worst: the form would re-commit the rule as enabled.
    expect(
      parseRoutingDsl(`rules:\n  r:\n    enabled: false\n    trigger:\n      type: incoming_tx\n${body}`, "ETH"),
    ).toBeNull();
    // `expiry:` — likewise legal, and likewise silently dropped.
    expect(
      parseRoutingDsl(
        `rules:\n  r:\n    expiry: "2030-01-01T00:00:00Z"\n    trigger:\n      type: incoming_tx\n${body}`,
        "ETH",
      ),
    ).toBeNull();
    // `start:` is the same lifecycle pair's lower bound. Its omission can
    // re-commit a deferred rule as live now.
    expect(
      parseRoutingDsl(
        `rules:\n  r:\n    start: "2030-01-01T00:00:00Z"\n    trigger:\n      type: incoming_tx\n${body}`,
        "ETH",
      ),
    ).toBeNull();
    // A document-level field, which this reader never looked at at all.
    expect(
      parseRoutingDsl(`version: 1\nrules:\n  r:\n    trigger:\n      type: incoming_tx\n${body}`, "ETH"),
    ).toBeNull();
  });

  // One unreadable row condemns the whole batch rather than vanishing from it:
  // a three-payee rule that read back as two would understate what the wallet
  // pays out, and the user could then commit that smaller rule in one
  // signature believing it was what they were already running.
  it("returns null for a batch with one row it cannot read, rather than dropping it", () => {
    const yaml = `rules:\n  r:\n    trigger:\n      type: incoming_tx\n    actions:\n      - type: send_batch\n        recipients:\n          - to: "${DEST}"\n            value: "30 USDC"\n          - to: "${DEST2}"\n            value: "20 USDC"\n          - to: "${DEST3}"\n            value: "min(5 USDC, trigger.value)"\n`;
    expect(parseRoutingDsl(yaml, "ETH")).toBeNull();
  });

  // The same holds for a row the block layout breaks: a `- to:` row is read
  // with the line after it as its `value:`, and a row that does not read so
  // condemns the batch. Each document below is the builder's own output with
  // one row broken.
  it("returns null for a batch row whose `value:` is not the line after its `- to:`", () => {
    const yaml = buildRoutingDsl({
      ruleName: "split",
      notifyByEmail: false,
      token: "USDC",
      condition: { kind: "any" },
      recipients: [
        { destination: DEST, amount: "30", amountUnit: "USDC" },
        { destination: DEST2, amount: "20", amountUnit: "USDC" },
      ],
    });
    const firstRow = `          - to: "${DEST}"\n            value: "30 USDC"\n`;
    const lastValue = `            value: "20 USDC"\n`;
    expect(yaml).toContain(firstRow);
    expect(yaml.endsWith(lastValue)).toBe(true);
    expect(parseRoutingDsl(yaml, "ETH")).not.toBeNull();
    // A row missing its `value:`.
    expect(parseRoutingDsl(yaml.replace(firstRow, `          - to: "${DEST}"\n`), "ETH")).toBeNull();
    // A row with its keys the other way round.
    expect(
      parseRoutingDsl(yaml.replace(firstRow, `          - value: "30 USDC"\n            to: "${DEST}"\n`), "ETH"),
    ).toBeNull();
    // A trailing `- to:` with nothing after it, with and without its newline.
    const trailingTo = yaml.slice(0, -lastValue.length);
    expect(parseRoutingDsl(trailingTo, "ETH")).toBeNull();
    expect(parseRoutingDsl(trailingTo.slice(0, -1), "ETH")).toBeNull();
  });

  // A rule can watch one asset and pay another. This is an ordinary rule.
  // `RoutingForm.token` is what the trigger watches, and each payee carries
  // its own unit.
  it("reads a rule that watches one token and pays another", () => {
    const mixed = `rules:\n  r:\n    trigger:\n      type: incoming_tx\n      value: "0.. ETH"\n    actions:\n      - type: send_one\n        to: "${DEST}"\n        value: "1 USDC"\n`;
    expect(parseRoutingDsl(mixed, "ETH")).toEqual({
      ruleName: "r",
      notifyByEmail: false,
      token: "ETH",
      condition: { kind: "any" },
      recipients: [{ destination: DEST, amount: "1", amountUnit: "USDC" }],
    });
  });

  // `anyTx` names no token in the document, so the parser uses the native token
  // as the form placeholder. The watched asset remains every token the chain
  // carries.
  it("reports a value-less trigger as watching the native coin", () => {
    const yaml = `rules:\n  r:\n    trigger:\n      type: incoming_tx\n    actions:\n      - type: send_one\n        to: "${DEST}"\n        value: "7 USDC"\n`;
    expect(parseRoutingDsl(yaml, "ETH")).toEqual({
      ruleName: "r",
      notifyByEmail: false,
      token: "ETH",
      condition: { kind: "anyTx" },
      recipients: [{ destination: DEST, amount: "7", amountUnit: "USDC" }],
    });
  });
});

describe("buildRoutingDsl / parseRoutingDsl — bank payees", () => {
  const DEST = "0x1111111111111111111111111111111111111111" as `0x${string}`;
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

  it("emits each bank payee as an off_ramp after the send and before the notify", () => {
    const form: RoutingForm = {
      ruleName: "split",
      notifyByEmail: true,
      token: "EURe",
      condition: { kind: "any" },
      recipients: [
        { destination: "" as `0x${string}`, amount: "50", amountUnit: "percent", bank: LANDLORD },
        { destination: DEST, amount: "10", amountUnit: "EURe" },
      ],
    };
    expect(buildRoutingDsl(form)).toBe(
      [
        "rules:",
        "  split:",
        "    trigger:",
        "      type: incoming_tx",
        '      value: "0.. EURe"',
        "    actions:",
        "      - type: send_one",
        `        to: "${DEST}"`,
        '        value: "10 EURe"',
        "      - type: off_ramp",
        "        to:",
        "          iban: DE89370400440532013000",
        "          first_name: Erika",
        "          last_name: Mustermann",
        "          country: DE",
        '        value: "trigger.value * 50%"',
        "        provider: monerium",
        "        memo: Rent",
        "      - type: notify",
        "        channel: email",
        '        message: "Your Routing automation fired."',
        "",
      ].join("\n"),
    );
  });

  it.each<RoutingForm>([
    // Bank payees alone: no send at all, one off_ramp each.
    {
      ruleName: "sweep",
      notifyByEmail: false,
      token: "EURe",
      condition: { kind: "any" },
      recipients: [
        { destination: "" as `0x${string}`, amount: "100", amountUnit: "EURe", bank: LANDLORD },
        { destination: "" as `0x${string}`, amount: "25", amountUnit: "percent", bank: SAVINGS },
      ],
    },
    // A batch and a bank payee, on-chain rows first as the builder emits them.
    {
      ruleName: "mixed",
      notifyByEmail: true,
      token: "EURe",
      condition: { kind: "below", max: "500" },
      recipients: [
        { destination: DEST, amount: "1", amountUnit: "POL" },
        { destination: DEST, amount: "10", amountUnit: "percent" },
        { destination: "" as `0x${string}`, amount: "12.34", amountUnit: "EURe", bank: SAVINGS },
      ],
    },
  ])("round-trips $ruleName", (form) => {
    expect(parseRoutingDsl(buildRoutingDsl(form), "POL")).toEqual(form);
  });

  const offRampOnly = (value: string) =>
    [
      "rules:",
      "  r:",
      "    trigger:",
      "      type: incoming_tx",
      '      value: "0.. EURe"',
      "    actions:",
      "      - type: off_ramp",
      "        to:",
      "          iban: DE89370400440532013000",
      "          first_name: Erika",
      "          last_name: Mustermann",
      "          country: DE",
      `        value: "${value}"`,
      "        provider: monerium",
      "",
    ].join("\n");

  it("reads a lone off_ramp back as a bank payee", () => {
    expect(parseRoutingDsl(offRampOnly("1500 EURe"), "POL")?.recipients).toEqual([
      { destination: "", amount: "1500", amountUnit: "EURe", bank: { ...LANDLORD, memo: "" } },
    ]);
  });

  it("refuses an off_ramp value in another token, or a bare trigger.value", () => {
    expect(parseRoutingDsl(offRampOnly("5 USDC"), "POL")).toBeNull();
    expect(parseRoutingDsl(offRampOnly("trigger.value"), "POL")).toBeNull();
  });

  it("refuses a send after an off_ramp — the builder never emits that order", () => {
    const lines = offRampOnly("10 EURe").split("\n");
    lines.splice(-1, 0, "      - type: send_one", `        to: "${DEST}"`, '        value: "1 EURe"');
    expect(parseRoutingDsl(lines.join("\n"), "POL")).toBeNull();
  });
});

// The one trigger fact a surface that lets a user *write* the document still
// needs — the asset its balance line is denominated in — for the documents
// `parseRoutingDsl` refuses outright.
describe("watchedTokenOf", () => {
  const DEST = "0x1111111111111111111111111111111111111111" as `0x${string}`;

  it("agrees with `parseRoutingDsl` on every document that names one token", () => {
    for (const condition of [{ kind: "any" } as const, { kind: "below", max: "5" } as const]) {
      for (const token of ["USDC", "ETH"] as RoutingToken[]) {
        const yaml = buildRoutingDsl({
          ruleName: "r",
          notifyByEmail: false,
          token,
          condition,
          recipients: [{ destination: DEST, amount: "1", amountUnit: "USDC" }],
        });
        expect(watchedTokenOf(yaml, "ETH"), yaml).toBe(parseRoutingDsl(yaml, "ETH")?.token);
      }
    }
  });

  // `anyTx` is where the two deliberately differ, and the difference is the
  // point: the form keeps a token so that switching the condition off `anyTx`
  // produces a rule, but the document itself names none — the emitted trigger
  // has no `value:` line — and so watches every token the chain carries. The
  // form's placeholder must not leak out as a claim that only it is watched.
  it("answers `any` for a trigger that names no token, whatever the form holds", () => {
    for (const token of ["USDC", "ETH"] as RoutingToken[]) {
      const yaml = buildRoutingDsl({
        ruleName: "r",
        notifyByEmail: false,
        token,
        condition: { kind: "anyTx" },
        recipients: [{ destination: DEST, amount: "1", amountUnit: "USDC" }],
      });
      expect(yaml.split("actions:")[0], "the emitted trigger carries no value range").not.toContain("value:");
      expect(watchedTokenOf(yaml, "ETH"), yaml).toBe(ANY_WATCHED_TOKEN);
    }
  });

  // The whole point: these are exactly the documents the form declines, and
  // the watched asset is still plainly stated in them.
  it("still answers for a document the form cannot represent", () => {
    const withSenderFilter = `rules:\n  r:\n    trigger:\n      type: incoming_tx\n      from: "${DEST}"\n      value: "1..2 ETH"\n    actions:\n      - type: send_one\n        to: "${DEST}"\n        value: "1 ETH"\n`;
    expect(parseRoutingDsl(withSenderFilter, "ETH"), "the premise: the form really does decline this").toBeNull();
    expect(watchedTokenOf(withSenderFilter, "ETH")).toBe("ETH");
  });

  it("answers null for a trigger that watches no incoming transfer at all", () => {
    const periodic = `rules:\n  r:\n    trigger:\n      type: periodic\n      interval_seconds: 60\n    actions:\n      - type: send_one\n        to: "${DEST}"\n        value: "1 ETH"\n`;
    expect(watchedTokenOf(periodic, "ETH")).toBeNull();
  });

  it("answers null for a range it cannot read, rather than guessing", () => {
    const varRange = `rules:\n  r:\n    trigger:\n      type: incoming_tx\n      value: "$band"\n    actions:\n      - type: send_one\n        to: "${DEST}"\n        value: "1 ETH"\n`;
    expect(watchedTokenOf(varRange, "ETH")).toBeNull();
    expect(watchedTokenOf("no actions here", "ETH")).toBeNull();
  });
});

describe("buildRoutingDsl, scheduled trigger", () => {
  const scheduled: RoutingForm = {
    ruleName: "route_scheduled",
    notifyByEmail: false,
    token: "USDC",
    condition: { kind: "atTime", timestamp: "2026-10-01T09:00:00Z" },
    recipients: [{ destination: "0x1111111111111111111111111111111111111111", amount: "5", amountUnit: "USDC" }],
  };

  // Routing and Swap emit the same one-element `at_fixed_time` timestamp list.
  // A literal `send_one` amount is valid under this trigger. Validation rejects
  // `trigger.value` expressions under a trigger other than `incoming_tx` or `outgoing_tx`.
  it("emits the one-element timestamp list, and no value filter", () => {
    const yaml = buildRoutingDsl(scheduled);
    expect(yaml).toContain("      type: at_fixed_time");
    expect(yaml).toContain('      timestamps: ["2026-10-01T09:00:00Z"]');
    expect(yaml).not.toContain("incoming_tx");
    expect(yaml).not.toContain('value: "0..');
  });

  // The parsed form must emit the identical YAML text, but its token field can
  // differ from the original form. A scheduled trigger names no token, so the
  // parser uses the supplied native token as the form placeholder. The action
  // still names its own token.
  it("reads back byte for byte", () => {
    expect(parseRoutingDsl(buildRoutingDsl(scheduled), "ETH")).toEqual({ ...scheduled, token: "ETH" });
  });

  // The token is not carried in a scheduled document — there is no `value:`
  // to name one — so it reads back as the chain's native symbol, the same
  // fallback `anyTx` takes.
  it("falls back to the chain's native token, which the trigger does not name", () => {
    expect(parseRoutingDsl(buildRoutingDsl(scheduled), "USDC")?.token).toBe("USDC");
  });

  // A multi-instant list is real DSL and not a form this card can show, so it
  // must be refused rather than read as its first instant.
  it("refuses a multi-instant list rather than showing one of them", () => {
    const twoInstants = buildRoutingDsl(scheduled).replace(
      '["2026-10-01T09:00:00Z"]',
      '["2026-10-01T09:00:00Z", "2026-10-02T09:00:00Z"]',
    );
    expect(parseRoutingDsl(twoInstants, "ETH")).toBeNull();
  });
});

describe("the Routing pair and the normal layout", () => {
  const DEST = "0x1111111111111111111111111111111111111111" as `0x${string}`;
  const DEST2 = "0x2222222222222222222222222222222222222222" as `0x${string}`;
  const FORMS: RoutingForm[] = [
    {
      ruleName: "one",
      notifyByEmail: false,
      token: "USDC",
      condition: { kind: "any" },
      recipients: [{ destination: DEST, amount: "50", amountUnit: "USDC" }],
    },
    {
      ruleName: "share",
      notifyByEmail: false,
      token: "ETH",
      condition: { kind: "anyTx" },
      recipients: [{ destination: DEST, amount: "25", amountUnit: "percent" }],
    },
    {
      ruleName: "range",
      notifyByEmail: false,
      token: "USDC",
      condition: { kind: "between", min: "100", max: "500" },
      recipients: [{ destination: DEST, amount: "1", amountUnit: "ETH" }],
    },
    {
      ruleName: "at",
      notifyByEmail: false,
      token: "ETH",
      condition: { kind: "atTime", timestamp: "2027-01-01T10:00:00.000Z" },
      recipients: [{ destination: DEST, amount: "5", amountUnit: "USDC" }],
    },
    {
      ruleName: "split",
      notifyByEmail: false,
      token: "USDC",
      condition: { kind: "below", max: "10" },
      recipients: [
        { destination: DEST, amount: "30", amountUnit: "USDC" },
        { destination: DEST2, amount: "12.5", amountUnit: "percent" },
      ],
    },
  ];

  it.each(FORMS)("emits normal text for $ruleName, and reads it back", (form) => {
    const yaml = buildRoutingDsl(form);
    expect(normalizeDocument(yaml)).toEqual({ ok: true, text: yaml });
    expect(parseRoutingDsl(yaml, "ETH")).toEqual(form);
  });

  // A committed batch in the flow-row layout: the reader takes normal text
  // only, and the normalizer brings the flow rows to it.
  it("reads a batch in the old flow layout once it is normalized", () => {
    const old = `rules:\n  split:\n    trigger:\n      type: incoming_tx\n      value: "100..500 USDC"\n    actions:\n      - type: send_batch\n        recipients:\n          - { to: "${DEST}", value: "30 USDC" }\n          - { to: "${DEST2}", value: "0.5 ETH" }\n`;
    expect(parseRoutingDsl(old, "ETH")).toBeNull();
    const normal = normalizeDocument(old);
    expect(normal.ok && parseRoutingDsl(normal.text, "ETH")).toEqual({
      ruleName: "split",
      notifyByEmail: false,
      token: "USDC",
      condition: { kind: "between", min: "100", max: "500" },
      recipients: [
        { destination: DEST, amount: "30", amountUnit: "USDC" },
        { destination: DEST2, amount: "0.5", amountUnit: "ETH" },
      ],
    });
  });

  // serde_yaml reads an unquoted 160-bit address as a string, so the engine
  // runs this rule; the normalizer quotes it, and the form reads it.
  it("reads an unquoted address once it is normalized", () => {
    const typed = `rules:\n  r:\n    trigger: {type: incoming_tx, value: 0.. USDC}\n    actions:\n      - {type: send_one, to: ${DEST}, value: 50 USDC}\n`;
    const normal = normalizeDocument(typed);
    expect(normal.ok && parseRoutingDsl(normal.text, "ETH")).toEqual({
      ruleName: "r",
      notifyByEmail: false,
      token: "USDC",
      condition: { kind: "any" },
      recipients: [{ destination: DEST, amount: "50", amountUnit: "USDC" }],
    });
  });
});

describe("the Routing rule's email notify", () => {
  const DEST = "0x1111111111111111111111111111111111111111" as `0x${string}`;
  const DEST2 = "0x2222222222222222222222222222222222222222" as `0x${string}`;
  const NOTIFYING: RoutingForm = {
    ruleName: "route_incoming",
    token: "USDC",
    condition: { kind: "any" },
    recipients: [{ destination: DEST, amount: "50", amountUnit: "USDC" }],
    notifyByEmail: true,
  };
  const NOTIFY_LINES = `      - type: notify\n        channel: email\n        message: "${FORM_NOTIFY_MESSAGES.routing}"\n`;

  it("emits the email notify after the send, with the Routing message", () => {
    expect(buildRoutingDsl(NOTIFYING)).toBe(
      `rules:\n  route_incoming:\n    trigger:\n      type: incoming_tx\n      value: "0.. USDC"\n    actions:\n      - type: send_one\n        to: "${DEST}"\n        value: "50 USDC"\n${NOTIFY_LINES}`,
    );
  });

  it("emits no notify while the form's email is off", () => {
    expect(buildRoutingDsl({ ...NOTIFYING, notifyByEmail: false })).not.toContain("notify");
  });

  it.each<RoutingForm>([
    NOTIFYING,
    {
      ...NOTIFYING,
      condition: { kind: "anyTx" },
      token: "ETH",
      recipients: [{ destination: DEST, amount: "25", amountUnit: "percent" }],
    },
    {
      ...NOTIFYING,
      recipients: [
        { destination: DEST, amount: "30", amountUnit: "USDC" },
        { destination: DEST2, amount: "20", amountUnit: "percent" },
      ],
    },
  ])("reads a notifying $condition.kind rule back with the switch on, in normal text", (form) => {
    const yaml = buildRoutingDsl(form);
    expect(normalizeDocument(yaml)).toEqual({ ok: true, text: yaml });
    expect(parseRoutingDsl(yaml, "ETH")).toEqual(form);
  });

  it("reads a notify typed with its keys out of order once it is normalized", () => {
    const typed = buildRoutingDsl(NOTIFYING).replace(
      NOTIFY_LINES,
      `      - message: "${FORM_NOTIFY_MESSAGES.routing}"\n        type: notify\n        channel: email\n`,
    );
    expect(parseRoutingDsl(typed, "ETH")).toBeNull();
    const normal = normalizeDocument(typed);
    expect(normal.ok && parseRoutingDsl(normal.text, "ETH")).toEqual(NOTIFYING);
  });

  // Each is a notify this form did not write, so the form would have to lie
  // about it: another text, another channel, a notify ahead of the send, or a
  // second one. The parser returns null and does not represent that notify as
  // the form's email action.
  it.each([
    ["another message", (yaml: string) => yaml.replace(FORM_NOTIFY_MESSAGES.routing, "An incoming payment was routed")],
    ["another form's message", (yaml: string) => yaml.replace(FORM_NOTIFY_MESSAGES.routing, FORM_NOTIFY_MESSAGES.swap)],
    ["the push channel", (yaml: string) => yaml.replace("channel: email", "channel: push")],
    [
      "the notify before the send",
      (yaml: string) =>
        yaml.replace(`    actions:\n`, `    actions:\n${NOTIFY_LINES}`).replace(new RegExp(`${NOTIFY_LINES}$`), ""),
    ],
    ["two notifies", (yaml: string) => `${yaml}${NOTIFY_LINES}`],
  ])("declines a rule with %s", (_, edit) => {
    const yaml = edit(buildRoutingDsl(NOTIFYING));
    expect(yaml).not.toBe(buildRoutingDsl(NOTIFYING));
    expect(parseRoutingDsl(yaml, "ETH")).toBeNull();
  });
});

describe("the form rules with an email notify, against the Rust vector", () => {
  const vector = vectors.formRulesWithEmailNotify;

  // Rust builds each of these documents with the engine's own DSL crate and
  // finds no sanity warning; the builders must print them byte for byte, under
  // the inbox a commit writes in.
  it("builds each form's rule as the document Rust built", () => {
    const routing: RoutingForm = {
      ruleName: "dapp_routing_5afe01",
      token: "USDC",
      condition: { kind: "any" },
      recipients: [{ destination: "0x1111111111111111111111111111111111111111", amount: "50", amountUnit: "USDC" }],
      notifyByEmail: true,
    };
    const swap: SwapForm = {
      ruleName: "dapp_swap_5afe02",
      trigger: { kind: "any" },
      watchedToken: "USDT",
      amount: "50",
      amountUnit: "percent",
      toToken: "WBTC",
      notifyByEmail: true,
    };
    const dca: DcaForm = {
      ruleName: "dapp_dca_5afe03",
      fromToken: "USDT",
      toToken: "ETH",
      amount: "25",
      cadence: "weekly",
      startAt: "2027-01-04T09:00:00.000Z",
      timezone: "UTC",
      expiresAt: "2027-06-01T00:00:00.000Z",
      notifyByEmail: true,
    };
    const limit: LimitForm = {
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
      expiresAt: "2027-06-01T00:00:00.000Z",
      notifyByEmail: true,
    };
    const standingOrder: StandingOrderForm = {
      ruleName: "dapp_standing_order_5afe05",
      recipients: [{ destination: "0x1111111111111111111111111111111111111111", amount: "1000", amountUnit: "USDC" }],
      cadence: "monthly",
      startAt: "2027-01-01T09:00:00.000Z",
      timezone: "UTC",
      expiresAt: "2028-01-01T09:00:00.000Z",
      notifyByEmail: true,
    };
    const reimburse: ReimburseForm = {
      ruleName: "dapp_reimburse_5afe06",
      account: "0x2222222222222222222222222222222222222222",
      token: "USDC",
      condition: { kind: "between", min: "1", max: "500" },
      percent: "50",
      notifyByEmail: true,
    };
    expect(documentWithNotificationEmail(buildRoutingDsl(routing), vector.inbox)).toBe(vector.routing);
    expect(documentWithNotificationEmail(buildSwapDsl(swap), vector.inbox)).toBe(vector.swap);
    expect(documentWithNotificationEmail(buildDcaDsl(dca), vector.inbox)).toBe(vector.dca);
    expect(documentWithNotificationEmail(buildLimitDsl(limit), vector.inbox)).toBe(vector.limit);
    expect(documentWithNotificationEmail(buildStandingOrderDsl(standingOrder), vector.inbox)).toBe(
      vector.standing_order,
    );
    expect(documentWithNotificationEmail(buildReimburseDsl(reimburse), vector.inbox)).toBe(vector.reimburse);
  });

  it("reads each rule back from its document's slice with the switch on", () => {
    const ruleOf = (document: string) => singleRuleDocument(splitDocument(document)!.rules[0]);
    expect(parseRoutingDsl(ruleOf(vector.routing), "ETH")?.notifyByEmail).toBe(true);
    expect(parseSwapDsl(ruleOf(vector.swap), "USDT")?.notifyByEmail).toBe(true);
    expect(parseDcaDsl(ruleOf(vector.dca))?.notifyByEmail).toBe(true);
    expect(parseLimitDsl(ruleOf(vector.limit))?.notifyByEmail).toBe(true);
    expect(parseStandingOrderDsl(ruleOf(vector.standing_order))?.notifyByEmail).toBe(true);
    expect(parseReimburseDsl(ruleOf(vector.reimburse), "ETH")?.notifyByEmail).toBe(true);
  });
});

describe("the case-kept symbols in a Routing rule", () => {
  const DEST = "0x1111111111111111111111111111111111111111" as `0x${string}`;

  it("round-trips a range and an amount in a dotted symbol", () => {
    const form: RoutingForm = {
      ruleName: "route_incoming",
      notifyByEmail: false,
      token: "USDC.e",
      condition: { kind: "between", min: "1", max: "5" },
      recipients: [{ destination: DEST, amount: "2", amountUnit: "USDC.e" }],
    };
    expect(parseRoutingDsl(buildRoutingDsl(form), "POL")).toEqual(form);
  });

  it("does not read the dot as any character", () => {
    const form: RoutingForm = {
      ruleName: "route_incoming",
      notifyByEmail: false,
      token: "USDC.e",
      condition: { kind: "any" },
      recipients: [{ destination: DEST, amount: "2", amountUnit: "USDC.e" }],
    };
    const yaml = buildRoutingDsl(form).replaceAll("USDC.e", "USDCxe");
    expect(parseRoutingDsl(yaml, "POL")).toBeNull();
  });

  it("reads USDT0 as USDT0, not as USDT followed by a digit", () => {
    const form: RoutingForm = {
      ruleName: "route_incoming",
      notifyByEmail: false,
      token: "USDT0",
      condition: { kind: "any" },
      recipients: [{ destination: DEST, amount: "10", amountUnit: "USDT0" }],
    };
    expect(parseRoutingDsl(buildRoutingDsl(form), "OKB")).toEqual(form);
  });
});

// The form readers have no control for a watched account, so the
// byte-for-byte check refuses a trigger that names one. The account sits
// where the normal layout puts it, so each refusal is the reader's.
describe("the form readers on a trigger that names an account", () => {
  /** The account that each test adds to a trigger, in mixed case. */
  const WATCHED_ACCOUNT = "0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa";

  /** `yaml` with an `account` line under its trigger's `type: <type>` line. */
  function addTriggerAccount(yaml: string, type: string): string {
    const typed = yaml.replace(`      type: ${type}\n`, `      type: ${type}\n      account: "${WATCHED_ACCOUNT}"\n`);
    expect(typed, "the premise: the account line was added").not.toBe(yaml);
    expect(normalizeDocument(typed), "the premise: the account sits where the normal layout puts it").toEqual({
      ok: true,
      text: typed,
    });
    return typed;
  }

  it("refuses a Routing rule on another account, and a Routing rule on an outgoing transfer", () => {
    const yaml = buildRoutingDsl(ROUTING);
    expect(parseRoutingDsl(yaml, "ETH"), "the premise: the rule reads without the account").toEqual(ROUTING);
    expect(parseRoutingDsl(addTriggerAccount(yaml, "incoming_tx"), "ETH")).toBeNull();
    expect(parseRoutingDsl(yaml.replace("      type: incoming_tx\n", "      type: outgoing_tx\n"), "ETH")).toBeNull();
  });

  it("refuses a Swap rule on another account, and a Swap rule on an outgoing transfer", () => {
    const swap: SwapForm = {
      ruleName: "swap_incoming",
      trigger: { kind: "any" },
      watchedToken: "USDC",
      amount: "50",
      amountUnit: "percent",
      toToken: "WBTC",
      notifyByEmail: false,
    };
    const yaml = buildSwapDsl(swap);
    expect(parseSwapDsl(yaml, "ETH"), "the premise: the rule reads without the account").toEqual(swap);
    expect(parseSwapDsl(addTriggerAccount(yaml, "incoming_tx"), "ETH")).toBeNull();
    expect(parseSwapDsl(yaml.replace("      type: incoming_tx\n", "      type: outgoing_tx\n"), "ETH")).toBeNull();
  });

  it("refuses a DCA rule whose trigger names an account", () => {
    const dca: DcaForm = {
      ruleName: "dca_weekly",
      fromToken: "USDT",
      toToken: "ETH",
      amount: "25",
      cadence: "weekly",
      startAt: "2027-01-04T09:00:00.000Z",
      timezone: "UTC",
      expiresAt: "",
      notifyByEmail: false,
    };
    const yaml = buildDcaDsl(dca);
    expect(parseDcaDsl(yaml), "the premise: the rule reads without the account").toEqual(dca);
    expect(parseDcaDsl(addTriggerAccount(yaml, "calendar"))).toBeNull();
  });

  it("refuses a Limit order rule whose trigger names an account", () => {
    const limit: LimitForm = {
      ruleName: "limit_eth",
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
    const yaml = buildLimitDsl(limit);
    expect(parseLimitDsl(yaml), "the premise: the rule reads without the account").toEqual(limit);
    expect(parseLimitDsl(addTriggerAccount(yaml, "price_crossed"))).toBeNull();
  });

  it("refuses a Standing order rule whose trigger names an account", () => {
    const standingOrder: StandingOrderForm = {
      ruleName: "rent_monthly",
      recipients: [{ destination: "0x1111111111111111111111111111111111111111", amount: "1000", amountUnit: "USDC" }],
      cadence: "monthly",
      startAt: "2027-01-01T09:00:00.000Z",
      timezone: "UTC",
      expiresAt: "",
      notifyByEmail: false,
    };
    const yaml = buildStandingOrderDsl(standingOrder);
    expect(parseStandingOrderDsl(yaml), "the premise: the rule reads without the account").toEqual(standingOrder);
    expect(parseStandingOrderDsl(addTriggerAccount(yaml, "calendar"))).toBeNull();
  });
});
