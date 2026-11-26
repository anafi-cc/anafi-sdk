import { describe, expect, it } from "vitest";
import vectors from "./vectors.json";
import {
  assembleDocument,
  buildDcaDsl,
  buildRoutingDsl,
  buildSwapDsl,
  documentDestinations,
  documentHasOffRampAction,
  documentTransferFilterAddresses,
  documentHasNoRules,
  documentWithFeesMethod,
  documentActionTokens,
  erc20AllowDocumentTokenSymbols,
  documentNotificationEmail,
  documentWithNotificationEmail,
  normalizeDocument,
  parseDcaDsl,
  parseRoutingDsl,
  parseSwapDsl,
  readFeesMethod,
  ruleBodyOfBuilt,
  singleRuleDocument,
  singleRuleDocumentOfBuilt,
  splitDocument,
  type DcaForm,
  type RoutingForm,
  type SwapForm,
  type RoutingToken,
} from "../src";

const ROUTING: RoutingForm = {
  ruleName: "dapp_routing_8ff1ae",
  notifyByEmail: false,
  token: "USDC",
  condition: { kind: "any" },
  recipients: [{ destination: "0x1111111111111111111111111111111111111111", amount: "50", amountUnit: "USDC" }],
};

const SWAP: SwapForm = {
  ruleName: "dapp_swap_0a2b3c",
  notifyByEmail: false,
  trigger: { kind: "atTime", timestamp: "2027-01-01T10:00:00.000Z" },
  watchedToken: "USDC",
  amount: "100",
  amountUnit: "USDC",
  toToken: "ETH",
};

const DCA: DcaForm = {
  ruleName: "dapp_dca_9d8e7f",
  notifyByEmail: false,
  fromToken: "USDT",
  toToken: "ETH",
  amount: "25",
  cadence: "daily",
  startAt: "2027-01-01T10:00:00.000Z",
  timezone: "UTC",
  expiresAt: "",
};

const USDC_FEES = { type: "fixed_token", token: "USDC" } as const;

/** The three builders' outputs concatenated under one header — the exact
 * document the assembler of the Anafi dapp produces from three tabs. */
function makeMultiRuleDocument(): string {
  const rules = [buildRoutingDsl(ROUTING), buildSwapDsl(SWAP), buildDcaDsl(DCA)].map((yaml) => ({
    name: /^ {2}(\w+):/m.exec(yaml)![1],
    body: ruleBodyOfBuilt(yaml),
  }));
  return assembleDocument({ preamble: "", rules, trailer: "", hasRulesKey: true });
}

