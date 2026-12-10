# Rule documents: builders, the normal layout and the document seam

This package generates the YAML of the Routing, Swap, DCA, Limit order, Standing order, Reimburse and Builder rules, each with its optional email `notify`, and reads back a rule that its own builder emits. It also owns the layout of a document. It never decides what a rule means: the engine validates a document.

## The builders and readers

- `dsl.ts` — `buildRoutingDsl(form, feesMethod)` generates the Routing rule and `parseRoutingDsl` reads it back. The fee method is optional, and the parser keeps it in the strict text check. Under `form.notifyByEmail`, the rule's actions end with an email `notify` from `emailNotifyAction`, with the fixed form message from `FORM_NOTIFY_MESSAGES`. The builders and readers of the other rules use the same contracts. `dslStagePayload(adapter, salt, yaml, parent)` builds the sealed bare stage frame around the `salt ‖ yaml` from `dslUploadPayload` (`wire-contracts.md`).
- `exchangeDsl.ts` — the Swap, DCA and Limit order rules. A Limit order rule is a price cross, one `exchange` of a literal amount, and an optional `expiry:`; without the email, its text is also a Builder rule byte for byte.
- `standingOrderDsl.ts` — a Standing order rule: the DCA rule's daily, weekly or monthly schedule and the Routing rule's payees (`payeeActions`, read back by `parsePayeeActions`), each paid a literal amount.
- `reimburseDsl.ts` — a Reimburse rule: an `outgoing_tx` on one other account, with an optional `value` range, then one `send_one` that pays that account `trigger.value * <N>%`, then the optional email. Without the email, its text is also a Builder rule byte for byte.
- `builderDsl.ts` — a Builder rule: one trigger (a transfer into or out of this account or another address, a schedule, or a price cross with an optional `expiry:`, `BuilderPriceTrigger.expiresAt`), then any number of Send and Swap blocks in order. Each part is printed by the builder that another form uses for the same part.
- `priceTriggerDsl.ts` — the price cross that the Builder and Limit order rules share: `priceCrossedTriggerMap(trigger)` prints a `price_crossed` trigger, `parsePriceCrossedTrigger` reads one back, and `isPriceUsdText` admits only a level that the engine reads back as the same text (at most 8 decimals and 15 significant digits, from 0.0001 to under a trillion).

## The normal layout

`normalLayout.ts` holds the normal layout: no comments, block style with a 2-space indent (a list of scalars in flow style), and the keys inside a rule in the builders' order. A builder hands it a decimal that it must print verbatim, such as a price level, as a `DslNumberText`, which it prints as a plain number. `printRuleDocument(name, rule)` prints a one-rule document, and every form builder returns its output, so a builder's text is normal by construction.

A string value prints plain only when it is an identifier (`[A-Za-z_]\w*`), and a map key only when it is `\w+`, each only where `serde_yaml` reads that text as a string; every other string prints double-quoted, `hello world` included. A number prints from its source text, so an integer past JavaScript's safe range keeps its digits. `normalizeDocument` keeps a bounded memo of its 8 most recent answers and evicts the oldest inserted: one render asks about the same few texts several times, and an editor sends a new text on every keystroke.

`normalizeDocument(text)` parses with the `yaml` library and answers the normal text, or a refusal with a one-line reason for the user. It refuses:

- invalid YAML;
- a raw U+000D that no U+000A follows, or a raw U+0085, U+2028 or U+2029, anywhere in the text, which is a line break to the engine's libyaml and an ordinary character to the `yaml` library;
- a raw U+FEFF anywhere but as the text's first character, because libyaml skips one at the start of any line where the `yaml` library keeps it as a character;
- a `%YAML` version other than 1.2, a `%TAG` directive, an anchor, an alias, or a tag other than `!!str`;
- a double-quoted value that escapes a line break, because the two read the empty lines after one differently;
- a `|` or `>` block value without `-` in its header whose last line ends the text with no line break, because libyaml copies only the line breaks it reads where the `yaml` library adds a final one;
- a `|` or `>` block value with an indentation digit in its header, because on a line of only spaces libyaml skips exactly the indicated indent and keeps the rest, where the `yaml` library drops every space;
- a top level or a `rules` value that is not a mapping, a rule name that is neither a string nor a 64-bit integer, or two rules with one name.

## The document seam

`document.ts` is the seam between one committed document and one rule per tab, in the normal layout. `splitDocument` takes a document apart into its preamble, rule slices and trailer, and `assembleDocument` puts those parts back together. `singleRuleDocument` and `ruleBodyOfBuilt` convert between one slice and one builder document. `readFeesMethod` reads the strict fixed-token method, and `documentWithFeesMethod` sets or removes it.

`documentActionTokens` reads the tokens that the actions name: `spentTokens`, `swaps` and the fee token (`erc20-allow-leg.md`). For the first send value or exchange input that names no token, it answers `unnamed` with the rule and the kind of the action. The other helpers read the rule count, destinations, the address filters of transfer triggers, off-ramp actions (`documentHasOffRampAction`, from the parsed tree), and the notification email.
