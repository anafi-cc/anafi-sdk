import { describe, expect, it } from "vitest";
import { DslNumberText, normalizeDocument, printRuleDocument } from "../src";
import { normalTextWithGlobalMap, normalTextWithGlobalString, serdePlainScalarKind } from "../src/normalLayout";

/** Returns the normal text of `text` and fails the test if normalization refuses it. */
function normalizeDocumentOrFail(text: string): string {
  const answer = normalizeDocument(text);
  if (!answer.ok) throw new Error(`refused: ${answer.reason}`);
  return answer.text;
}

/** Returns the refusal reason for `text` and fails the test if normalization accepts it. */
function readDocumentRefusalReason(text: string): string {
  const answer = normalizeDocument(text);
  if (answer.ok) throw new Error(`accepted: ${answer.text}`);
  return answer.reason;
}

const BOM = String.fromCodePoint(0xfeff);

const USER_DOCUMENT = `global:
  notification_email: "mv@Volhovm.com"
rules:
  dapp_routing_adcab4:
    trigger:
      type: incoming_tx
      value: "0.. USDT"
    actions:
      - type: send_one
        to: "0xD8B67F422414ecA7f27195850c172Bfa2B3795e8"
        value: "trigger.value * 95%"
      - type: notify
        channel: email
        message: "Incoming OKB received: 95% forwarded to 0xD8B67F422414ecA7f27195850c172Bfa2B3795e8"
`;

describe("serdePlainScalarKind", () => {
  // Each row is serde_yaml 0.9.34's reading (`de.rs`, `visit_untagged_scalar`).
  it.each([
    ["", "null"],
    ["~", "null"],
    ["Null", "null"],
    ["True", "bool"],
    ["FALSE", "bool"],
    ["yes", "string"],
    ["15", "int"],
    ["-5", "int"],
    ["+5", "int"],
    ["-0", "int"],
    ["0x10", "int"],
    ["-0x10", "int"],
    ["0o17", "int"],
    ["0b101", "int"],
    ["18446744073709551615", "int"],
    ["340282366920938463463374607431768211455", "int"],
    ["340282366920938463463374607431768211456", "float"],
    ["0xD8B67F422414ecA7f27195850c172Bfa2B3795e8", "string"],
    ["0x+5", "string"],
    ["007", "string"],
    ["1e3", "float"],
    ["1.", "float"],
    [".5", "float"],
    [".inf", "float"],
    ["-.Inf", "float"],
    [".NaN", "float"],
    ["inf", "string"],
    ["nan", "string"],
    ["1e400", "string"],
    ["12:30", "string"],
    ["1_000", "string"],
    ["0.. USDT", "string"],
  ])("reads %j as %s", (text, kind) => {
    expect(serdePlainScalarKind(text)).toBe(kind);
  });
});