describe("splitDocument / assembleDocument", () => {
  it("splits an assembled three-rule document back into byte-identical builder outputs", () => {
    const doc = splitDocument(makeMultiRuleDocument());
    expect(doc).not.toBeNull();
    expect(doc!.rules.map((r) => r.name)).toEqual([ROUTING.ruleName, SWAP.ruleName, DCA.ruleName]);
    // Each slice re-wrapped is exactly what its builder emits, so the strict
    // per-rule readers accept it unchanged.
    expect(singleRuleDocument(doc!.rules[0])).toBe(buildRoutingDsl(ROUTING));
    expect(singleRuleDocument(doc!.rules[1])).toBe(buildSwapDsl(SWAP));
    expect(singleRuleDocument(doc!.rules[2])).toBe(buildDcaDsl(DCA));
    expect(singleRuleDocumentOfBuilt(buildRoutingDsl(ROUTING, { type: "fixed_token", token: "USDC" }))).toBe(
      buildRoutingDsl(ROUTING),
    );
    expect(parseRoutingDsl(singleRuleDocument(doc!.rules[0]), "ETH")).not.toBeNull();
    expect(parseSwapDsl(singleRuleDocument(doc!.rules[1]), "USDC")).not.toBeNull();
    expect(parseDcaDsl(singleRuleDocument(doc!.rules[2]))).not.toBeNull();
  });

  it("carries the preamble and the trailer as normal text", () => {
    const yaml = [
      "# a hand-written preamble",
      "variables:",
      '  savings: "0x2222222222222222222222222222222222222222"',
      "rules:",
      ...ruleBodyOfBuilt(buildRoutingDsl(ROUTING)).split("\n").slice(0, -1),
      "agent_envelope:",
      "  key: value",
      "",
    ].join("\n");
    const doc = splitDocument(yaml);
    expect(doc).not.toBeNull();
    expect(doc!.preamble).toBe('variables:\n  savings: "0x2222222222222222222222222222222222222222"\n');
    expect(doc!.trailer).toBe("agent_envelope:\n  key: value\n");
    expect(assembleDocument(doc!)).toBe(yaml.replace("# a hand-written preamble\n", ""));
  });

  it("zero rules assemble as the explicit `rules: {}` the DSL accepts, and split back", () => {
    const empty = assembleDocument({ preamble: "", rules: [], trailer: "", hasRulesKey: true });
    expect(empty).toBe("rules: {}\n");
    expect(splitDocument(empty)).toEqual({ preamble: "", rules: [], trailer: "", hasRulesKey: true });
  });

  it("a two-space key inside a preamble block does not open a rule", () => {
    // `global:`'s nested keys sit at two spaces — above `rules:` they are
    // preamble, and the split must not claim them as rules.
    const yaml = [
      "global:",
      "  token_allowlist: [USDC]",
      "rules:",
      ...ruleBodyOfBuilt(buildRoutingDsl(ROUTING)).split("\n").slice(0, -1),
      "",
    ].join("\n");
    const doc = splitDocument(yaml);
    expect(doc).not.toBeNull();
    expect(doc!.rules.map((r) => r.name)).toEqual([ROUTING.ruleName]);
    expect(assembleDocument(doc!)).toBe(yaml);
  });

  // The split behind the tab strip derives the same rules from equivalent
  // layouts that the normalizer accepts, because it reads the parsed tree, not the bytes.
  it("splits any layout into the builders' own slices", () => {
    const routing = buildRoutingDsl(ROUTING);
    const typed = [
      "# my rules",
      "",
      "rules:   # the rules",
      `    ${ROUTING.ruleName}:`,
      "        actions:",
      '            - {type: send_one, to: "0x1111111111111111111111111111111111111111", value: 50 USDC}',
      "        trigger: {value: '0.. USDC', type: incoming_tx}",
      "",
    ].join("\r\n");
    for (const layout of [typed, typed.trimEnd(), `${typed}\r\n\r\n`]) {
      const doc = splitDocument(layout);
      expect(doc).not.toBeNull();
      expect(doc!.rules.map(singleRuleDocument)).toEqual([routing]);
    }
  });

  it("splits a document with no rules key into no rules, and adds a block for the first one", () => {
    const envelope = "agent_envelope:\n  key: value\n";
    const doc = splitDocument(envelope);
    expect(doc).toEqual({ preamble: envelope, rules: [], trailer: "", hasRulesKey: false });
    expect(assembleDocument(doc!)).toBe(envelope);
    const withRule = assembleDocument({
      ...doc!,
      rules: [{ name: ROUTING.ruleName, body: ruleBodyOfBuilt(buildRoutingDsl(ROUTING)) }],
    });
    expect(withRule).toBe(`${envelope}${buildRoutingDsl(ROUTING)}`);
  });

  it("assembles the empty mapping back into its normal text", () => {
    const text = assembleDocument(splitDocument("{}")!);
    expect(text).toBe("{}\n");
    expect(normalizeDocument("{}")).toEqual({ ok: true, text });
  });

  it("adds a first rule to the empty mapping as a document of that rule alone", () => {
    const body = ruleBodyOfBuilt(buildRoutingDsl(ROUTING));
    const text = assembleDocument({ ...splitDocument("{}")!, rules: [{ name: ROUTING.ruleName, body }] });
    expect(text).toBe(`rules:\n${body}`);
    expect(normalizeDocument(text)).toEqual({ ok: true, text });
  });

  it("names a rule as the DSL does, whatever its key", () => {
    const doc = splitDocument("rules:\n  my-rule: {}\n  0x10: {}\n  2fa_forward: {}\n");
    expect(doc!.rules.map((r) => r.name)).toEqual(["my-rule", "16", "2fa_forward"]);
    expect(doc!.rules.map((r) => r.body)).toEqual(['  "my-rule": {}\n', '  "16": {}\n', "  2fa_forward: {}\n"]);
  });

  it("answers null only for a text the normalizer refuses", () => {
    expect(splitDocument("rules: [unclosed")).toBeNull();
    expect(splitDocument("rules:\n")).toBeNull();
    // Duplicate rule names cannot assemble into a valid document.
    const body = ruleBodyOfBuilt(buildRoutingDsl(ROUTING));
    expect(splitDocument(`rules:\n${body}${body}`)).toBeNull();
  });
});

