import { describe, expect, it } from "vitest";
import {
  assembleDocument,
  buildDcaDsl,
  buildRoutingDsl,
  buildSwapDsl,
  documentHasNoRules,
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
