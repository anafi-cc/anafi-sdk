export type Hex = `0x${string}`;

/**
 * The incoming-amount filter the Routing form exposes.
 *
 * - `anyTx` emits **no** `trigger.value` at all. That is not "any token": a
 *   value-less `incoming_tx` watches the chain's own native coin
 *   (`NetworkChainParams::native_token` — ETH on the Ethereum networks and on
 *   Anvil, OKB on X Layer), which is what makes it the one condition that fires
 *   on a plain wallet-to-wallet send.
 * - `any` is the open-upper range `0.. <TOKEN>` (`ValueRange::OpenHi`) — any
 *   amount, but of a *named* token.
 * - `below` is `ValueRange::OpenLo`, `between` is `ValueRange::Bounded`.
 *
 * The DSL also has an exact-value shape (`Exact`), which this form doesn't
 * surface.
 */
export type RoutingCondition = { kind: "anyTx" } | { kind: "any" } | { kind: "below"; max: string } | { kind: "between"; min: string; max: string };

/**
 * A token the deployed stack can watch and move. `USDC` is the mock ERC-20
 * `Deploy.s.sol` registers with the engine; `ETH` is the native coin on the
 * networks this vocabulary is filled in for today.
 *
 * That second half is only true **on Anvil and the Ethereum networks**.
 * Nativeness is a property of the *(token, network)* pair rather than of the
 * token — `Token::is_native_on` in `core/engine/src/token_registry.rs` is the
 * table that decides — and on X Layer the native coin is OKB while ETH is an
 * ordinary bridged ERC-20 needing a registry entry and a contract address like
 * any other. So this type, {@link NATIVE_ROUTING_TOKEN} and
 * {@link isNativeToken} all encode a fact about one network as though it were a
 * fact about the token, which they will have to stop doing before the X Layer
 * entry in `frontend/webapp/src/config.ts` is filled in — its stub carries the
 * same note beside the addresses that would have to change.
 */
export type RoutingToken = "USDC" | "ETH";

/** Every {@link RoutingToken}, as the values rather than the type, so a caller
 * that has to enumerate them — the DSL reader's `value:` grammar, a `<select>`
 * — derives its list from the type instead of respelling it and silently
 * failing on a token added here. */
export const ROUTING_TOKENS: readonly RoutingToken[] = ["USDC", "ETH"];

/** The asset a value-less `incoming_tx` watches, whatever else a form says —
 * see {@link RoutingForm.token}. Named rather than spelled `"ETH"` at each site
 * so the reason is attached to the value; it is the *chain's* coin, so this
 * constant is network-dependent in the way {@link RoutingToken} describes. */
export const NATIVE_ROUTING_TOKEN: RoutingToken = "ETH";

/** Decimals per token: USDC is 6 by `Deploy.s.sol`, and every native coin the
 * engine supports is 18 (`Token::decimals`). */
export const TOKEN_DECIMALS: Record<RoutingToken, number> = { USDC: 6, ETH: 18 };

/** Whether a token is the chain's native coin rather than an ERC-20 — which
 * decides how a balance is read and how funding is sent. Answers for Anvil and
 * the Ethereum networks only; see {@link RoutingToken} for why it cannot stay a
 * function of the token alone. */
export function isNativeToken(token: RoutingToken): boolean {
  return token === NATIVE_ROUTING_TOKEN;
}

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
