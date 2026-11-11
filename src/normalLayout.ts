import {
  Document,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  Pair,
  parseDocument,
  Scalar,
  YAMLMap,
  YAMLSeq,
  type ScalarTag,
  type ToStringOptions,
} from "yaml";

/**
 * The normal layout of a DSL document: the one text this package writes for a
 * document, whatever layout its author typed.
 *
 * Every text the dapp compares, splits, reads, shows or commits is normal
 * text, so two documents are the same document exactly when their normal
 * texts are equal — comments, blank lines, indent width, quote style, flow
 * style and the key order inside a rule make no difference. The engine is
 * indifferent to all of them as well: a rule's identity is its parsed content
 * (`core/engine/src/dsl/diff.rs`), never its bytes.
 *
 * What normalizing must never do is change what the engine reads. The engine
 * parses with `serde_yaml` 0.9.34, which reads some plain scalars differently
 * from this package's `yaml` library — an unquoted 160-bit `0x…` address is a
 * string there and an integer here, `0b101` the other way round — so a scalar
 * is classified by {@link serdePlainScalarKind}, a copy of `serde_yaml`'s own
 * rules. A number is printed from its source text, never from a number this
 * library parsed. A null prints as `null` and a boolean as `true` or `false`:
 * `serde_yaml` reads every spelling of each to one value, so one spelling is
 * the normal one.
 */

/** {@link normalizeDocument}'s answer: the normal text, or why there is none. */
export type DocumentNormalization = { ok: true; text: string } | { ok: false; reason: string };

/** How `serde_yaml` reads a plain (unquoted, untagged) scalar. */
export type PlainScalarKind = "null" | "bool" | "int" | "float" | "string";

/** A value a builder hands {@link printRuleDocument}: a string, a safe
 * integer, a number as its decimal text ({@link DslNumberText}), a list, or a
 * map whose keys are in the order the builder wants them. */
export type DslValue = string | number | DslNumberText | readonly DslValue[] | DslMap;

/** A map of {@link DslValue}s. */
export interface DslMap {
  readonly [key: string]: DslValue;
}

/** A number a builder hands {@link printRuleDocument} as its source text,
 * such as `5000.5`, printed verbatim as a plain scalar. The printer refuses a
 * text that `serde_yaml` would not read as an integer or a float. */
export class DslNumberText {
  constructor(readonly numberText: string) {}
}

const U128_MAX = (1n << 128n) - 1n;
const I128_MIN = -(1n << 127n);
const U64_MAX = (1n << 64n) - 1n;
const I64_MIN = -(1n << 63n);
const RADIX_PREFIXES: readonly (readonly [string, RegExp])[] = [
  ["0x", /^[0-9a-fA-F]+$/],
  ["0o", /^[0-7]+$/],
  ["0b", /^[01]+$/],
];

/** `serde_yaml`'s `digits_but_not_number`: a decimal with a leading zero,
 * which it reads as neither an integer nor a float. */
function digitsButNotNumber(text: string): boolean {
  const unsigned = text.replace(/^[-+]/, "");
  return unsigned.length > 1 && unsigned.startsWith("0") && /^[0-9]+$/.test(unsigned);
}

/** The integer `serde_yaml` reads a plain scalar as (`visit_int`: u64, i64,
 * u128, then i128), or `null` when it reads no integer there. */
function serdePlainInteger(text: string): bigint | null {
  const unpositive = text.startsWith("+") ? text.slice(1) : text;
  let unsigned: bigint | null = null;
  // biome-ignore lint/suspicious/noConfusingLabels: the labelled block lets `break unsignedScan` inside the loop skip the decimal read after it.
  unsignedScan: {
    for (const [prefix, digits] of RADIX_PREFIXES) {
      if (!unpositive.startsWith(prefix)) continue;
      const rest = unpositive.slice(prefix.length);
      if (/^[+-]/.test(rest)) break unsignedScan;
      if (digits.test(rest)) {
        unsigned = BigInt(prefix + rest);
        break unsignedScan;
      }
    }
    if (!/^[+-]/.test(unpositive) && !digitsButNotNumber(text) && /^[0-9]+$/.test(unpositive))
      unsigned = BigInt(unpositive);
  }
  if (unsigned !== null && unsigned <= U128_MAX) return unsigned;
  for (const [prefix, digits] of RADIX_PREFIXES) {
    if (!text.startsWith(`-${prefix}`)) continue;
    const rest = text.slice(prefix.length + 1);
    if (digits.test(rest)) {
      const negative = -BigInt(prefix + rest);
      return negative >= I128_MIN ? negative : null;
    }
  }
  if (digitsButNotNumber(text) || !/^[+-]?[0-9]+$/.test(text)) return null;
  const signed = BigInt(text);
  return signed >= I128_MIN && signed <= U128_MAX ? signed : null;
}

