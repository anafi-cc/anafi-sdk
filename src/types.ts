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
 * A token the local stack can actually watch and move. `USDC` is the mock
 * ERC-20 `Deploy.s.sol` registers with the engine; `ETH` is the chain's native
 * coin, which needs no registry entry (`Token::is_native_on`) and no contract.
 */
export type RoutingToken = "USDC" | "ETH";

/** The chain's own coin, and so the asset a value-less `incoming_tx` watches
 * whatever else a form says — see {@link RoutingForm.token}. Named rather than
 * spelled `"ETH"` at each site so the reason is attached to the value. */
export const NATIVE_ROUTING_TOKEN: RoutingToken = "ETH";

/** Decimals per token: USDC is 6 by `Deploy.s.sol`, and every native coin the
 * engine supports is 18 (`Token::decimals`). */
export const TOKEN_DECIMALS: Record<RoutingToken, number> = { USDC: 6, ETH: 18 };

/** Whether a token is the chain's native coin rather than an ERC-20 — which
 * decides how a balance is read and how funding is sent. */
export function isNativeToken(token: RoutingToken): boolean {
  return token === "ETH";
}

/** One payee of a routing rule: where a fire sends, how much, and of what. */
export interface RoutingRecipient {
  destination: Hex;
  /** In the token's display units, as typed — `buildRoutingDsl` emits it
   * verbatim inside `"<amount> <TOKEN>"`, which is where the engine parses it. */
  amount: string;
  /** Per payee, not per rule: `send_batch` gives every recipient its own
   * `value: "<n> <TOKEN>"`, and the engine resolves each independently
   * (`core/engine/src/redeem/resolve.rs`), so one fire can pay one address in
   * ETH and another in USDC. Distinct from {@link RoutingForm.token}, which is
   * the asset the *trigger* watches. */
  token: RoutingToken;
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
   * {@link RoutingRecipient.token}); watching one asset and paying another is
   * an ordinary rule, not a contradiction.
   *
   * Ignored when `condition.kind === "anyTx"`, which emits no `trigger.value`
   * at all and therefore watches the chain's native coin whatever this says —
   * the UI pins it to the native token in that case rather than displaying a
   * choice that has no effect. */
  token: RoutingToken;
  condition: RoutingCondition;
  /** Always at least one entry — the UI keeps a blank first row rather than an
   * empty list, so "no payee yet" and "one unfilled payee" are the same state
   * and validation has one shape instead of two. */
  recipients: RoutingRecipient[];
}
