/**
 * Split a multi-rule DSL document into its per-rule slices, and put it back
 * together byte for byte — the seam that lets each webapp tab own ONE rule
 * while the wallet commits ONE document.
 *
 * The byte contract is the whole point, and it is the builders'
 * (`buildRoutingDsl` and friends): every builder emits `rules:` at column
 * zero, the rule name at exactly two spaces (`/^ {2}(\w+):\s*$/` — the same
 * regex every reader finds it by), and every body line at two or more spaces,
 * with one terminating newline. So a rule's slice re-wrapped as
 * `rules:\n<body>` is byte-identical to what its builder would emit, and the
 * per-rule readers (`parseRoutingDsl`, `parseSwapDsl`, `parseDcaDsl`) — whose
 * final check is exact re-emission — run on it unchanged.
 *
 * Two parts of a document are NOT rules and must survive a round trip
 * verbatim, or a form tab's save silently deletes what a hand author wrote:
 * the **preamble** (everything above `rules:` — `variables:`, `constants:`,
 * `global:`, comments) and the **trailer** (any later top-level block, e.g.
 * `agent_envelope:`). Both are carried as opaque text.
 *
 * {@link splitDocument} is deliberately strict: a shape it does not fully
 * recognise — a comment between two rules, a body line under two spaces of
 * indent, a missing final newline — answers `null` rather than a lossy split.
 * The caller then treats the document as unsplittable and edits it only as
 * whole text (the DSL editor), which loses capability, never content. So
 * whether a document has any rules is {@link documentHasNoRules}'s question,
 * never a split's.
 */

import { isMap, parseDocument } from "yaml";

/** One rule's slice: its name, and its lines — the `  <name>:` line included —
 * as verbatim `\n`-terminated text. */
export interface DocumentRule {
  name: string;
  body: string;
}

/** A document taken apart without loss: `assembleDocument` reproduces the
 * original byte for byte. */
export interface SplitDocument {
  /** Everything above the `rules:` line, verbatim (empty or `\n`-terminated). */
  preamble: string;
  rules: DocumentRule[];
  /** Everything from the first top-level line after the rules block, verbatim. */
  trailer: string;
}

/** The rule-name line, at the exact indent every builder emits and every
 * reader requires. */
const RULE_NAME_LINE = /^ {2}(\w+):\s*$/;

/** The explicitly empty rules block — the only spelling of "zero rules" the
 * DSL accepts (`core/dsl/src/build.rs`: the gate is on the key's presence, and
 * a bare `rules:` is a YAML null it refuses). */
const EMPTY_RULES_LINE = /^rules:\s*\{\s*\}\s*$/;

/**
 * Take a document apart into preamble, per-rule slices, and trailer — or
 * `null` for any shape this module cannot re-assemble byte for byte.
 */
export function splitDocument(yaml: string): SplitDocument | null {
  if (!yaml.endsWith("\n")) return null;
  const lines = yaml.split("\n");
  // The final "\n" leaves one empty tail element; drop it so every remaining
  // line re-joins with its own terminator.
  lines.pop();

  const rulesAt = lines.findIndex((l) => /^rules:\s*$/.test(l) || EMPTY_RULES_LINE.test(l));
  if (rulesAt === -1) return null;
  const preamble = lines
    .slice(0, rulesAt)
    .map((l) => `${l}\n`)
    .join("");

  const rules: DocumentRule[] = [];
  let i = rulesAt + 1;
  // Body lines are indented deeper than the two-space name; anything at
  // column zero ends the rules block and starts the trailer. A line this
  // walk cannot place — content directly under `rules:` before any name, a
  // stray one-space indent, a blank line inside the block — makes the whole
  // document unsplittable rather than mis-sliced.
  while (i < lines.length) {
    const line = lines[i];
    const name = line.match(RULE_NAME_LINE);
    if (name) {
      rules.push({ name: name[1], body: `${line}\n` });
      i += 1;
      continue;
    }
    if (/^\S/.test(line)) break; // trailer begins
    if (rules.length === 0) return null;
    if (!/^ {3,}\S/.test(line)) return null;
    rules[rules.length - 1].body += `${line}\n`;
    i += 1;
  }
  if (EMPTY_RULES_LINE.test(lines[rulesAt]) && rules.length > 0) return null;
  // Duplicate names would collide on assembly (the DSL refuses them anyway).
  if (new Set(rules.map((r) => r.name)).size !== rules.length) return null;
  const trailer = lines
    .slice(i)
    .map((l) => `${l}\n`)
    .join("");
  return { preamble, rules, trailer };
}

/**
 * The inverse of {@link splitDocument}: preamble, then the rules block, then
 * the trailer. Bodies are already `\n`-terminated, so they join with NO
 * separator — a `"\n"` join would insert a blank line the readers' re-emission
 * check refuses. Zero rules emit `rules: {}` — a valid document with
 * nothing to run — never a bare `rules:`, which is a YAML null the
 * DSL refuses.
 */
export function assembleDocument(doc: SplitDocument): string {
  const rulesBlock = doc.rules.length === 0 ? "rules: {}\n" : `rules:\n${doc.rules.map((r) => r.body).join("")}`;
  return `${doc.preamble}${rulesBlock}${doc.trailer}`;
}

/**
 * Whether a document defines zero rules, read off its parsed YAML structure
 * rather than its bytes — so every spelling the DSL accepts counts (`rules: {}`
 * with or without a final newline, with a trailing comment, followed by blank
 * lines), including those {@link splitDocument} declines to take apart.
 *
 * It follows `core/dsl/src/build.rs`: the top level must be a mapping; a
 * `rules` key must hold a mapping, and an empty one means zero rules; a missing
 * `rules` means zero rules only beside an `agent_envelope`, the one other key
 * that makes a document valid. Anything else — text that does not parse, a
 * bare `rules:` (a YAML null the DSL refuses), a document with neither key —
 * answers `false`. It is not a validator: the other top-level keys are not
 * checked, and they cannot add a rule.
 */
export function documentHasNoRules(yaml: string): boolean {
  const doc = parseDocument(yaml);
  if (doc.errors.length > 0 || !isMap(doc.contents)) return false;
  const top = doc.contents;
  if (!top.has("rules")) return top.has("agent_envelope");
  const rules = top.get("rules", true);
  return isMap(rules) && rules.items.length === 0;
}

/**
 * One rule's slice as the single-rule document the per-rule readers accept —
 * byte-identical to what that rule's builder emits, when a builder built it.
 */
export function singleRuleDocument(rule: DocumentRule): string {
  return `rules:\n${rule.body}`;
}

/**
 * The body slice of a builder's single-rule output — the inverse of
 * {@link singleRuleDocument} for text every builder emits (`rules:\n` first,
 * one rule after). This is how a tab turns `buildSwapDsl(form)` into the
 * slice an assembled document carries.
 */
export function ruleBodyOfBuilt(yaml: string): string {
  const header = "rules:\n";
  if (!yaml.startsWith(header)) throw new Error("not a built single-rule document");
  return yaml.slice(header.length);
}