/** `serde_yaml`'s `parse_f64`: the three YAML infinity and NaN spellings, or
 * a text Rust's `f64` parse reads as a finite number. */
function isSerdeFloat(text: string): boolean {
  let unpositive = text;
  if (text.startsWith("+")) {
    unpositive = text.slice(1);
    if (/^[+-]/.test(unpositive)) return false;
  }
  if ([".inf", ".Inf", ".INF"].includes(unpositive)) return true;
  if (["-.inf", "-.Inf", "-.INF", ".nan", ".NaN", ".NAN"].includes(text)) return true;
  return /^[+-]?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][+-]?[0-9]+)?$/.test(unpositive) && Number.isFinite(Number(unpositive));
}

/** How `serde_yaml` 0.9.34 reads a plain scalar — its
 * `visit_untagged_scalar`, rule for rule. */
export function serdePlainScalarKind(text: string): PlainScalarKind {
  if (text === "" || text === "~" || text === "null" || text === "Null" || text === "NULL") return "null";
  if (["true", "True", "TRUE", "false", "False", "FALSE"].includes(text)) return "bool";
  if (serdePlainInteger(text) !== null) return "int";
  if (!digitsButNotNumber(text) && isSerdeFloat(text)) return "float";
  return "string";
}

/** Why a text has no normal layout; its message is shown to the user. */
class NormalLayoutRefusal extends Error {}

/** A scalar's finished text, which the `yaml` printer copies unchanged. */
class ScalarText {
  constructor(readonly text: string) {}
}

/** Prints a {@link ScalarText} as its own text and no tag. Only ever used to
 * print: nothing is parsed with it, so `resolve` is never reached. */
const SCALAR_TEXT_TAG: ScalarTag = {
  tag: "tag:anafi.cc,2026:scalar-text",
  default: true,
  identify: (value) => value instanceof ScalarText,
  resolve: (text) => new ScalarText(text),
  stringify: (item) => ((item as Scalar).value as ScalarText).text,
};

const PRINT_OPTIONS: ToStringOptions = {
  lineWidth: 0,
  flowCollectionPadding: false,
  indentSeq: true,
  directives: false,
};

/** A string in double quotes. JSON's escapes are all valid YAML escapes; the
 * characters `serde_yaml`'s parser refuses raw or reads as line breaks — DEL,
 * the C1 controls, U+2028, U+2029 and U+FEFF — are escaped on top. */
