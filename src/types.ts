export type Hex = `0x${string}`;

/**
 * The incoming-amount filter the Routing form exposes.
 *
 * - `anyTx` emits **no** `trigger.value` at all, and an `incoming_tx` names its
 *   token inside that range — so dropping the range drops the token filter
 *   along with the amount filter. Such a rule watches *every* token the chain
 *   carries: its native coin plus every token the engine has an address for,
 *   narrowed by `global.token_allowlist` where a document sets one
 *   (`core/engine/src/triggers/incoming_tx.rs`'s `TokenWatch`). That is what
 *   makes it the one condition firing on a plain wallet-to-wallet send of
 *   anything, and it is what {@link ANY_WATCHED_TOKEN} answers for.
 * - `any` is the open-upper range `0.. <TOKEN>` (`ValueRange::OpenHi`) — any
 *   amount, but of a *named* token.
 * - `below` is `ValueRange::OpenLo`, `between` is `ValueRange::Bounded`.
 *
 * The DSL also has an exact-value shape (`Exact`), which this form doesn't
 * surface.
 */
export type RoutingCondition = { kind: "anyTx" } | { kind: "any" } | { kind: "below"; max: string } | { kind: "between"; min: string; max: string };

/**
 * A token symbol a routing rule may name — the *on-chain* subset of the DSL's
 * token universe (`core/dsl/src/build.rs`'s `MVP_TOKENS`), mirroring the
 * engine's own `Token` enum in `core/engine/src/token.rs`. A symbol
 * names an **asset**, not a contract: `ETH` covers X Layer's `xETH` xAsset and
 * `USDT` covers X Layer's USDT0, exactly as the engine's registry reads them.
 * Emit these spellings and no others into a rule's YAML — the engine's parser
 * accepts exactly this closed list.
 *
 * Which of these are usable on a given chain — and which one is that chain's
 * native coin — is a property of the *(token, network)* pair
 * (`Token::is_native_on`), not of the token: ETH is native on Anvil and the
 * Ethereum networks but an ordinary bridged ERC-20 on X Layer, whose native
 * coin is OKB. This package therefore carries no chain-wide "the native token"
 * constant; every reader that needs one takes it from the caller, and the
 * webapp's per-chain table (`frontend/webapp/src/config.ts`) is where each
 * chain names its own token set.
 */
export type RoutingToken =
  | "ETH"
  | "WBTC"
  | "SOL"
  | "USDC"
  | "USDT"
  | "OKB"
  | "LINK"
  | "USDE"
  | "USDG"
  | "PYUSD"
  | "SUSDE"
  | "RSETH"
  | "UNIBTC"
  | "FRXUSD";

/** What a trigger watching every token answers instead of naming one.
 *
 * An `incoming_tx` names its token inside its `value:` range, so a rule with
 * no range names none and watches all of them — the chain's native coin plus
 * every token the engine can resolve an address for. Deliberately not a
 * {@link RoutingToken}: a surface that shows the watched asset has to decide
 * what to render for "all of them" rather than defaulting into one symbol and
 * implying the rest are excluded. */
export const ANY_WATCHED_TOKEN = "any" as const;

/** The asset a trigger watches: one token, or {@link ANY_WATCHED_TOKEN} for a
 * rule that watches every token the chain carries. */
export type WatchedAsset = RoutingToken | typeof ANY_WATCHED_TOKEN;

/** Every {@link RoutingToken}, as the values rather than the type, so a caller
 * that has to enumerate them — the DSL reader's `value:` grammar, a `<select>`
 * — derives its list from the type instead of respelling it and silently
 * failing on a token added here. */
export const ROUTING_TOKENS: readonly RoutingToken[] = [
  "ETH",
  "WBTC",
  "SOL",
  "USDC",
  "USDT",
  "OKB",
  "LINK",
  "USDE",
  "USDG",
  "PYUSD",
  "SUSDE",
  "RSETH",
  "UNIBTC",
  "FRXUSD",
];

/** Decimals per token symbol, mirroring the engine's `Token::decimals`
 * (`core/engine/src/token.rs`): per-symbol rather than
 * per-(token, network), which holds because every network the engine
 * registers a symbol on deploys it at the same scale — the engine pins that
 * assumption with its own test. Native coins are 18; `SOL` keeps Solana's
 * 9-decimal lamport scale (mirrored by X Layer's `xSOL`); bitcoin's 8 for
 * WBTC/uniBTC; the 6-decimal stablecoin convention for USDC/USDT/USDG/PYUSD. */