describe("normalizeDocument", () => {
  it("keeps a document that is already normal byte for byte", () => {
    expect(normalizeDocumentOrFail(USER_DOCUMENT)).toBe(USER_DOCUMENT);
  });

  it("removes comments and blank lines, and fixes indent, quotes and flow style", () => {
    const typed = `# my rules

rules:   # the rules
    r:
        trigger: {type: incoming_tx, value: '1..2 USDC'}
        actions: [{type: send_one, to: "0x1111111111111111111111111111111111111111", value: 5 USDC}]
`;
    expect(normalizeDocumentOrFail(typed)).toBe(`rules:
  r:
    trigger:
      type: incoming_tx
      value: "1..2 USDC"
    actions:
      - type: send_one
        to: "0x1111111111111111111111111111111111111111"
        value: "5 USDC"
`);
  });

  it("adds a missing final newline, and reads CRLF line ends and a leading BOM", () => {
    const expected = "rules:\n  r:\n    trigger:\n      type: incoming_tx\n";
    expect(normalizeDocumentOrFail("rules:\n  r:\n    trigger:\n      type: incoming_tx")).toBe(expected);
    expect(normalizeDocumentOrFail("rules:\r\n  r:\r\n    trigger:\r\n      type: incoming_tx\r\n")).toBe(expected);
    expect(normalizeDocumentOrFail(`${BOM}${expected}`)).toBe(expected);
  });

  it("puts the keys inside a rule in the builders' order, and keeps other orders", () => {
    const typed = `variables: {b: 1, a: 2}
rules:
  second:
    actions:
      - value: "5 USDC"
        to: "0x1111111111111111111111111111111111111111"
        type: send_one
    trigger:
      value: "0.. USDC"
      type: incoming_tx
  first: {trigger: {type: incoming_tx}, actions: []}
`;
    expect(normalizeDocumentOrFail(typed)).toBe(`variables:
  b: 1
  a: 2
rules:
  second:
    trigger:
      type: incoming_tx
      value: "0.. USDC"
    actions:
      - type: send_one
        to: "0x1111111111111111111111111111111111111111"
        value: "5 USDC"
  first:
    trigger:
      type: incoming_tx
    actions: []
`);
  });

  it("puts a transfer trigger's account after its type, then its receiver filter, then its value", () => {
    const typed = `rules:
  r:
    trigger: {value: "1..500 USDC", to: "0x3333333333333333333333333333333333333333", account: "0x2222222222222222222222222222222222222222", type: outgoing_tx}
    actions: [{value: "trigger.value * 50%", to: "0x2222222222222222222222222222222222222222", type: send_one}]
`;
    expect(normalizeDocumentOrFail(typed)).toBe(`rules:
  r:
    trigger:
      type: outgoing_tx
      account: "0x2222222222222222222222222222222222222222"
      to: "0x3333333333333333333333333333333333333333"
      value: "1..500 USDC"
    actions:
      - type: send_one
        to: "0x2222222222222222222222222222222222222222"
        value: "trigger.value * 50%"
`);
  });

  it("keeps each value and type as serde_yaml reads it", () => {
    const typed = `plugins:
  big: 18446744073709551615
  huge: 340282366920938463463374607431768211456
  address: 0xD8B67F422414ecA7f27195850c172Bfa2B3795e8
  binary: 0b101
  leading_zero: 007
  exponent: 1e3
  infinity: .inf
  word_inf: inf
  clock: 12:30
  empty:
  list:
    - 1
    -
    - "x"
`;
    expect(normalizeDocumentOrFail(typed)).toBe(`plugins:
  big: 18446744073709551615
  huge: 340282366920938463463374607431768211456
  address: "0xD8B67F422414ecA7f27195850c172Bfa2B3795e8"
  binary: 0b101
  leading_zero: "007"
  exponent: 1e3
  infinity: .inf
  word_inf: inf
  clock: "12:30"
  empty: null
  list: [1, null, x]
`);
  });

  it("prints every null as null and every boolean in lowercase", () => {
    expect(normalizeDocumentOrFail("a: ~\nb: Null\nc: True\nd: FALSE\n")).toBe("a: null\nb: null\nc: true\nd: false\n");
  });

  it("prints a long string on one line, and escapes the characters serde_yaml refuses raw", () => {
    const long = "word ".repeat(40).trim();
    expect(normalizeDocumentOrFail(`a: "${long}"\n`)).toBe(`a: "${long}"\n`);
    const del = String.fromCodePoint(0x7f);
    expect(normalizeDocumentOrFail(`a: "p${del}q\\u2028r"\n`)).toBe('a: "p\\u007fq\\u2028r"\n');
    expect(normalizeDocumentOrFail('a: "line\\nbreak"\n')).toBe('a: "line\\nbreak"\n');
  });

  it("keeps an escaped NEL, line separator and paragraph separator escaped", () => {
    expect(normalizeDocumentOrFail('a: "p\\u0085q\\Nr\\u2028s\\Lt\\u2029u\\Pv"\n')).toBe(
      'a: "p\\u0085q\\u0085r\\u2028s\\u2028t\\u2029u\\u2029v"\n',
    );
  });

  // libyaml reads each empty line after an escaped line break as a line break
  // (`x\ny` for one, `x\n\ny` for two) where the `yaml` library folds the first
  // of them into a space (`x y`, `x\ny`). With no empty line the two agree on
  // `xy`, and that shape is refused along with the others.
  it.each([
    ["with no empty line after it", 'a: "x\\\n  y"\n'],
    ["with one empty line after it", 'a: "x\\\n\n  y"\n'],
    ["with two empty lines after it", 'a: "x\\\n\n\n  y"\n'],
    ["in a CRLF document", 'a: "x\\\r\n\r\n  y"\r\n'],
    ["in a rule name", 'rules:\n  ? "r\\\n\n    s"\n  : {}\n'],
  ])("refuses an escaped line break in a double-quoted value %s", (_, text) => {
    expect(readDocumentRefusalReason(text)).toBe(
      "The document ends a line inside a double-quoted value with a backslash; write the value on one line.",
    );
  });

  it("keeps folding a double-quoted value's unescaped line breaks, after an escaped backslash too", () => {
    expect(normalizeDocumentOrFail('a: "x\n  y"\n')).toBe('a: "x y"\n');
    expect(normalizeDocumentOrFail('a: "x\n\n  y"\n')).toBe('a: "x\\ny"\n');
    expect(normalizeDocumentOrFail('a: "x\\\\\n\n  y"\n')).toBe('a: "x\\\\\\ny"\n');
  });

  // libyaml copies only the line breaks it reads, so a block value that clips
  // or keeps its final line break reads without one when the text ends with
  // no line break; the `yaml` library adds it.
  it.each([
    ["|", "rules: {}\nx: |\n  abc"],
    [">", "rules: {}\nx: >\n  abc"],
    ["|+", "rules: {}\nx: |+\n  abc"],
    [">+", "rules: {}\nx: >+\n  abc"],
    ["| ending in an indented blank line", "x: |\n  abc\n     "],
    ["|+ holding only blanks", "x: |+\n  "],
    [
      "| in a rule's message",
      "rules:\n  r:\n    trigger: {type: incoming_tx}\n    actions:\n      - type: notify\n        channel: email\n        message: |\n          hello",
    ],
  ])("refuses a block value that ends the text with no line break: %s", (_, text) => {
    expect(readDocumentRefusalReason(text)).toBe(
      "The document ends inside a | or > block value with no line break after its last line; end the block with a line break.",
    );
  });

  it.each([
    ["|", "x: |\n  abc\n", 'x: "abc\\n"\n'],
    [">", "x: >\n  abc\n", 'x: "abc\\n"\n'],
    ["|+", "x: |+\n  abc\n\n", 'x: "abc\\n\\n"\n'],
    [">+", "x: >+\n  abc\n", 'x: "abc\\n"\n'],
    ["|- with no final line break", "x: |-\n  abc", "x: abc\n"],
    ["| with no line after its header", "x: |", 'x: ""\n'],
    ["plain value with no final line break", "x: abc", "x: abc\n"],
    ["double-quoted value with no final line break", 'x: "a b"', 'x: "a b"\n'],
    ["single-quoted value with no final line break", "x: 'a b'", 'x: "a b"\n'],
  ])("keeps a %s as the engine reads it", (_, text, expected) => {
    expect(normalizeDocumentOrFail(text)).toBe(expected);
  });

  // On a line of only spaces, the `yaml` library drops every space before it
  // applies an explicit indentation indicator, where libyaml skips exactly the
  // indicated indent and keeps the rest: each row's engine reading is noted.
  const RULE_BODY = "    trigger: {type: incoming_tx}\n    actions: [{type: notify, channel: email, message: hello}]\n";
  it.each([
    ["|2- value over a line of spaces (engine: two spaces)", "rules: {}\nx: |2-\n    \n"],
    ["|2 value over a line of spaces (engine: two spaces and a line break)", "rules: {}\nx: |2\n    \n"],
    ["|2+ value over a line of spaces (engine: two spaces and a line break)", "rules: {}\nx: |2+\n    \n"],
    [
      "|2+ rule name over a line of spaces (engine: two spaces and a line break)",
      `rules:\n  ? |2+\n      \n  :\n${RULE_BODY}`,
    ],
    ["|2- rule name over a line of spaces (engine: two spaces)", `rules:\n  ? |2-\n      \n  :\n${RULE_BODY}`],
    [
      "|2 rule name over a line of spaces (engine: two spaces and a line break)",
      `rules:\n  ? |2\n      \n  :\n${RULE_BODY}`,
    ],
    [
      "|2- notify message over a line of spaces (engine: two spaces)",
      "rules:\n  r:\n    trigger: {type: incoming_tx}\n    actions:\n      - type: notify\n        channel: email\n        message: |2-\n            \n",
    ],
    ["|2 value with text, which the two read alike", "rules: {}\nx: |2\n  abc\n"],
    [">-1, the digit after the chomping indicator", "rules: {}\nx: >-1\n abc\n"],
  ])("refuses a block value with an indentation digit: %s", (_, text) => {
    expect(readDocumentRefusalReason(text)).toBe(
      "The document gives a | or > block value an indentation digit in its header; remove the digit, or write the value in double quotes.",
    );
  });

  it.each([
    ["| value whose header comment holds a digit", "rules: {}\nx: | # 2 spaces\n  abc\n", 'rules: {}\nx: "abc\\n"\n'],
    [
      "|- rule name",
      `rules:\n  ? |-\n    abc\n  :\n${RULE_BODY}`,
      "rules:\n  abc:\n    trigger:\n      type: incoming_tx\n    actions:\n      - type: notify\n        channel: email\n        message: hello\n",
    ],
  ])("keeps a block value with no indentation digit: %s", (_, text, expected) => {
    expect(normalizeDocumentOrFail(text)).toBe(expected);
  });

  it("refuses a raw NEL in a rule name, which the engine reads as a folded line break", () => {
    const typed = `rules:\n  ? "a${String.fromCodePoint(0x85)}    b"\n  :\n    trigger: {type: incoming_tx}\n    actions: [{type: notify, channel: email, message: hello}]\n`;
    expect(readDocumentRefusalReason(typed)).toBe(
      "The document holds a raw U+0085 character, which the engine reads as a line break; remove it, or write it as \\u0085 inside double quotes.",
    );
  });

  it.each(
    [0x0d, 0x85, 0x2028, 0x2029].flatMap((code) => {
      const raw = String.fromCodePoint(code);
      const name = `U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
      return [
        [name, "a double-quoted value", `a: "x${raw}  y"\n`],
        [name, "a single-quoted value", `a: 'x${raw}  y'\n`],
        [name, "a plain value", `a: x${raw}y\n`],
        [name, "a block literal", `a: |\n  x${raw}y\n`],
        [name, "a comment", `# x${raw}y\na: 1\n`],
      ];
    }),
  )("refuses a raw %s in %s", (name, _, text) => {
    expect(readDocumentRefusalReason(text)).toContain(`raw ${name} character`);
  });

  // Only a carriage return with no line feed after it is refused: before one
  // it is half of a CRLF line end, which normalizes.
  it("says which carriage return it refuses", () => {
    expect(readDocumentRefusalReason('a: "x\ry"\r\n')).toBe(
      "The document holds a raw U+000D character with no line feed after it, which the engine reads as a line break; remove it, or write it as \\u000D inside double quotes.",
    );
  });

  // libyaml skips a U+FEFF at the start of any line, not only as the text's
  // first character, where the `yaml` library keeps it in the key; one
  // inside a line is refused along with them.
  it.each([
    [
      "before a rule name",
      `{rules: {\n${BOM}foo: {trigger: {type: incoming_tx}, actions: [{type: notify, channel: email, message: hello}]}\n}}\n`,
    ],
    ["before the global key", `{rules: {},\n${BOM}global: {notification_email: a@b.c}}\n`],
    ["before the rules key", `{global: {},\n${BOM}rules: {}}\n`],
    ["inside a plain value", `a: x${BOM}y\n`],
  ])("refuses a raw U+FEFF %s", (_, text) => {
    expect(readDocumentRefusalReason(text)).toBe(
      "The document holds a raw U+FEFF character after its first character, which the engine skips at the start of a line; remove it, or write it as \\uFEFF inside double quotes.",
    );
  });

  it("keeps a U+FEFF written as an escape, escaped", () => {
    expect(normalizeDocumentOrFail('a: "x\\uFEFFy"\n')).toBe('a: "x\\ufeffy"\n');
  });

  it("prints a rule key as the rule name the DSL reads", () => {
    expect(normalizeDocumentOrFail("rules:\n  0x10: {}\n  my-rule: {}\n  2fa_forward: {}\n")).toBe(
      'rules:\n  "16": {}\n  "my-rule": {}\n  2fa_forward: {}\n',
    );
  });

  it("accepts %YAML 1.2, !!str, and the markers around one document", () => {
    expect(normalizeDocumentOrFail("%YAML 1.2\n---\na: !!str 5\n...\n")).toBe('a: "5"\n');
  });

  it("prints an empty rules map, and a document with no rules key", () => {
    expect(normalizeDocumentOrFail("rules: {}\n")).toBe("rules: {}\n");
    expect(normalizeDocumentOrFail("agent_envelope:\n  x: 1\n")).toBe("agent_envelope:\n  x: 1\n");
  });

  it("prints the empty mapping as {}", () => {
    expect(normalizeDocumentOrFail("{}")).toBe("{}\n");
    expect(normalizeDocumentOrFail("{}\n")).toBe("{}\n");
  });

  it("states a YAML error on one line, without the parser's trailing colon", () => {
    expect(readDocumentRefusalReason("a: 1\na: 2\n")).toBe(
      "The document is not valid YAML: Map keys must be unique at line 2, column 1",
    );
  });

  it.each([
    ["invalid YAML", "a: [1\n", "not valid YAML"],
    ["a duplicate key", "a: 1\na: 2\n", "not valid YAML"],
    ["a tab in an indent", "a:\n\tb: 1\n", "not valid YAML"],
    ["two documents", "a: 1\n---\nb: 2\n", "not valid YAML"],
    ["an unknown tag", "a: !foo 1\n", "not valid YAML"],
    ["%YAML 1.1", "%YAML 1.1\n---\na: yes\n", "version other than 1.2"],
    ["a %TAG directive", "%TAG !e! tag:example.com,2000:\n---\na: 1\n", "%TAG directive"],
    ["an anchor", "a: &x 1\n", "anchor"],
    ["an alias", "a: &x 1\nb: *x\n", "anchor"],
    ["!!int", 'a: !!int "5"\n', "only !!str"],
    ["a tag on a list", "a: !!seq [1]\n", "only !!str"],
    ["a list at the top", "- 1\n", "must be a mapping"],
    ["a list of rules", "rules: []\n", "`rules:` must hold a mapping"],
    ["a bare rules key", "rules:\n", "`rules:` must hold a mapping"],
    ["a float rule name", "rules:\n  1.5: {}\n", "is not a string or a 64-bit integer"],
    ["a boolean rule name", "rules:\n  true: {}\n", "The rule name true is not a string or a 64-bit integer"],
    ["a null rule name", "rules:\n  ~: {}\n", "The rule name ~ is not a string or a 64-bit integer"],
    ['the rule names 1 and "1"', 'rules:\n  1: {}\n  "1": {}\n', "not valid YAML"],
    ["the rule names 0x10 and 16", "rules:\n  0x10: {}\n  16: {}\n", "Two rules are named 16"],
  ])("refuses %s", (_, text, reason) => {
    expect(readDocumentRefusalReason(text)).toContain(reason);
  });

  it("does not take two long hex keys for one key", () => {
    const a = "0xD8B67F422414ecA7f27195850c172Bfa2B3795e8";
    const b = "0xD8B67F422414ecA7f27195850c172Bfa2B3795e9";
    expect(normalizeDocumentOrFail(`m:\n  ${a}: 1\n  ${b}: 2\n`)).toBe(`m:\n  ${a}: 1\n  ${b}: 2\n`);
  });

  it("is idempotent", () => {
    for (const text of [
      USER_DOCUMENT,
      "rules:\n    r: {trigger: {type: calendar, day_of_week: ['mon'], timezone: UTC}}\n",
      "a:\n  - 1\n  -\n  - x\n",
      "{}",
      "a: [~, True]\n",
    ]) {
      const once = normalizeDocumentOrFail(text);
      expect(normalizeDocumentOrFail(once)).toBe(once);
    }
  });
});