describe("document fee method", () => {
  it("keeps fees_method through normal form, split, and assembly", () => {
    const flow = `global: {fees_method: {token: USDC, type: fixed_token}}\nrules: {route: {trigger: {type: incoming_tx}, actions: []}}\n`;
    const normal = normalizeDocument(flow);
    expect(normal.ok).toBe(true);
    const split = splitDocument(normal.ok ? normal.text : "");
    expect(split).not.toBeNull();
    expect(assembleDocument(split!)).toBe(normal.ok ? normal.text : "");
  });

  it("replaces, removes, and validates the method", () => {
    const usdc = documentWithFeesMethod(buildRoutingDsl(ROUTING), USDC_FEES);
    expect(readFeesMethod(usdc)).toEqual(USDC_FEES);
    expect(ruleBodyOfBuilt(usdc)).toBe(ruleBodyOfBuilt(buildRoutingDsl(ROUTING)));
    expect(documentWithFeesMethod(usdc, null)).toBe(buildRoutingDsl(ROUTING));
    expect(readFeesMethod("global:\n  fees_method: USDC\nrules: {}\n")).toBeNull();
    expect(readFeesMethod("global:\n  fees_method:\n    type: fixed_token\n    token: EURC\nrules: {}\n")).toBeNull();
  });
});

describe("documentHasNoRules", () => {
  it("reads every spelling of an empty rules mapping as no rules", () => {
    expect(documentHasNoRules("rules: {}\n")).toBe(true);
    // Every spelling of the empty document splits into no rules.
    for (const yaml of ["rules: {}", "rules: {} # no automations\n", "rules: {}\n\n"]) {
      expect(splitDocument(yaml)).toEqual({ preamble: "", rules: [], trailer: "", hasRulesKey: true });
      expect(documentHasNoRules(yaml)).toBe(true);
    }
    // Keys that run nothing do not add a rule.
    expect(documentHasNoRules('variables:\n  a: "1"\nrules: {}\n')).toBe(true);
  });

  it("reads a document with a rule as having rules", () => {
    expect(documentHasNoRules(buildRoutingDsl(ROUTING))).toBe(false);
  });

  it("answers false for what the DSL refuses", () => {
    // Text that does not parse as YAML.
    expect(documentHasNoRules("rules: {\n")).toBe(false);
    // A bare `rules:` is a YAML null, not an empty mapping.
    expect(documentHasNoRules("rules:\n")).toBe(false);
    // Neither `rules` nor `agent_envelope`.
    expect(documentHasNoRules('variables:\n  a: "1"\n')).toBe(false);
    // A top level that is not a mapping.
    expect(documentHasNoRules("- rules: {}\n")).toBe(false);
  });

  it("follows the DSL on an agent envelope: a missing `rules` beside it is zero rules", () => {
    expect(documentHasNoRules("agent_envelope:\n  x: 1\n")).toBe(true);
    expect(documentHasNoRules("rules: {}\nagent_envelope:\n  x: 1\n")).toBe(true);
  });
});