export const TOKEN_DECIMALS: Record<RoutingToken, number> = {
  ETH: 18,
  OKB: 18,
  WBTC: 8,
  UNIBTC: 8,
  SOL: 9,
  USDC: 6,
  USDT: 6,
  USDG: 6,
  PYUSD: 6,
  LINK: 18,
  USDE: 18,
  SUSDE: 18,
  RSETH: 18,
  FRXUSD: 18,
};

/**
 * What one payee's {@link RoutingRecipient.amount} counts in — a token, for a
 * literal `"<n> <TOKEN>"` payout, or `"percent"`, for a share of the incoming
 * transfer that fired the rule (`"trigger.value * <n>%"`).
 *
 * One field rather than a token plus a separate "is a percentage" flag,
 * because the two are alternatives and never a combination: **a percentage
 * names no token anywhere in the DSL.** `trigger.value` carries the trigger's
 * own token, and `core/dsl/src/eval.rs`'s `eval_amount` multiplies that
 * `TokenValue` by the ratio while keeping its symbol — so a percent payee is
 * paid in whatever asset actually arrived, and the rule has no second place to
 * put a token. A shape that carried one alongside the percentage would let this
 * form hold an asset the emitted document then silently ignores, which is the
 * one combination worth making unrepresentable.
 */
export type RoutingAmountUnit = RoutingToken | "percent";

/** One payee of a routing rule: where a fire sends, how much, and of what. */
export interface RoutingRecipient {
  destination: Hex;
  /** The number as typed, in whatever {@link amountUnit} says it counts —
   * token display units, or percentage points. `buildRoutingDsl` emits it
   * verbatim inside the `value:` text, which is where the engine parses it. */
  amount: string;
  /** Per payee, not per rule: `send_batch` gives every recipient its own
   * `value:`, and the engine resolves each independently
   * (`core/engine/src/redeem/resolve.rs`), so one fire can pay one address a
   * literal 5 ETH, another 20 USDC, and a third half of whatever arrived.
   * Distinct from {@link RoutingForm.token}, which is the asset the *trigger*
   * watches — though a `"percent"` payee is paid in exactly that asset, since
   * its amount is derived from the trigger's own value. */
  amountUnit: RoutingAmountUnit;
}

/**
 * When a Swap rule fires: one of the Routing form's incoming-transfer
 * conditions ({@link RoutingCondition}, emitted as the same `incoming_tx`
 * trigger), or once at a fixed instant.
 *
 * `atTime` exists because the DSL's `manual` trigger parses but never fires —
 * the engine's fold builds fires only for `periodic`/`calendar`/
 * `at_fixed_time`/`incoming_tx` (`core/engine/src/fold.rs`) — so "swap now" is
 * expressed as a one-shot `at_fixed_time` a moment in the future. The
 * timestamp is the RFC-3339 text the DSL carries verbatim (validated at build
 * time by `core/dsl/src/build.rs`), not a Date or unix number, so the form
 * round-trips byte-for-byte through the emitted document.
 */
export type SwapTrigger = RoutingCondition | { kind: "atTime"; timestamp: string };

/**
 * What one Swap payee's amount counts in: the sold token's own units (a
 * literal `"<n> <FROM>"`), or a share of the incoming transfer that fired the
 * rule (`"trigger.value * <n>%"`).
 *
 * Narrower than {@link RoutingAmountUnit} on purpose: a swap sells exactly one
 * asset, named once as {@link SwapForm.fromToken}, so a unit that named a
 * token of its own could only agree with it or lie.
 */
export type SwapAmountUnit = "fromToken" | "percent";

/**
 * Everything the Swap form collects: sell `amount` of `fromToken` for
 * `toToken` when `trigger` fires — emitted as one rule whose action is the
 * DSL's `exchange` (`core/dsl/examples/08_exchange.yaml`).
 *
 * For the incoming-transfer triggers the watched asset **is** `fromToken` —
 * the transfer that arrives is the thing being sold, and the form offers no
 * separate watched-token control. The two value-less triggers override
 * `amountUnit` rather than constraining it (see
 * {@link triggerValueIsFromToken}), exactly as `RoutingForm.token` is
 * overridden under `anyTx`: the choice is kept so switching back restores it.
 */