describe("printRuleDocument", () => {
  it("prints a rule in the normal layout, and its output is normal", () => {
    const text = printRuleDocument("dapp_dca_0a2b3c", {
      trigger: { type: "calendar", day_of_week: ["mon"], time_of_day: "09:00", timezone: "UTC" },
      actions: [{ type: "exchange", in: "10 USDT", out: "USDC" }],
      start: "2027-01-04T09:00:00.000Z",
    });
    expect(text).toBe(`rules:
  dapp_dca_0a2b3c:
    trigger:
      type: calendar
      day_of_week: [mon]
      time_of_day: "09:00"
      timezone: UTC
    actions:
      - type: exchange
        in: "10 USDT"
        out: USDC
    start: "2027-01-04T09:00:00.000Z"
`);
    expect(normalizeDocumentOrFail(text)).toBe(text);
  });

  it("prints a number text verbatim as a plain scalar, and refuses one serde_yaml reads as no number", () => {
    const rule = (level: string) => ({ trigger: { type: "price_crossed", price_usd: new DslNumberText(level) } });
    const text = printRuleDocument("r", rule("5000.5"));
    expect(text).toBe("rules:\n  r:\n    trigger:\n      type: price_crossed\n      price_usd: 5000.5\n");
    expect(normalizeDocumentOrFail(text)).toBe(text);
    expect(printRuleDocument("r", rule("12"))).toContain("price_usd: 12\n");
    for (const notNumber of ["", "05", "abc", "null", "1.2.3"])
      expect(() => printRuleDocument("r", rule(notNumber))).toThrow();
  });
});

