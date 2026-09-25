import { describe, expect, it } from "vitest";
import {
  assembleDocument,
  buildDcaDsl,
  buildRoutingDsl,
  buildSwapDsl,
  documentHasNoRules,
  documentWithNotificationEmail,
  parseDcaDsl,
  parseRoutingDsl,
  parseSwapDsl,
  ruleBodyOfBuilt,
  singleRuleDocument,
  splitDocument,
  type DcaForm,
  type RoutingForm,
  type SwapForm,
} from "../src";

const ROUTING: RoutingForm = {
  ruleName: "dapp_routing_8ff1ae",
  token: "USDC",
  condition: { kind: "any" },
  recipients: [{ destination: "0x1111111111111111111111111111111111111111", amount: "50", amountUnit: "USDC" }],
};

const SWAP: SwapForm = {
  ruleName: "dapp_swap_0a2b3c",
  trigger: { kind: "atTime", timestamp: "2027-01-01T10:00:00.000Z" },
  watchedToken: "USDC",
  amount: "100",
  amountUnit: "USDC",
  toToken: "ETH",
};

const DCA: DcaForm = {
  ruleName: "dapp_dca_9d8e7f",
  fromToken: "USDT",
  toToken: "ETH",
  amount: "25",
  cadence: "daily",
  startAt: "2027-01-01T10:00:00.000Z",
  timezone: "UTC",
  expiresAt: "",
};

/** The three builders' outputs concatenated under one header — the exact
 * document the webapp's assembler produces from three tabs. */
function assembled(): string {
  const rules = [buildRoutingDsl(ROUTING), buildSwapDsl(SWAP), buildDcaDsl(DCA)].map((yaml) => ({
    name: /^ {2}(\w+):/m.exec(yaml)![1],
    body: ruleBodyOfBuilt(yaml),
  }));
  return assembleDocument({ preamble: "", rules, trailer: "" });
}

describe("splitDocument / assembleDocument", () => {
  it("splits an assembled three-rule document back into byte-identical builder outputs", () => {
    const doc = splitDocument(assembled());
    expect(doc).not.toBeNull();
    expect(doc!.rules.map((r) => r.name)).toEqual([ROUTING.ruleName, SWAP.ruleName, DCA.ruleName]);
    // Each slice re-wrapped is exactly what its builder emits, so the strict
    // per-rule readers accept it unchanged.
    expect(singleRuleDocument(doc!.rules[0])).toBe(buildRoutingDsl(ROUTING));
    expect(singleRuleDocument(doc!.rules[1])).toBe(buildSwapDsl(SWAP));
    expect(singleRuleDocument(doc!.rules[2])).toBe(buildDcaDsl(DCA));
    expect(parseRoutingDsl(singleRuleDocument(doc!.rules[0]), "ETH")).not.toBeNull();
    expect(parseSwapDsl(singleRuleDocument(doc!.rules[1]), "USDC")).not.toBeNull();
    expect(parseDcaDsl(singleRuleDocument(doc!.rules[2]))).not.toBeNull();
  });

  it("round-trips byte for byte, preamble and trailer included", () => {
    const yaml = ["# a hand-written preamble", 'variables:', '  savings: "0x2222222222222222222222222222222222222222"', "rules:", ...ruleBodyOfBuilt(buildRoutingDsl(ROUTING)).split("\n").slice(0, -1), "agent_envelope:", "  key: value", ""].join("\n");
    const doc = splitDocument(yaml);
    expect(doc).not.toBeNull();
    expect(doc!.preamble).toContain("savings");
    expect(doc!.trailer).toContain("agent_envelope");
    expect(assembleDocument(doc!)).toBe(yaml);
  });

  it("zero rules assemble as the explicit `rules: {}` the DSL accepts, and split back", () => {
    const empty = assembleDocument({ preamble: "", rules: [], trailer: "" });
    expect(empty).toBe("rules: {}\n");
    const doc = splitDocument(empty);
    expect(doc).toEqual({ preamble: "", rules: [], trailer: "" });
  });

  it("a two-space key inside a preamble block does not open a rule", () => {
    // `global:`'s nested keys sit at two spaces — above `rules:` they are
    // preamble, and the split must not claim them as rules.
    const yaml = ["global:", "  token_allowlist:", "    - USDC", "rules:", ...ruleBodyOfBuilt(buildRoutingDsl(ROUTING)).split("\n").slice(0, -1), ""].join("\n");
    const doc = splitDocument(yaml);
    expect(doc).not.toBeNull();
    expect(doc!.rules.map((r) => r.name)).toEqual([ROUTING.ruleName]);
    expect(assembleDocument(doc!)).toBe(yaml);
  });

  it("declines the shapes it cannot re-assemble byte for byte", () => {
    // No trailing newline.
    expect(splitDocument("rules: {}")).toBeNull();
    // No rules key at all.
    expect(splitDocument('variables:\n  a: "1"\n')).toBeNull();
    // A comment between two rules would be swallowed into a body.
    const commented = ["rules:", ...ruleBodyOfBuilt(buildRoutingDsl(ROUTING)).split("\n").slice(0, -1), "  # not a rule, not a body", ""].join("\n");
    expect(splitDocument(commented)).toBeNull();
    // Content under `rules:` before any rule name.
    expect(splitDocument("rules:\n    stray: 1\n")).toBeNull();
    // Duplicate rule names cannot assemble into a valid document.
    const body = ruleBodyOfBuilt(buildRoutingDsl(ROUTING));
    expect(splitDocument(`rules:\n${body}${body}`)).toBeNull();
  });
});