export interface SwapForm {
  ruleName: string;
  /** The asset sold — and, for the incoming-transfer triggers, the asset
   * whose arrival fires the rule.
   *
   * The chain's native coin included: pools trade ERC-20s, so `resolve_swap`
   * (`core/engine/src/redeem/resolve.rs`) routes a native leg as its venue's
   * `SwapVenue::wrapped_native` — WOKB on X Layer mainnet
   * (`builtin_wrapped_native`) — and the router wraps the execution's own
   * `value` on the way in and unwraps on the way out. Only a network with no
   * configured wrapper refuses that leg, and only that leg. A picker that
   * leaves the native coin out is therefore making a **product choice**, not
   * honouring an engine limit. */
  fromToken: RoutingToken;
  /** The asset bought. Must differ from `fromToken`; an identical pair names
   * no pool and the engine refuses it. */
  toToken: RoutingToken;
  /** The number as typed, counted in whatever {@link amountUnit} says. */
  amount: string;
  /** Ignored — read as `"fromToken"` — when the trigger carries no usable
   * incoming value (see {@link triggerValueIsFromToken}): `atTime` fires with
   * no `trigger.value` at all, and `anyTx`'s names whichever token arrived,
   * which this form cannot pin to its one `fromToken`. The value is carried
   * rather than cleared so switching back to a value-carrying condition
   * restores it. */
  amountUnit: SwapAmountUnit;
  trigger: SwapTrigger;
}

/**
 * Whether a fire of `trigger` carries the sold token as its `trigger.value` —
 * the precondition for the `"percent"` unit, whose emitted
 * `"trigger.value * <n>%"` inherits the trigger's own asset.
 *
 * False for `atTime` (a time boundary has no `trigger.value` at all) and for
 * `anyTx` — a value-less `incoming_tx` watches every token the chain carries,
 * so its `trigger.value` names whichever one happened to arrive. That is
 * unpredictable, and so never reliably {@link SwapForm.fromToken}, which is a
 * single symbol fixed when the rule is written: a share would name no one
 * sellable token. True for the three conditions that name the token they
 * watch.
 */
export function triggerValueIsFromToken(trigger: SwapTrigger): boolean {
  return trigger.kind === "any" || trigger.kind === "below" || trigger.kind === "between";
}

/**
 * The token the engine's swap venue pivots every pair through —
 * `SWAP_PIVOT` in `core/engine/src/chain_registry/xlayer/mod.rs`, which is
 * `Token::Usdt` (USDT0).
 *
 * Routing consequence, from that venue's `pool_path_of_distinct_pair`: a pair
 * with this token on either side crosses that token's own pool directly, one
 * hop; any other pair goes `in → pivot → out` in one atomic `exactInput`. Both
 * `exchange` surfaces state which case a rule is in, so the symbol is named
 * here once rather than spelled at each of them.
 */
export const SWAP_PIVOT_TOKEN: RoutingToken = "USDT";

/** The asset every DCA trades against — the fixed side of both directions:
 * `buy` spends it, `sell` receives it. It is {@link SWAP_PIVOT_TOKEN} by
 * definition rather than by coincidence: pinning the quote side to the venue's
 * own pivot is what makes every DCA the single-pool direct case, which is the
 * one routing this form can describe without knowing the other token. */
export const DCA_QUOTE_TOKEN: RoutingToken = SWAP_PIVOT_TOKEN;

/** The four cadences the DCA form offers, as the **spacing between the
 * instants it enumerates**.
 *
 * Spacings rather than `periodic.interval_seconds`, because a DCA names its
 * own first execution and `periodic` cannot carry one: that trigger fires on an absolute grid anchored at a
 * fixed deployment origin (`PERIODIC_ANCHOR`, 02:00 UTC —
 * `core/engine/src/triggers/time_periodic.rs`), and its only field is the
 * interval: there is no start offset, and no lifecycle event can move a
 * boundary. The rule-level `start` bound does not change that — it gates
 * *which* grid boundaries fire, deferring the first one to a boundary that
 * already exists, rather than anchoring the grid on a chosen instant. So
 * "start on the 1st at 09:00" is not a `periodic` rule at any interval, and
 * {@link buildDcaDsl} emits an `at_fixed_time` list spaced by one of these
 * instead. See that builder for the whole trade.
 *
 * `parseDcaDsl` reads back exactly this set: a hand-authored list at any other
 * spacing is a document the form declines rather than approximates (its card
 * shows the same "not one this form can show" note the Routing form uses). */
export const DCA_INTERVALS_SECONDS = [3600, 86400, 604800, 2592000] as const;

/**
 * The fewest executions a DCA can schedule.
 *
 * Two, not one, and the reason is a round trip rather than a product opinion:
 * a one-instant list carries no *spacing*, so nothing in the document says
 * which of {@link DCA_INTERVALS_SECONDS} produced it. `parseDcaDsl` would have
 * to guess an interval, and every guess re-emits byte-identical YAML — so the
 * re-emission check could not catch a wrong one, and the card would show a
 * cadence the committed rule never named.
 *
 * Nothing is lost by refusing it: a single dated trade is exactly what the
 * **Swap** tab's `at_fixed_time` one-shot already commits, and
 * {@link dcaIncompleteReason} says so by name.
 */