describe("normalTextWithGlobalString", () => {
  it("fills a null global, whatever its spelling", () => {
    for (const spelling of ["", " ~", " null", " Null"]) {
      expect(normalTextWithGlobalString(`global:${spelling}\nrules: {}\n`, "notification_email", "a@b.c")).toBe(
        'global:\n  notification_email: "a@b.c"\nrules: {}\n',
      );
    }
  });
});

describe("normalTextWithGlobalMap", () => {
  it("sets, replaces, and removes one global map without changing its siblings", () => {
    const rules = "rules: {}\n";
    const usdc = normalTextWithGlobalMap(rules, "fees_method", { type: "fixed_token", token: "USDC" });
    expect(usdc).toBe("global:\n  fees_method:\n    type: fixed_token\n    token: USDC\nrules: {}\n");
    const pol = normalTextWithGlobalMap(usdc, "fees_method", { type: "fixed_token", token: "POL" });
    expect(pol).toContain("    token: POL\n");
    expect(normalTextWithGlobalMap(pol, "fees_method", null)).toBe(rules);

    const withEmail = 'global:\n  notification_email: "a@b.c"\nrules: {}\n';
    const withBoth = normalTextWithGlobalMap(withEmail, "fees_method", { type: "fixed_token", token: "USDC" });
    expect(normalTextWithGlobalMap(withBoth, "fees_method", null)).toBe(withEmail);
  });
});