describe("documentDestinations", () => {
  it("lists every `to` in document order, and never a `to:` inside a string", () => {
    const yaml = [
      "variables:",
      '  savings: "0x4444444444444444444444444444444444444444"',
      "rules:",
      "  pay:",
      "    trigger:",
      "      type: incoming_tx",
      "    actions:",
      "      - type: send_one",
      '        to: "0x1111111111111111111111111111111111111111"',
      '        value: "1 USDC"',
      "      - type: notify",
      "        channel: email",
      '        message: "sent to: 0x2222222222222222222222222222222222222222"',
      "  split:",
      "    trigger:",
      "      type: incoming_tx",
      "    actions:",
      "      - type: send_batch",
      "        recipients:",
      '          - to: "0x3333333333333333333333333333333333333333"',
      '            value: "2 USDC"',
      "          - to: $savings",
      '            value: "3 USDC"',
      "",
    ].join("\n");
    expect(documentDestinations(yaml)).toEqual([
      "0x1111111111111111111111111111111111111111",
      "0x3333333333333333333333333333333333333333",
      "$savings",
    ]);
  });

  it("lists an unquoted address as its text, and answers null for a refused text", () => {
    const unquoted =
      "rules:\n  r:\n    trigger: {type: incoming_tx}\n    actions:\n      - {type: send_one, to: 0x1111111111111111111111111111111111111111, value: 1 USDC}\n";
    expect(documentDestinations(unquoted)).toEqual(["0x1111111111111111111111111111111111111111"]);
    expect(documentDestinations("rules: [unclosed")).toBeNull();
  });

  it("lists only the actions' destinations, never the `to` filter of an `outgoing_tx`", () => {
    const yaml = [
      "rules:",
      "  forward:",
      "    trigger:",
      "      type: outgoing_tx",
      '      to: "0x5555555555555555555555555555555555555555"',
      '      value: "1..5 USDC"',
      "    actions:",
      "      - type: send_one",
      '        to: "0x6666666666666666666666666666666666666666"',
      '        value: "1 USDC"',
      "",
    ].join("\n");
    expect(documentDestinations(yaml)).toEqual(["0x6666666666666666666666666666666666666666"]);
  });
});

describe("documentTransferFilterAddresses", () => {
  it("lists each address filter of a transfer trigger in the normal text's order, with its key", () => {
    const yaml = [
      "rules:",
      "  watch_in:",
      "    trigger:",
      "      type: incoming_tx",
      '      account: "0x1111111111111111111111111111111111111111"',
      '      from: "0x2222222222222222222222222222222222222222"',
      '      value: "1.. USDC"',
      "    actions:",
      "      - type: send_one",
      '        to: "0x9999999999999999999999999999999999999999"',
      '        value: "1 USDC"',
      "  watch_out:",
      "    trigger:",
      "      type: outgoing_tx",
      '      account: "0x3333333333333333333333333333333333333333"',
      "      to: $payee",
      "    actions:",
      "      - type: notify",
      "        channel: email",
      '        message: "from: 0x4444444444444444444444444444444444444444"',
      "",
    ].join("\n");
    expect(documentTransferFilterAddresses(yaml)).toEqual([
      { key: "account", address: "0x1111111111111111111111111111111111111111" },
      { key: "from", address: "0x2222222222222222222222222222222222222222" },
      { key: "account", address: "0x3333333333333333333333333333333333333333" },
      { key: "to", address: "$payee" },
    ]);
  });

  it("reads only the keys the trigger's type filters on, and no other trigger", () => {
    const yaml = [
      "rules:",
      "  wrong_keys:",
      "    trigger:",
      "      type: incoming_tx",
      '      to: "0x5555555555555555555555555555555555555555"',
      "    actions: []",
      "  outbound:",
      "    trigger:",
      "      type: outgoing_tx",
      '      from: "0x6666666666666666666666666666666666666666"',
      "    actions: []",
      "  price:",
      "    trigger:",
      "      type: price_crossed",
      '      account: "0x7777777777777777777777777777777777777777"',
      "    actions: []",
      "",
    ].join("\n");
    expect(documentTransferFilterAddresses(yaml)).toEqual([]);
  });

  it("lists an unquoted address as its text, and answers null for a refused text", () => {
    const unquoted =
      "rules:\n  r:\n    trigger: {type: outgoing_tx, to: 0x1111111111111111111111111111111111111111}\n    actions: []\n";
    expect(documentTransferFilterAddresses(unquoted)).toEqual([
      { key: "to", address: "0x1111111111111111111111111111111111111111" },
    ]);
    expect(documentTransferFilterAddresses("rules: [unclosed")).toBeNull();
  });
});