export const DCA_MIN_ROUNDS = 2;

/**
 * The most executions a DCA can schedule — two years of daily trades.
 *
 * Every instant is a line in the committed document, so this is really a
 * length bound. The engine refuses an opened payload over
 * `MAX_OPENED_DSL_PAYLOAD_BYTES` (64 KiB,
 * `core/engine/src/constants.rs`), and one emitted timestamp line costs 37
 * bytes — eight of indent, `- "`, a 24-character ISO instant, the closing
 * quote and a newline. 730 of them is ~27 KiB, leaving the rest of the
 * document better than a 2× margin against the cap.
 */
export const DCA_MAX_ROUNDS = 730;

/**
 * Everything the DCA form collects: trade `amount` against
 * {@link DCA_QUOTE_TOKEN} `rounds` times, starting at `startAt` and repeating
 * every `intervalSeconds` — emitted as one `at_fixed_time`-triggered
 * `exchange` rule whose timestamp list is those instants written out.
 */
export interface DcaForm {
  ruleName: string;
  /** `buy` spends the quote token for {@link token}; `sell` spends
   * {@link token} for the quote token. */
  side: "buy" | "sell";
  /** The traded (non-quote) side. Never {@link DCA_QUOTE_TOKEN} itself — an
   * identical pair names no pool. The chain's native coin *is* tradable here:
   * the engine routes a native leg through its venue's wrapped form (see
   * {@link SwapForm.fromToken}), so leaving it out of a picker is a **product
   * choice** rather than an engine limit. */
  token: RoutingToken;
  /** The number as typed, counted in the units of whatever each fire *spends*:
   * the quote token when buying, {@link token} when selling. */
  amount: string;
  /** One of {@link DCA_INTERVALS_SECONDS} — the gap between consecutive
   * executions, not a `periodic` interval. */
  intervalSeconds: number;
  /** The first execution, as an RFC-3339 instant; `""` while unpicked, which
   * is the state the opening draft is un-committable in.
   *
   * Spelled UTC (`new Date(...).toISOString()`) so the committed document
   * names the same instant wherever it is read back. An instant already in the
   * past is refused before commit rather than emitted: the engine's
   * `at_fixed_time` never fires a timestamp that has already gone by, so such
   * a rule would land cleanly on chain and then silently do nothing. */
  startAt: string;
  /** Whether the user set an end at all.
   *
   * `false` — the default — does not mean "forever": this form enumerates
   * every fire, so there is no finite list for an open-ended run and a DCA
   * that repeats until revoked is not expressible here (see
   * {@link buildDcaDsl}). It means *no end the user chose*, and the run takes
   * the longest one the document can carry, {@link DCA_MAX_ROUNDS}. That is
   * only honest because the surface states the resulting last fire as a date
   * — an unbounded-looking toggle hiding a real end nobody was shown would
   * not be. See {@link dcaEffectiveRounds}. */
  boundedRounds: boolean;
  /** How many executions to schedule, as typed — between
   * {@link DCA_MIN_ROUNDS} and {@link DCA_MAX_ROUNDS}.
   *
   * Read only while {@link boundedRounds} is `true`; kept across a toggle off
   * and back on so the count the user typed survives, the way
   * `RoutingCard`'s remembered bounds do. */
  rounds: string;
}

/**
 * Everything the Routing form collects.
 *
 * `recipients` is a list rather than a single destination because the DSL has
 * two send actions and the engine relays both: one payee is `send_one`,
 * several is `send_batch`, which the engine redeems **atomically** — either
 * every payee is paid or none is (`core/engine/src/redeem/resolve.rs`).
 * Expressing a split as several one-payee rules instead would lose exactly
 * that guarantee.
 */
export interface RoutingForm {
  ruleName: string;
  /** The asset the **trigger** watches — what has to arrive for the rule to
   * fire. What each fire pays *out* is per payee (see
   * {@link RoutingRecipient.amountUnit}); watching one asset and paying another
   * is an ordinary rule, not a contradiction. The one payee that cannot
   * disagree is a `"percent"` one, which is paid a share of this very transfer
   * and therefore always in this asset.
   *
   * Ignored when `condition.kind === "anyTx"`, which emits no `trigger.value`
   * at all and therefore watches every token the chain carries whatever this
   * says. The value is still carried rather than cleared, so switching back to
   * a condition that names a token restores the one that was chosen. */
  token: RoutingToken;
  condition: RoutingCondition;
  /** Always at least one entry — the UI keeps a blank first row rather than an
   * empty list, so "no payee yet" and "one unfilled payee" are the same state
   * and validation has one shape instead of two. */
  recipients: RoutingRecipient[];
}
