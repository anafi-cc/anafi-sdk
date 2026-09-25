export type Hex = `0x${string}`;

/**
 * Every chain Anafi names — the values behind {@link Network}, for a caller
 * that enumerates the set or tests a runtime string against it. Rust's
 * `Network::ALL` (`core/common/src/network.rs`) owns the set, and
 * `test/vectors.json` is what pins this copy equal to it.
 */
export const NETWORKS = ["anvil", "ethereum-sepolia", "ethereum-mainnet", "xlayer-mainnet", "xlayer-testnet"] as const;

/**
 * A chain's canonical token, spelled exactly as `anafi_common::Network` writes
 * it — the one string clap, serde and `Display` all encode a variant to.
 *
 * The set is closed, and Rust owns it: a spelling outside `Network::ALL` names
 * no deployment. The DSL seal's domain tag carries this token (`seal.ts`'s
 * `dslSealInfo`), so a near miss like `xlayermainnet` produces an envelope no
 * engine can open; the union is what makes that a type error here rather than
 * an opaque `422` in a browser.
 */
export type Network = (typeof NETWORKS)[number];

/**
 * Each chain's EVM chain id, mirroring `Network::chain_id()`
 * (`core/common/src/network.rs`) and pinned against it by `test/vectors.json`'s
 * `networkChainIds` entry.
 *
 * A client config names its chain twice — a chain id, for the EIP-712 domains
 * it cross-checks, and a token, for the seal tag — and this table is what
 * `client.ts`'s `createAnafiClient` pairs the two against. Without it a
 * mismatched pair type-checks and yields envelopes sealed for one chain under
 * signatures valid on another.
 */
export const NETWORK_CHAIN_IDS: Record<Network, number> = {
  anvil: 31337,
  "ethereum-sepolia": 11155111,
  "ethereum-mainnet": 1,
  "xlayer-mainnet": 196,
  "xlayer-testnet": 1952,
};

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
 * `atTime` exists because the DSL has no manual trigger — the whole trigger
 * set is `periodic`/`calendar`/`at_fixed_time`/`incoming_tx`
 * (`core/dsl/docs/dsl_spec.schema`), which is exactly what the engine's fold
 * builds fires for (`core/engine/src/fold.rs`) — so "swap now" is
 * expressed as a one-shot `at_fixed_time` a moment in the future. The
 * timestamp is the RFC-3339 text the DSL carries verbatim (validated at build
 * time by `core/dsl/src/build.rs`), not a Date or unix number, so the form
 * round-trips byte-for-byte through the emitted document.
 */
export type RoutingTrigger = RoutingCondition | { kind: "atTime"; timestamp: string };

/**
 * Swap's trigger vocabulary, which is {@link RoutingTrigger}'s exactly.
 *
 * Kept as its own name because the Swap form, its tests and its doc comments
 * all speak of a "trigger" where Routing speaks of a "condition", and the two
 * surfaces document the same shape from their own vocabulary. They were
 * genuinely different types until 2026-09-24, when Routing grew the same
 * one-shot `at_fixed_time` Swap already had.
 */
export type SwapTrigger = RoutingTrigger;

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
 * DSL's `exchange` (`core/dsl/examples/05_exchange.yaml`).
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

/** How often a DCA fires. All four are `calendar` schedules anchored on the
 * first execution's own wall clock: `hourly` on the DSL's wildcard hour
 * (`"*:MM"`), the other three on a plain `"HH:MM"` under a day filter. See
 * {@link buildDcaDsl} for what each cadence emits. */
export type DcaCadence = "hourly" | "daily" | "weekly" | "monthly";

/** The cadences in the order the card's chip row offers them. */
export const DCA_CADENCES: readonly DcaCadence[] = ["hourly", "daily", "weekly", "monthly"];

/**
 * Everything the DCA form collects: trade `amount` against
 * {@link DCA_QUOTE_TOKEN} on `cadence`, from `startAt` until `expiresAt` — or
 * until revoked, when no end is set.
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
  /** How often the rule fires — see {@link DcaCadence}. */
  cadence: DcaCadence;
  /** The first execution, as an RFC-3339 instant; `""` while unpicked, which
   * is the state the opening draft is un-committable in.
   *
   * Emitted as the rule-level `start:` bound (spelled UTC via
   * `new Date(...).toISOString()`), and also as the anchor every cadence is
   * read off: its wall-clock reading in {@link timezone} names the
   * `time_of_day` — the minute alone under `hourly` — and, per cadence, the
   * weekday or the day of month. */
  startAt: string;
  /** The IANA timezone every cadence keeps time in — the browser's own at
   * draft time, read back verbatim from a committed document. */
  timezone: string;
  /** When the run stops, as an RFC-3339 instant emitted as the rule's
   * `expiry:`; `""` means no end was chosen — the rule runs until revoked or
   * removed, which the calendar trigger, unlike the old enumerated-instant
   * encoding, genuinely supports. */
  expiresAt: string;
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
  /** When the rule fires: one of the incoming-transfer conditions, or once at
   * a fixed instant ({@link RoutingTrigger}). Named `condition` rather than
   * `trigger` because every caller, testid and doc comment on the Routing
   * surface already says so, and the emitted document names neither. */
  condition: RoutingTrigger;
  /** Always at least one entry — the UI keeps a blank first row rather than an
   * empty list, so "no payee yet" and "one unfilled payee" are the same state
   * and validation has one shape instead of two. */
  recipients: RoutingRecipient[];
}