describe("documentHasOffRampAction", () => {
  const OFF_RAMP = [
    "rules:",
    "  pay_rent:",
    '    trigger: {type: incoming_tx, value: "100.. EURe"}',
    "    actions:",
    "      - type: send_one",
    '        to: "0x1111111111111111111111111111111111111111"',
    '        value: "1 EURe"',
    "      - {type: off_ramp, provider: monerium, value: trigger.value, to: {iban: DE89370400440532013000, company_name: Acme, country: DE}}",
    "",
  ].join("\n");

  it("finds an off_ramp action in any rule, in any layout", () => {
    expect(documentHasOffRampAction(OFF_RAMP)).toBe(true);
    const second = `rules:\n  first:\n    trigger: {type: incoming_tx}\n    actions:\n      - {type: send_one, to: "0x1111111111111111111111111111111111111111", value: 1 USDC}\n${OFF_RAMP.replace("rules:\n", "")}`;
    expect(documentHasOffRampAction(second)).toBe(true);
  });

  // The word in text is not an action: a notify mentioning off_ramp, a rule
  // or variable named after it, and an off_ramp-shaped map outside `actions`.
  it("does not take the word off_ramp outside an action's type for one", () => {
    const mentions = [
      "variables:",
      '  off_ramp: "DE89370400440532013000"',
      "rules:",
      "  off_ramp:",
      "    trigger: {type: incoming_tx}",
      "    actions:",
      '      - {type: notify, channel: email, message: "type: off_ramp — paid by off_ramp"}',
      "",
    ].join("\n");
    expect(documentHasOffRampAction(mentions)).toBe(false);
    expect(documentHasOffRampAction("global:\n  type: off_ramp\nrules: {}\n")).toBe(false);
  });

  it("answers false for a document with no rules and for a refused text", () => {
    expect(documentHasOffRampAction("rules: {}\n")).toBe(false);
    expect(documentHasOffRampAction("rules: [unclosed")).toBe(false);
  });
});

describe("documentWithNotificationEmail", () => {
  const RULES = [
    "rules:",
    "  keep_me:",
    "    trigger:",
    "      type: incoming_tx",
    "    actions:",
    "      - type: notify",
    '        channel: "email"',
    '        message: "hello"',
    "",
  ].join("\n");
  /** {@link RULES} in the normal layout: `email` and `hello` are identifiers, so they print plain. */
  const NORMAL_RULES = RULES.replace('channel: "email"', "channel: email").replace(
    'message: "hello"',
    "message: hello",
  );

  it("replaces the email in a block global map, and returns normal text", () => {
    const yaml = `global:\n  notification_email: "old@example.test"\n  token_allowlist:\n    - USDC\n${RULES}`;
    const expected = `global:\n  notification_email: "new@example.test"\n  token_allowlist: [USDC]\n${NORMAL_RULES}`;
    expect(documentWithNotificationEmail(yaml, "new@example.test")).toBe(expected);
  });

  it("reads a flow-style global, a four-space indent and comments", () => {
    const expected = `global:\n  notification_email: "new@example.test"\n  token_allowlist: [USDC]\n${NORMAL_RULES}`;
    for (const yaml of [
      `global: {notification_email: old@example.test, token_allowlist: [USDC]}\n${RULES}`,
      `global:\n    notification_email: old@example.test\n    token_allowlist:\n        - USDC\n${RULES}`,
      `# owner note\nglobal: # settings\n  notification_email: old@example.test # inbox\n  # keep this comment\n  token_allowlist: [USDC]\n${RULES}`,
    ]) {
      expect(documentWithNotificationEmail(yaml, "new@example.test")).toBe(expected);
    }
  });

  it("adds the email to a global map, an empty global, and a document with none", () => {
    const expected = (email: string, rest = "") => `global:\n${rest}  notification_email: "${email}"\n${NORMAL_RULES}`;
    expect(
      documentWithNotificationEmail(`global:\n  token_allowlist: [USDC] # kept\n${RULES}`, "alice+alerts@example.test"),
    ).toBe(expected("alice+alerts@example.test", "  token_allowlist: [USDC]\n"));
    expect(documentWithNotificationEmail(`global:\n${RULES}`, "alice+alerts@example.test")).toBe(
      expected("alice+alerts@example.test"),
    );
    expect(documentWithNotificationEmail(`# document note\n${RULES}`, "alice+alerts@example.test")).toBe(
      expected("alice+alerts@example.test"),
    );
    expect(documentWithNotificationEmail(`global:\n  notification_email: # set me\n${RULES}`, "new@example.test")).toBe(
      expected("new@example.test"),
    );
  });

  it("reads a flow-style top level and prints it in block style", () => {
    expect(normalizeDocument("{rules: {}}\n")).toEqual({ ok: true, text: "rules: {}\n" });
    expect(documentWithNotificationEmail("{rules: {}}\n", "a@b.c")).toBe(
      'global:\n  notification_email: "a@b.c"\nrules: {}\n',
    );
  });

  it("never reprints an unrelated integer beyond JavaScript's safe range", () => {
    const yaml = `plugins: { SCALE_FACTOR: 9007199254740993 }\nglobal:\n  notification_email: old@example.test\n${RULES}`;
    const expected = `plugins:\n  SCALE_FACTOR: 9007199254740993\nglobal:\n  notification_email: "new@example.test"\n${NORMAL_RULES}`;
    expect(documentWithNotificationEmail(yaml, "new@example.test")).toBe(expected);
  });

  it("keeps a document's own spelling of an email that canonicalizes to the same one", () => {
    for (const [yaml, kept] of [
      [`global:\n  notification_email: new@example.test\n${RULES}`, '"new@example.test"'],
      [`global:\n  notification_email: " New@Example.Test "\n${RULES}`, '" New@Example.Test "'],
      [`global:\n  notification_email: |\n    New@Example.Test\n${RULES}`, '"New@Example.Test\\n"'],
    ]) {
      expect(documentWithNotificationEmail(yaml, "new@example.test")).toBe(
        `global:\n  notification_email: ${kept}\n${NORMAL_RULES}`,
      );
    }
  });

  it("refuses a text the normalizer refuses, a global that is not a map, and non-canonical input", () => {
    expect(() => documentWithNotificationEmail(RULES, " Alice@Example.Test ")).toThrow(/canonical/);
    expect(() => documentWithNotificationEmail(`global: 5\n${RULES}`, "new@example.test")).toThrow(/not a mapping/);
    expect(() => documentWithNotificationEmail("rules: [unclosed", "new@example.test")).toThrow(/not valid YAML/);
  });
});

