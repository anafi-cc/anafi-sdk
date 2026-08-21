export type Hex = `0x${string}`;

/**
 * The incoming-amount filter the Routing form exposes.
 *
 * - `anyTx` emits **no** `trigger.value` at all. That is not "any token": a
 *   value-less `incoming_tx` watches the chain's own native coin
 *   (the engine's `chain_registry::native_token` — ETH on the Ethereum
 *   networks and on Anvil, OKB on X Layer), which is what makes it the one
 *   condition that fires on a plain wallet-to-wallet send.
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
 * engine's own `Token` enum in `core/engine/src/token_registry.rs`. A symbol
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
 * (`core/engine/src/token_registry.rs`): per-symbol rather than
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
   * at all and therefore watches the chain's native coin whatever this says.
   * The value is still carried rather than cleared, so switching back to a
   * condition that names a token restores the one that was chosen. */
  token: RoutingToken;
  condition: RoutingCondition;
  /** Always at least one entry — the UI keeps a blank first row rather than an
   * empty list, so "no payee yet" and "one unfilled payee" are the same state
   * and validation has one shape instead of two. */
  recipients: RoutingRecipient[];
}