describe("documentHasNoRules", () => {
  it("reads every spelling of an empty rules mapping as no rules", () => {
    expect(documentHasNoRules("rules: {}\n")).toBe(true);
    // The spellings `splitDocument` declines are still the empty document.
    for (const yaml of ["rules: {}", "rules: {} # no automations\n", "rules: {}\n\n"]) {
      expect(splitDocument(yaml)).toBeNull();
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

  it("replaces only the existing quoted scalar in a block global map", () => {
    const yaml = `global:\n  notification_email: "old@example.test"\n  token_allowlist:\n    - USDC\n${RULES}`;
    const expected = `global:\n  notification_email: "new@example.test"\n  token_allowlist:\n    - USDC\n${RULES}`;
    expect(documentWithNotificationEmail(yaml, "new@example.test")).toBe(expected);
  });

  it("replaces only the scalar inside a flow-style global map", () => {
    const yaml = `global: {notification_email: old@example.test, token_allowlist: [USDC]}\n${RULES}`;
    const expected = `global: {notification_email: "new@example.test", token_allowlist: [USDC]}\n${RULES}`;
    expect(documentWithNotificationEmail(yaml, "new@example.test")).toBe(expected);
  });

  it("replaces only the scalar under four-space indentation", () => {
    const yaml = `global:\n    notification_email: old@example.test\n    token_allowlist:\n        - USDC\n${RULES}`;
    const expected = `global:\n    notification_email: "new@example.test"\n    token_allowlist:\n        - USDC\n${RULES}`;
    expect(documentWithNotificationEmail(yaml, "new@example.test")).toBe(expected);
  });

  it("preserves comments byte for byte around the replaced scalar", () => {
    const yaml = `# owner note\nglobal: # settings\n  notification_email: old@example.test # inbox\n  # keep this comment\n${RULES}`;
    const expected = `# owner note\nglobal: # settings\n  notification_email: "new@example.test" # inbox\n  # keep this comment\n${RULES}`;
    expect(documentWithNotificationEmail(yaml, "new@example.test")).toBe(expected);
  });

  it("inserts one line into a block global map without touching its existing bytes", () => {
    const yaml = `global:\n  token_allowlist: [USDC] # unchanged\n${RULES}`;
    const expected = `global:\n  token_allowlist: [USDC] # unchanged\n  notification_email: "alice+alerts@example.test"\n${RULES}`;
    expect(documentWithNotificationEmail(yaml, "alice+alerts@example.test")).toBe(expected);

    const empty = `global:\n${RULES}`;
    const filled = `global:\n  notification_email: "alice+alerts@example.test"\n${RULES}`;
    expect(documentWithNotificationEmail(empty, "alice+alerts@example.test")).toBe(filled);
  });

  it("inserts a minimal global block before the first top-level key when none exists", () => {
    const yaml = `# document note\n${RULES}`;
    const expected = `# document note\nglobal:\n  notification_email: "alice+alerts@example.test"\n${RULES}`;
    expect(documentWithNotificationEmail(yaml, "alice+alerts@example.test")).toBe(expected);
  });

  it("never reserializes an unrelated integer beyond JavaScript's safe range", () => {
    const yaml =
      `constants: { SCALE_FACTOR: 9007199254740993 }\n` +
      `global:\n  notification_email: old@example.test\n${RULES}`;
    const expected =
      `constants: { SCALE_FACTOR: 9007199254740993 }\n` +
      `global:\n  notification_email: "new@example.test"\n${RULES}`;
    expect(documentWithNotificationEmail(yaml, "new@example.test")).toBe(expected);
  });

  it("fills an empty notification_email value after its colon, keeping its comment", () => {
    const empty = `global:\n  notification_email:\n  token_allowlist: [USDC]\n${RULES}`;
    const filled = `global:\n  notification_email: "new@example.test"\n  token_allowlist: [USDC]\n${RULES}`;
    expect(documentWithNotificationEmail(empty, "new@example.test")).toBe(filled);

    const commented = `global:\n  notification_email: # set me\n${RULES}`;
    const filledCommented = `global:\n  notification_email: "new@example.test" # set me\n${RULES}`;
    expect(documentWithNotificationEmail(commented, "new@example.test")).toBe(filledCommented);
  });

  it("returns a document that already names the email unchanged, however it is quoted", () => {
    const plain = `global:\n  notification_email: new@example.test\n${RULES}`;
    expect(documentWithNotificationEmail(plain, "new@example.test")).toBe(plain);
    const quoted = `global:\n  notification_email: 'new@example.test'\n${RULES}`;
    expect(documentWithNotificationEmail(quoted, "new@example.test")).toBe(quoted);
  });

  it("returns a document naming a case or whitespace variant of the email unchanged", () => {
    const variant = `global:\n  notification_email: " New@Example.Test "\n${RULES}`;
    expect(documentWithNotificationEmail(variant, "new@example.test")).toBe(variant);
    const block = `global:\n  notification_email: |\n    New@Example.Test\n${RULES}`;
    expect(documentWithNotificationEmail(block, "new@example.test")).toBe(block);
  });

  it("refuses layouts it cannot splice safely and non-canonical input", () => {
    expect(() => documentWithNotificationEmail(RULES, " Alice@Example.Test ")).toThrow();
    expect(() => documentWithNotificationEmail(`global: 5\n${RULES}`, "new@example.test")).toThrow();
    expect(() => documentWithNotificationEmail("rules: [unclosed", "new@example.test")).toThrow();
    expect(() =>
      documentWithNotificationEmail(`global: {token_allowlist: [USDC]}\n${RULES}`, "new@example.test"),
    ).toThrow();
    expect(() => documentWithNotificationEmail("{rules: {}}\n", "new@example.test")).toThrow();
    for (const indicator of ["|", ">", "|+"]) {
      const block = `global:\n  notification_email: ${indicator}\n    old@example.test\n\n${RULES}`;
      expect(() => documentWithNotificationEmail(block, "new@example.test"), indicator).toThrow(/block-scalar/);
    }
  });
});