describe("documentNotificationEmail", () => {
  const RULES =
    "rules:\n  r:\n    trigger:\n      type: incoming_tx\n    actions:\n      - type: notify\n        channel: email\n        message: hello\n";

  it("reads the inbox a document names, in any layout, spelled as written", () => {
    expect(documentNotificationEmail(`global:\n  notification_email: "ana@example.org"\n${RULES}`)).toBe(
      "ana@example.org",
    );
    expect(documentNotificationEmail(`global: {notification_email: Ana@Example.org} # inbox\n${RULES}`)).toBe(
      "Ana@Example.org",
    );
  });

  it("answers null for no inbox, a value that is not a string, and a text the normalizer refuses", () => {
    expect(documentNotificationEmail(RULES)).toBeNull();
    expect(documentNotificationEmail(`global:\n  token_allowlist: [USDC]\n${RULES}`)).toBeNull();
    expect(documentNotificationEmail(`global:\n  notification_email:\n${RULES}`)).toBeNull();
    expect(documentNotificationEmail(`global:\n  notification_email: 5\n${RULES}`)).toBeNull();
    expect(documentNotificationEmail("rules: [unclosed")).toBeNull();
  });
});

describe("documentActionTokens", () => {
  const PAYEE = '"0x1111111111111111111111111111111111111111"';

  /** One rule's indented entry under `rules:`, with `trigger` and `actions` as its indented text. */
  const ruleEntry = (name: string, trigger: string, actions: string): string =>
    `  ${name}:\n    trigger:\n${trigger}    actions:\n${actions}`;
  /** A one-rule document with `trigger` and `actions` as its indented text. */
  const ruleDocument = (name: string, trigger: string, actions: string): string =>
    `rules:\n${ruleEntry(name, trigger, actions)}`;

  /** The fee token comes from `fees_method`, and each literal send names its token once, in first-seen order. */
  it("documentActionTokens reads the fee token and each literal send token", () => {
    const yaml =
      "global:\n  fees_method:\n    type: fixed_token\n    token: USDC\n" +
      ruleDocument(
        "pay_out",
        "      type: incoming_tx\n",
        `      - type: send_one\n        to: ${PAYEE}\n        value: "10 USDT0"\n` +
          `      - type: send_batch\n        recipients:\n          - to: ${PAYEE}\n            value: "1 USDC"\n          - to: ${PAYEE}\n            value: "2 USDT0"\n`,
      );
    expect(documentActionTokens(yaml)).toEqual({
      kind: "named",
      feeToken: "USDC",
      spentTokens: ["USDT0", "USDC"],
      swaps: [],
    });
  });

  /** A share of the trigger value names the token of the `incoming_tx` range it sits under. */
  it("documentActionTokens reads a share under an incoming_tx range", () => {
    const yaml = ruleDocument(
      "share",
      '      type: incoming_tx\n      value: "10.. USDC"\n',
      `      - type: send_one\n        to: ${PAYEE}\n        value: "trigger.value * 50%"\n`,
    );
    expect(documentActionTokens(yaml)).toEqual({ kind: "named", feeToken: null, spentTokens: ["USDC"], swaps: [] });
  });

  /** The bare trigger value under an `incoming_tx` with no range names no token. */
  it("documentActionTokens answers unnamed for trigger.value under a trigger with no range", () => {
    const yaml = ruleDocument(
      "forward_all",
      "      type: incoming_tx\n",
      `      - type: send_one\n        to: ${PAYEE}\n        value: "trigger.value"\n`,
    );
    expect(documentActionTokens(yaml)).toEqual({ kind: "unnamed", rule: "forward_all", actionKind: "send" });
  });

  /** A share of the trigger value names the token of the `outgoing_tx` range it sits under, as the engine reads it. */
  it("documentActionTokens reads a share under an outgoing_tx range", () => {
    const yaml = ruleDocument(
      "reimburse",
      '      type: outgoing_tx\n      value: "0.. USDT0"\n',
      `      - type: send_one\n        to: ${PAYEE}\n        value: "trigger.value * 50%"\n`,
    );
    expect(documentActionTokens(yaml)).toEqual({ kind: "named", feeToken: null, spentTokens: ["USDT0"], swaps: [] });
  });

  /** The bare trigger value under an `outgoing_tx` with no range names no token. */
  it("documentActionTokens answers unnamed for trigger.value under an outgoing_tx with no range", () => {
    const yaml = ruleDocument(
      "reimburse_all",
      "      type: outgoing_tx\n",
      `      - type: send_one\n        to: ${PAYEE}\n        value: "trigger.value"\n`,
    );
    expect(documentActionTokens(yaml)).toEqual({ kind: "unnamed", rule: "reimburse_all", actionKind: "send" });
  });

  /** A value expression other than a literal or a share names no token, even when it holds a token word. */
  it("documentActionTokens answers unnamed for a value expression it cannot read", () => {
    const yaml = ruleDocument(
      "capped",
      '      type: incoming_tx\n      value: "0.. USDC"\n',
      `      - type: send_one\n        to: ${PAYEE}\n        value: "min(trigger.value, 10 USDC)"\n`,
    );
    expect(documentActionTokens(yaml)).toEqual({ kind: "unnamed", rule: "capped", actionKind: "send" });
  });

  /** A `notify` action spends no token, and a document with no `fees_method` has a null fee token. */
  it("documentActionTokens ignores notify and reports a null fee token", () => {
    const yaml = ruleDocument(
      "with_notify",
      "      type: incoming_tx\n",
      `      - type: send_one\n        to: ${PAYEE}\n        value: "5 USDC.e"\n      - type: notify\n        channel: email\n        message: "Sent 5 USDT."\n`,
    );
    expect(documentActionTokens(yaml)).toEqual({ kind: "named", feeToken: null, spentTokens: ["USDC.e"], swaps: [] });
  });

  /** Integer rule names keep document order: rule `10` comes before rule `2`, so its token is first. */
  it("documentActionTokens lists spent tokens in document order under integer rule names", () => {
    const yaml =
      "rules:\n" +
      ruleEntry(
        "10",
        "      type: incoming_tx\n",
        `      - type: send_one\n        to: ${PAYEE}\n        value: "1 USDT0"\n`,
      ) +
      ruleEntry(
        "2",
        "      type: incoming_tx\n",
        `      - type: send_one\n        to: ${PAYEE}\n        value: "1 USDC"\n`,
      );
    expect(documentActionTokens(yaml)).toEqual({
      kind: "named",
      feeToken: null,
      spentTokens: ["USDT0", "USDC"],
      swaps: [],
    });
  });

  /** Integer rule names keep document order: the first unnamed send is in rule `10`, which comes before rule `2`. */
  it("documentActionTokens answers the first unnamed rule in document order under integer rule names", () => {
    const yaml =
      "rules:\n" +
      ruleEntry(
        "10",
        "      type: incoming_tx\n",
        `      - type: send_one\n        to: ${PAYEE}\n        value: "min(trigger.value, 10 USDC)"\n`,
      ) +
      ruleEntry(
        "2",
        "      type: incoming_tx\n",
        `      - type: send_one\n        to: ${PAYEE}\n        value: "trigger.value"\n`,
      );
    expect(documentActionTokens(yaml)).toEqual({ kind: "unnamed", rule: "10", actionKind: "send" });
  });

  /** A text that the normal layout refuses is unreadable, not a document with no actions. */
  it("documentActionTokens answers unreadable for a text the normalizer refuses", () => {
    expect(documentActionTokens("rules: [unclosed")).toEqual({ kind: "unreadable" });
  });

  /** A swap input names its token as a send value does, and each swap keeps its rule, its sold token and its bought token. */
  it("documentActionTokens reads literal and trigger-derived swap inputs, and reads each output", () => {
    const yaml = `global:
  fees_method: {type: fixed_token, token: USDC}
rules:
  literal:
    trigger: {type: at_fixed_time, timestamps: ["2027-01-01T10:00:00Z"]}
    actions:
      - {type: exchange, in: "10 USDT0", out: WBTC}
  share:
    trigger: {type: incoming_tx, value: "0.. USDC"}
    actions:
      - {type: exchange, in: "trigger.value * 50%", out: USDC.e}
`;
    expect(documentActionTokens(yaml)).toEqual({
      kind: "named",
      feeToken: "USDC",
      spentTokens: ["USDT0", "USDC"],
      swaps: [
        { rule: "literal", sold: "USDT0", bought: "WBTC" },
        { rule: "share", sold: "USDC", bought: "USDC.e" },
      ],
    });
  });

  /** The bare trigger value under a trigger with no range names no swap input token. */
  it("documentActionTokens answers unnamed for a swap input whose token cannot be read", () => {
    const yaml = `rules:
  swap_all:
    trigger: {type: incoming_tx}
    actions:
      - {type: exchange, in: "trigger.value", out: WBTC}
`;
    expect(documentActionTokens(yaml)).toEqual({ kind: "unnamed", rule: "swap_all", actionKind: "exchange" });
  });

  /** A swap output outside the routing tokens is `null`, and the swap input still counts as spent. */
  it("documentActionTokens reads a null bought token for an output that is not a routing token", () => {
    const yaml = `rules:
  swap:
    trigger: {type: periodic, interval_seconds: 60}
    actions:
      - {type: exchange, in: "1 USDT0", out: DOGE}
`;
    expect(documentActionTokens(yaml)).toEqual({
      kind: "named",
      feeToken: null,
      spentTokens: ["USDT0"],
      swaps: [{ rule: "swap", sold: "USDT0", bought: null }],
    });
  });

  /** One entry of the shared ERC20Allow token vectors: a document and the token set that the SDK reads from it. */
  type Erc20AllowDocumentTokenVector = {
    name: string;
    yaml: string;
    sdk: { tokens: RoutingToken[] } | "unnamed";
  };

  /** The SDK reads the token set of each shared vector, or `unnamed` when it names no token set. */
  it.each(vectors.erc20AllowDocumentTokens as Erc20AllowDocumentTokenVector[])(
    "$name has the SDK token result from the shared fixture",
    ({ yaml, sdk }) => {
      const read = documentActionTokens(yaml);
      const actual =
        read.kind === "named" && read.feeToken !== null ? { tokens: erc20AllowDocumentTokenSymbols(read) } : "unnamed";
      expect(actual).toEqual(sdk);
    },
  );
});
