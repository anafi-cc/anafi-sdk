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

/** Decimals per token: USDC is 6 by `Deploy.s.sol`, and every native coin the
 * engine supports is 18 (`Token::decimals`). */
export const TOKEN_DECIMALS: Record<RoutingToken, number> = { USDC: 6, ETH: 18 };

/** Whether a token is the chain's native coin rather than an ERC-20 — which
 * decides how a balance is read and how funding is sent. */
export function isNativeToken(token: RoutingToken): boolean {
  return token === "ETH";
}

/** One payee of a routing rule: where a fire sends, and how much. */
export interface RoutingRecipient {
  destination: Hex;
  /** In the token's display units, as typed — `buildRoutingDsl` emits it
   * verbatim inside `"<amount> <TOKEN>"`, which is where the engine parses it. */
  amount: string;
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
  /** The token the rule watches *and* sends. One field, because the engine
   * resolves each send's amount against the same registry the trigger uses and
   * a rule that routes a token it never watches is not a shape this form is
   * for. */
  token: RoutingToken;
  condition: RoutingCondition;
  /** Always at least one entry — the UI keeps a blank first row rather than an
   * empty list, so "no payee yet" and "one unfilled payee" are the same state
   * and validation has one shape instead of two. */
  recipients: RoutingRecipient[];
}