function doubleQuoted(text: string): string {
  let quoted = "";
  for (const char of JSON.stringify(text)) {
    const code = char.codePointAt(0)!;
    const escaped = (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 || code === 0xfeff;
    quoted += escaped ? `\\u${code.toString(16).padStart(4, "0")}` : char;
  }
  return quoted;
}

/** A map key's text: plain for a `\w+` name `serde_yaml` reads as a string,
 * double-quoted otherwise. */
function keyText(name: string): string {
  return /^\w+$/.test(name) && serdePlainScalarKind(name) === "string" ? name : doubleQuoted(name);
}

/** A string value's text: plain for an identifier `serde_yaml` reads as a
 * string, double-quoted otherwise. */
function stringText(value: string): string {
  return /^[A-Za-z_]\w*$/.test(value) && serdePlainScalarKind(value) === "string" ? value : doubleQuoted(value);
}

/** A scalar node that prints as exactly `text`. */
const printedScalar = (text: string): Scalar => new Scalar(new ScalarText(text));

const STR_TAG = "tag:yaml.org,2002:str";

/** An escaped line break in a double-quoted scalar's source: a backslash no
 * other backslash escapes, then a line break. libyaml reads each empty line
 * after one as a line break, where the `yaml` library folds the first of them
 * into a space, so the two read such a value differently. */
const ESCAPED_LINE_BREAK = /(?<!\\)(?:\\\\)*\\\r?\n/;

/** Whether `node` is a block scalar that clips or keeps its final line break
 * (no `-` in its header) and whose last line ends the text with no line
 * break. libyaml copies only the line breaks it reads, so it reads no final
 * line break there, where the `yaml` library adds one. A block scalar that
 * stops before a later line always ends in a line break in its source, and
 * one with no line after its header reads as empty in both. */
function isUnterminatedBlockScalar(node: Scalar): boolean {
  const token = node.srcToken;
  if (token?.type !== "block-scalar" || token.source === "" || token.source.endsWith("\n")) return false;
  const header = token.props.find((prop) => prop.type === "block-scalar-header");
  return header !== undefined && "source" in header && !header.source.includes("-");
}

/** Whether `node` is a block scalar whose header carries an explicit
 * indentation indicator (`|2`, `>1-`, `|+3`). On a line holding only spaces
 * the `yaml` library drops every space before applying the indicator, where
 * libyaml skips exactly the indicated indent and keeps the rest as content:
 * `|2-` over a line of four spaces reads as `""` here and `"  "` there. */
function isBlockScalarWithIndentIndicator(node: Scalar): boolean {
  const token = node.srcToken;
  if (token?.type !== "block-scalar") return false;
  const header = token.props.find((prop) => prop.type === "block-scalar-header");
  return header !== undefined && "source" in header && /[1-9]/.test(header.source);
}

/** A parsed scalar as `serde_yaml` reads it: a string with its value, or
 * another kind with its source text. */
type ReadScalar = { kind: "string"; value: string } | { kind: Exclude<PlainScalarKind, "string">; source: string };

/**
 * `node` as `serde_yaml` reads it. A `!!str`, quoted or block scalar reads as
 * a string with its parsed value. A plain scalar is classified by
 * {@link serdePlainScalarKind} and carries its source text, which for a
 * string is its value. Throws the refusal for any tag but `!!str`, for a
 * double-quoted scalar that escapes a line break, and for a block scalar
 * {@link isUnterminatedBlockScalar} or
 * {@link isBlockScalarWithIndentIndicator} matches.
 */
function readScalar(node: Scalar): ReadScalar {
  if (node.tag !== undefined && node.tag !== STR_TAG)
    throw new NormalLayoutRefusal(`The document uses the YAML tag ${node.tag}; only !!str is supported.`);
  if (
    node.type === Scalar.QUOTE_DOUBLE &&
    node.srcToken &&
    "source" in node.srcToken &&
    ESCAPED_LINE_BREAK.test(node.srcToken.source)
  ) {
    throw new NormalLayoutRefusal(
      "The document ends a line inside a double-quoted value with a backslash; write the value on one line.",
    );
  }
  if (isUnterminatedBlockScalar(node)) {
    throw new NormalLayoutRefusal(
      "The document ends inside a | or > block value with no line break after its last line; end the block with a line break.",
    );
  }
  if (isBlockScalarWithIndentIndicator(node)) {
    throw new NormalLayoutRefusal(
      "The document gives a | or > block value an indentation digit in its header; remove the digit, or write the value in double quotes.",
    );
  }
  if (node.tag === STR_TAG || node.type !== Scalar.PLAIN) return { kind: "string", value: String(node.value ?? "") };
  const source = node.source ?? "";
  const kind = serdePlainScalarKind(source);
  return kind === "string" ? { kind, value: source } : { kind, source };
}

/** A read scalar's printed text: a string by {@link stringText}, a number as
 * its source text, every null as `null` and every boolean in lowercase. The
 * printed `null` also keeps a null list item in the flow style a list of
 * scalars prints in. */
function scalarText(read: ReadScalar): string {
  if (read.kind === "string") return stringText(read.value);
  if (read.kind === "null") return "null";
  if (read.kind === "bool") return read.source.toLowerCase();
  return read.source;
}

/** The keys of a map inside a rule, in the order every builder writes them.
 * Any other key follows them, in document order. */
const RULE_KEY_ORDER = [
  "type",
  "trigger",
  "actions",
  "account",
  "to",
  "value",
  "recipients",
  "in",
  "out",
  "channel",
  "message",
  "timestamps",
  "day_of_week",
  "day_of_month",
  "time_of_day",
  "timezone",
  "start",
  "expiry",
];

/** A key's index in {@link RULE_KEY_ORDER}, or the list's length — after
 * every listed key — for a key not in it or a key that is no string (`null`). */
function ruleKeyRank(key: string | null): number {
  const rank = key === null ? -1 : RULE_KEY_ORDER.indexOf(key);
  return rank === -1 ? RULE_KEY_ORDER.length : rank;
}

/** A map's pairs, sorted into {@link RULE_KEY_ORDER} inside a rule and left
 * in document order elsewhere. */
function orderedPairs(pairs: { name: string | null; pair: Pair }[], insideRule: boolean): Pair[] {
  const ranked = pairs.map((p, index) => ({ ...p, index }));
  if (insideRule) ranked.sort((a, b) => ruleKeyRank(a.name) - ruleKeyRank(b.name) || a.index - b.index);
  return ranked.map((p) => p.pair);
}

/** Throws the refusal when `node` carries a YAML anchor. */
function refuseAnchor(node: { anchor?: string }): void {
  if (node.anchor) throw new NormalLayoutRefusal("The document uses a YAML anchor; write each value out in full.");
}

/** Rebuilds a parsed node from its `serde_yaml` value, without comments or
 * source layout markers. Numeric scalars retain their source text. */
function rebuiltNode(node: unknown, insideRule: boolean): Scalar | YAMLMap | YAMLSeq {
  if (node === null || node === undefined) return printedScalar("null");
  if (isAlias(node)) throw new NormalLayoutRefusal("The document uses a YAML alias; write each value out in full.");
  if (isScalar(node)) {
    refuseAnchor(node);
    return printedScalar(scalarText(readScalar(node)));
  }
  if (isSeq(node) || isMap(node)) {
    refuseAnchor(node);
    if (node.tag !== undefined)
      throw new NormalLayoutRefusal(`The document uses the YAML tag ${node.tag}; only !!str is supported.`);
  }
  if (isSeq(node)) {
    const seq = new YAMLSeq();
    seq.items = node.items.map((item) => rebuiltNode(item, insideRule));
    seq.flow = node.items.every((item) => item === null || isScalar(item));
    return seq;
  }
  if (isMap(node)) {
    const map = new YAMLMap();
    map.items = orderedPairs(
      node.items.map((pair) => rebuiltPair(pair, insideRule)),
      insideRule,
    );
    return map;
  }
  throw new NormalLayoutRefusal("The document holds a YAML node the page cannot read.");
}

/** A map key rebuilt as its printed scalar; `name` is the key as a string,
 * for ordering, or `null` for a key `serde_yaml` does not read as a string.
 * Throws the refusal for a key that is not a scalar, carries an anchor, or
 * has a tag other than `!!str`. */
function rebuiltKey(key: unknown): { name: string | null; key: Scalar } {
  if (!isScalar(key)) throw new NormalLayoutRefusal("The document uses a map key that is not a plain value.");
  refuseAnchor(key);
  const read = readScalar(key);
  const text = read.kind === "string" ? keyText(read.value) : scalarText(read);
  return { name: read.kind === "string" ? read.value : null, key: printedScalar(text) };
}

/** A pair rebuilt, with its key's `name` from {@link rebuiltKey}. */
function rebuiltPair(pair: Pair, insideRule: boolean): { name: string | null; pair: Pair } {
  const { name, key } = rebuiltKey(pair.key);
  return { name, pair: new Pair(key, rebuiltNode(pair.value, insideRule)) };
}

/** A document taken apart into printable pieces: the top-level pairs before
 * `rules`, the rules, and the pairs after it. */
export interface NormalTree {
  /** Top-level pairs before the `rules` key, in document order. */
  before: Pair[];
  /** The rules in document order, or `null` for a document with no `rules` key. */
  rules: { name: string; pair: Pair }[] | null;
  /** Top-level pairs after the `rules` key, in document order. */
  after: Pair[];
}

/** The rule name the DSL reads for a rule key (`core/dsl/src/build.rs`'s
 * `key_string`): a string key as it is, an integer key as its decimal. */
function ruleName(key: Scalar): string {
  const read = readScalar(key);
  if (read.kind === "string") return read.value;
  if (read.kind === "int") {
    const value = serdePlainInteger(read.source)!;
    if (value >= I64_MIN && value <= U64_MAX) return value.toString();
  }
  throw new NormalLayoutRefusal(
    `The rule name ${read.source === "" ? "(empty)" : read.source} is not a string or a 64-bit integer.`,
  );
}

/** A raw carriage return (U+000D) that no line feed follows, NEL (U+0085),
 * line separator (U+2028) or paragraph separator (U+2029). `serde_yaml`'s
 * libyaml reads each as a line break — one that ends a comment, and inside a
 * scalar folds or drops the blanks around it — where the `yaml` library reads
 * it as an ordinary character. A CR before an LF is half of a CRLF line end,
 * which both read alike. */
const LIBYAML_ONLY_LINE_BREAK = /\r(?!\n)|[\u0085\u2028\u2029]/;

/** The byte order mark, U+FEFF. Both parsers skip one as a text's first
 * character, but libyaml's scanner also skips one at the start of any line,
 * where the `yaml` library reads it as an ordinary character — a key's first
 * character, say, so `rules` or a rule name would read differently. */
const BYTE_ORDER_MARK = "\ufeff";

/** Parse `text` and rebuild it in the normal layout, or throw a
 * {@link NormalLayoutRefusal} saying why it has none. */
export function readNormalTree(text: string): NormalTree {
  const lineBreak = LIBYAML_ONLY_LINE_BREAK.exec(text)?.[0];
  if (lineBreak !== undefined) {
    const hex = lineBreak.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
    const unpaired = lineBreak === "\r" ? " with no line feed after it" : "";
    throw new NormalLayoutRefusal(
      `The document holds a raw U+${hex} character${unpaired}, which the engine reads as a line break; remove it, or write it as \\u${hex} inside double quotes.`,
    );
  }
  if (text.indexOf(BYTE_ORDER_MARK, 1) !== -1) {
    throw new NormalLayoutRefusal(
      "The document holds a raw U+FEFF character after its first character, which the engine skips at the start of a line; remove it, or write it as \\uFEFF inside double quotes.",
    );
  }
  const doc = parseDocument(text, { intAsBigInt: true, keepSourceTokens: true, stringKeys: true, uniqueKeys: true });
  const problem = doc.errors[0] ?? doc.warnings[0];
  if (problem)
    throw new NormalLayoutRefusal(
      `The document is not valid YAML: ${problem.message.split("\n")[0].replace(/:$/, "")}`,
    );
  if (doc.directives.yaml.explicit && doc.directives.yaml.version !== "1.2")
    throw new NormalLayoutRefusal("The document declares a YAML version other than 1.2.");
  if (Object.keys(doc.directives.tags).some((handle) => handle !== "!!"))
    throw new NormalLayoutRefusal("The document declares a %TAG directive, which is not supported.");
  if (!isMap(doc.contents)) throw new NormalLayoutRefusal("The document must be a mapping, with a `rules:` key.");
  refuseAnchor(doc.contents);
  const tree: NormalTree = { before: [], rules: null, after: [] };
  for (const pair of doc.contents.items) {
    const { name, key } = rebuiltKey(pair.key);
    if (name !== "rules") {
      (tree.rules === null ? tree.before : tree.after).push(new Pair(key, rebuiltNode(pair.value, false)));
      continue;
    }
    if (!isMap(pair.value)) throw new NormalLayoutRefusal("`rules:` must hold a mapping of rule names to rules.");
    refuseAnchor(pair.value);
    const seen = new Set<string>();
    tree.rules = pair.value.items.map((rule) => {
      if (!isScalar(rule.key)) throw new NormalLayoutRefusal("A rule name must be a plain value.");
      refuseAnchor(rule.key);
      const name = ruleName(rule.key);
      if (seen.has(name)) throw new NormalLayoutRefusal(`Two rules are named ${name}.`);
      seen.add(name);
      return { name, pair: new Pair(printedScalar(keyText(name)), rebuiltNode(rule.value, true)) };
    });
  }
  return tree;
}

/** The normal text of a top-level map made of `pairs`; `""` for none. */
export function printTopLevel(pairs: readonly Pair[]): string {
  if (pairs.length === 0) return "";
  const doc = new Document(null, { customTags: [SCALAR_TEXT_TAG] });
  const map = new YAMLMap();
  map.items = [...pairs];
  doc.contents = map;
  return doc.toString(PRINT_OPTIONS);
}

/** The printed `rules:` pair for `rules`. */
export function rulesKeyPair(rules: readonly { pair: Pair }[]): Pair {
  const map = new YAMLMap();
  map.items = rules.map((rule) => rule.pair);
  return new Pair(printedScalar("rules"), map);
}

/** The whole normal text of a {@link NormalTree}; `{}` for a tree with no
 * top-level pairs, the empty mapping. */
export function printNormalTree(tree: NormalTree): string {
  const pairs = [...tree.before, ...(tree.rules === null ? [] : [rulesKeyPair(tree.rules)]), ...tree.after];
  return pairs.length === 0 ? "{}\n" : printTopLevel(pairs);
}

/** A few recent answers, keyed by input text: one render asks about the same
 * few texts several times. Past {@link RECENT_ANSWERS_KEPT} entries it evicts
 * the oldest inserted answer — insertion order, not last use — which is
 * enough at 8 entries for the few texts one render asks about. It must stay
 * bounded, since an editor sends a new text on every keystroke. */
const recentAnswers = new Map<string, DocumentNormalization>();
const RECENT_ANSWERS_KEPT = 8;

/**
 * `text` in the normal layout, or why it has none.
 *
 * Refused: YAML the parser reports any error or warning for (a duplicate key,
 * a tab in an indent, an unknown tag, two documents in one text); a raw
 * U+000D that no U+000A follows, or a raw U+0085, U+2028 or U+2029, anywhere
 * in the text; a raw U+FEFF anywhere but as the text's first character; a
 * `%YAML` version other than 1.2 or a `%TAG` directive; an anchor or an
 * alias; any tag but `!!str` on a scalar; a double-quoted scalar that escapes
 * a line break; a `|` or `>` block scalar without `-` in its header whose
 * last line ends the text with no line break; a `|` or `>` block scalar
 * with an indentation digit in its header; a top level that is not a map;
 * a `rules` value that is not a map; a rule key that is not a string or a
 * 64-bit integer; two rules with one name. The engine refuses these inputs
 * too, except tagged values at fields that use `as_text`, `as_nat`, `as_bool`,
 * or `as_seq`, and the parser differences below. Accepted tagged examples
 * include `!!int "5"` and `!!seq [1]`.
 *
 * The parser differences include a `%YAML 1.1` directive and a float rule key.
 * The engine reads a raw U+000D, U+0085, U+2028, or U+2029 as a line break. It
 * skips a raw U+FEFF at the start of a line. For an escaped line break, it
 * reads the next empty lines differently from the `yaml` library. It reads the
 * block scalar with no final line break. For an indentation digit, it reads
 * lines that contain only spaces differently from the `yaml` library.
 */
export function normalizeDocument(text: string): DocumentNormalization {
  const known = recentAnswers.get(text);
  if (known) return known;
  let answer: DocumentNormalization;
  try {
    answer = { ok: true, text: printNormalTree(readNormalTree(text)) };
  } catch (err) {
    if (!(err instanceof NormalLayoutRefusal)) throw err;
    answer = { ok: false, reason: err.message };
  }
  recentAnswers.set(text, answer);
  if (recentAnswers.size > RECENT_ANSWERS_KEPT) recentAnswers.delete(recentAnswers.keys().next().value!);
  return answer;
}

/** A {@link DslValue} as a printable node: strings by the string rule,
 * integers as written, a {@link DslNumberText} as its text, a list of scalars
 * in flow style, maps in {@link RULE_KEY_ORDER}. Throws for a
 * {@link DslNumberText} that `serde_yaml` reads as neither an integer nor a
 * float. */
function nodeOfValue(value: DslValue): Scalar | YAMLMap | YAMLSeq {
  if (typeof value === "string") return printedScalar(stringText(value));
  if (typeof value === "number") return printedScalar(String(value));
  if (value instanceof DslNumberText) {
    const kind = serdePlainScalarKind(value.numberText);
    if (kind !== "int" && kind !== "float") throw new Error(`"${value.numberText}" is not a number serde_yaml reads`);
    return printedScalar(value.numberText);
  }
  if (Array.isArray(value)) {
    const seq = new YAMLSeq();
    seq.items = value.map(nodeOfValue);
    seq.flow = value.every(
      (item) => typeof item === "string" || typeof item === "number" || item instanceof DslNumberText,
    );
    return seq;
  }
  const map = new YAMLMap();
  const entries = Object.entries(value as DslMap).map(([key, item]) => ({
    name: key,
    pair: new Pair(printedScalar(keyText(key)), nodeOfValue(item)),
  }));
  map.items = orderedPairs(entries, true);
  return map;
}

/** Prints a one-rule document in the normal layout, with an optional
 * `global:` map before `rules:`. */
export function printRuleDocument(name: string, rule: DslMap, global?: DslMap): string {
  const rulePair = rulesKeyPair([{ pair: new Pair(printedScalar(keyText(name)), nodeOfValue(rule)) }]);
  return printTopLevel(
    global === undefined ? [rulePair] : [new Pair(printedScalar("global"), nodeOfValue(global)), rulePair],
  );
}

/** Whether `err` is the refusal {@link readNormalTree} throws, whose message
 * is written for the user. */
export function isNormalLayoutRefusal(err: unknown): err is Error {
  return err instanceof NormalLayoutRefusal;
}

/** A printed pair's key text. */
function printedKey(pair: Pair): string {
  return ((pair.key as Scalar).value as ScalarText).text;
}

/** Builds a `global:` pair that holds one map entry. */
function globalMapPair(key: string, value: DslMap): Pair {
  const map = new YAMLMap();
  map.items = [new Pair(printedScalar(keyText(key)), nodeOfValue(value))];
  return new Pair(printedScalar("global"), map);
}

/** Sets or removes one entry in a document's existing `global:` map. */
function updateGlobalMap(owner: Pair[], globalPair: Pair, key: string, value: DslMap | null): void {
  const map = globalPair.value as YAMLMap;
  const index = map.items.findIndex((pair) => printedKey(pair as Pair) === keyText(key));
  if (value === null) {
    if (index >= 0) map.items.splice(index, 1);
    if (map.items.length === 0) owner.splice(owner.indexOf(globalPair), 1);
    return;
  }
  const next = new Pair(printedScalar(keyText(key)), nodeOfValue(value));
  if (index < 0) map.items.push(next);
  else map.items[index] = next;
}

/**
 * Returns `text` in the normal layout with the map `value` under
 * `global.<key>`. A `null` value removes the key and an empty `global:`.
 */
export function normalTextWithGlobalMap(text: string, key: string, value: DslMap | null): string {
  const tree = readNormalTree(text);
  const owners = [tree.before, tree.after];
  const owner = owners.find((pairs) => pairs.some((pair) => printedKey(pair) === "global"));
  const globalPair = owner?.find((pair) => printedKey(pair) === "global");
  if (!globalPair && value !== null) tree.before.unshift(globalMapPair(key, value));
  else if (globalPair && !isMap(globalPair.value))
    throw new NormalLayoutRefusal("The document's `global:` is not a mapping.");
  else if (globalPair) updateGlobalMap(owner!, globalPair, key, value);
  return printNormalTree(tree);
}

/**
 * `text` in the normal layout with the string `value` under `global.<key>`:
 * the `global` map gains the key or has its value replaced, and a document
 * with no `global` gets one as its first key. Throws the refusal for a text
 * with no normal layout, and for a `global` that is neither a map nor null.
 */
export function normalTextWithGlobalString(text: string, key: string, value: string): string {
  const tree = readNormalTree(text);
  const entry = new Pair(printedScalar(keyText(key)), printedScalar(stringText(value)));
  const globalPair = [...tree.before, ...tree.after].find((pair) => printedKey(pair) === "global");
  const onlyEntry = (): YAMLMap => {
    const map = new YAMLMap();
    map.items = [entry];
    return map;
  };
  if (!globalPair) tree.before.unshift(new Pair(printedScalar("global"), onlyEntry()));
  else if (isScalar(globalPair.value) && (globalPair.value.value as ScalarText).text === "null")
    globalPair.value = onlyEntry();
  else if (isMap(globalPair.value)) {
    const existing = globalPair.value.items.find((pair) => printedKey(pair as Pair) === keyText(key));
    if (existing) existing.value = entry.value;
    else globalPair.value.items.push(entry);
  } else throw new NormalLayoutRefusal("The document's `global:` is not a mapping.");
  return printNormalTree(tree);
}
