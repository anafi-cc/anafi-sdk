export type Hex = `0x${string}`;

/**
 * A wallet's DSL identity as `AnafiDslRegistry.commitments(aa)` holds it: the
 * committed document's commitment and the registry's per-wallet version, which
 * rises by one on every commit. The registry's "nothing committed" pair
 * (version 0, the zero hash) is never an `OnChainDsl`; every reader maps it to `null`.
 */
export interface OnChainDsl {
  hash: Hex;
  version: number;
}

/**
 * Every chain Anafi names — the values behind {@link Network}, for a caller
 * that enumerates the set or tests a runtime string against it. Rust's
 * `Network::ALL` (`core/common/src/network.rs`) owns the set, and
 * `test/vectors.json` is what pins this copy equal to it.
 */
export const NETWORKS = ["anvil", "ethereum-sepolia", "ethereum", "xlayer", "xlayer-testnet", "polygon", "polygon-amoy"] as const;

/**
 * A chain's canonical token, spelled exactly as `anafi_common::Network` writes
 * it — the one string clap, serde and `Display` all encode a variant to.
 *
 * The set is closed, and Rust owns it: a spelling outside `Network::ALL` names
 * no deployment. The DSL seal's domain tag carries this token (`seal.ts`'s
 * `dslSealInfo`), so a near miss like `x-layer` produces an envelope no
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
  "ethereum": 1,
  "xlayer": 196,
  "xlayer-testnet": 1952,
  "polygon": 137,
  "polygon-amoy": 80002,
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
 * shared `Token` enum in `core/common/src/token.rs` less Circle's EURC,
 * which no chain the webapp serves has a contract for. A symbol is the token
 * contract's own `symbol()`, case kept, and names one kind of asset: `xETH`
 * (X Layer), `WETH` (Polygon PoS) and `ETH` (the Ethereum networks' coin) are
 * three tokens. Emit these spellings and no others into a rule's YAML — the
 * engine's parser accepts exactly this closed list, case included.
 *
 * Which of these are usable on a given chain — and which one is that chain's
 * native coin — is a property of the *(token, network)* pair
 * (`Token::is_native_on`), not of the token: ETH is native on Anvil and the
 * Ethereum networks, OKB on X Layer and POL on Polygon PoS. This package
 * therefore carries no chain-wide "the native token" constant; every reader
 * that needs one takes it from the caller, and the webapp's per-chain table
 * (`frontend/webapp/src/config.ts`) is where each chain names its own token
 * set.
 */
export type RoutingToken =
  | "ETH"
  | "WBTC"
  | "xSOL"
  | "USDC"
  | "USDT"
  | "OKB"
  | "LINK"
  | "USDe"
  | "USDG"
  | "PYUSD"
  | "sUSDe"
  | "rsETH"
  | "uniBTC"
  | "frxUSD"
  | "POL"
  | "AAVE"
  | "USDC.e"
  | "USDT0"
  | "WETH"
  | "xETH"
  | "xBTC"
  | "wSPYx"
  | "wNVDAx"
  | "PAXGy"
  | "EURe";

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
  "xSOL",
  "USDC",
  "USDT",
  "OKB",
  "LINK",
  "USDe",
  "USDG",
  "PYUSD",
  "sUSDe",
  "rsETH",
  "uniBTC",
  "frxUSD",
  "POL",
  "AAVE",
  "USDC.e",
  "USDT0",
  "WETH",
  "xETH",
  "xBTC",
  "wSPYx",
  "wNVDAx",
  "PAXGy",
  "EURe",
];

/** Decimals per token symbol, mirroring
 * `Token::conventional_decimals` (`core/common/src/token.rs`): per-symbol
 * rather than per-(token, network), which holds because each symbol names one
 * asset and every chain the engine registers it on deploys it at this scale —
 * the engine checks each registered contract's own `decimals()` at boot.
 * Native coins and most ERC-20s are 18; xSOL keeps Solana's 9-decimal lamport
 * scale; bitcoin's 8 for WBTC/xBTC/uniBTC; the 6-decimal stablecoin convention
 * for USDC/USDC.e/USDT/USDT0/USDG/PYUSD. */
export const TOKEN_DECIMALS: Record<RoutingToken, number> = {
  ETH: 18,
  WETH: 18,
  xETH: 18,
  OKB: 18,
  POL: 18,
  WBTC: 8,
  xBTC: 8,
  uniBTC: 8,
  xSOL: 9,
  USDC: 6,
  "USDC.e": 6,
  USDT: 6,
  USDT0: 6,
  USDG: 6,
  PYUSD: 6,
  LINK: 18,
  USDe: 18,
  sUSDe: 18,
  rsETH: 18,
  frxUSD: 18,
  AAVE: 18,
  wSPYx: 18,
  wNVDAx: 18,
  PAXGy: 18,
  EURe: 18,
};

/**
 * What an amount counts in — a Routing payee's {@link RoutingRecipient.amount}
 * or a Swap's {@link SwapForm.amount}: a token, for a literal `"<n> <TOKEN>"`,
 * or `"percent"`, for a share of the incoming transfer that fired the rule
 * (`"trigger.value * <n>%"`).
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

/** Whose bank account an off-ramp pays, the way the DSL's `off_ramp` `to:`
 * and Monerium's counterpart name it: a natural person by first and last name
 * apart, or a company by its registered name. */
export type BankHolder = { kind: "person"; firstName: string; lastName: string } | { kind: "company"; companyName: string };

/**
 * The bank account an off-ramp payee is paid into — the `to:` block of the
 * DSL's `off_ramp` action (`core/dsl/examples/12_off_ramp.yaml`), plus the
 * transfer's reference line.
 */
export interface BankPayee {
  /** Canonical spelling — uppercase, no spaces — the only one the DSL
   * accepts. */
  iban: string;
  holder: BankHolder;
  /** ISO 3166-1 alpha-2 country of the account holder. */
  country: string;
  /** The SEPA transfer's reference line; `""` for none. */
  memo: string;
}

/** The one provider an off-ramp payee is paid through, and the token it
 * burns: Monerium redeems its own EURe for euros. */
export const OFF_RAMP_PROVIDER = "monerium";
export const OFF_RAMP_TOKEN: RoutingToken = "EURe";

/** One payee of a routing rule: where a fire sends, how much, and of what. */
export interface RoutingRecipient {
  /** The on-chain address this payee is sent to. Ignored while {@link bank}
   * is set, but kept rather than cleared, so switching the row back to the
   * on-chain rail restores the address that was chosen. */
  destination: Hex;
  /**
   * Set when this payee is paid off chain instead: the row becomes an
   * `off_ramp` action through Monerium, which burns the amount in EURe from
   * the wallet and pays the same number of euros to this bank account by
   * SEPA. Its {@link amountUnit} is then `EURe` or `"percent"` (a share of an
   * EURe trigger) — the DSL refuses an off-ramp value in any other token.
   */
  bank?: BankPayee;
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
 * Everything the Swap form collects: sell `amount`, counted in `amountUnit`,
 * for `toToken` when `trigger` fires — emitted as one rule whose action is the
 * DSL's `exchange` (`core/dsl/examples/05_exchange.yaml`).
 *
 * Routing's own shape with the payee list replaced by one bought token: the
 * trigger watches {@link watchedToken} under the conditions that name one, and
 * the amount counts in a token of its own or as a share of the transfer that
 * fired the rule — Routing's {@link RoutingAmountUnit}, for the reason that
 * type gives: a share names no token, so a form that carried a sold token
 * beside it could hold an asset the document then ignores.
 */
export interface SwapForm {
  ruleName: string;
  trigger: SwapTrigger;
  /** The asset whose arrival fires the rule under the three conditions that
   * name one (`any`, `below`, `between`) — the token their `value:` range is
   * spelled in, and so also the asset a `"percent"` amount sells there.
   * Ignored under `anyTx`, which watches every token, and under `atTime`,
   * which watches no transfer; carried rather than cleared so switching back
   * restores it, exactly as {@link RoutingForm.token} is. */
  watchedToken: RoutingToken;
  /** The number as typed, counted in whatever {@link amountUnit} says. */
  amount: string;
  /** A token, for a literal `"<n> <TOKEN>"` sold on every fire, or
   * `"percent"`, for `"trigger.value * <n>%"` — a share of the transfer that
   * fired the rule, sold in whichever asset that transfer carried. Under
   * `anyTx` that is whatever arrived.
   *
   * A token may be the chain's native coin: pools trade ERC-20s, so
   * `resolve_swap` (`core/engine/src/redeem/resolve.rs`) routes a native leg
   * as its venue's `SwapVenue::wrapped_native` — WOKB on X Layer mainnet
   * (`builtin_wrapped_native`) — and the router wraps the execution's own
   * `value` on the way in and unwraps on the way out. Only a network with no
   * configured wrapper refuses that leg, and only that leg. A picker that
   * leaves the native coin out is therefore making a **product choice**, not
   * honouring an engine limit. */
  amountUnit: RoutingAmountUnit;
  /** The asset bought. Must differ from the asset sold; an identical pair
   * names no pool and the engine refuses it. */
  toToken: RoutingToken;
  /** Whether the rule emails its account's inbox each time it fires — see
   * {@link RoutingForm.notifyByEmail}. */
  notifyByEmail: boolean;
}

/**
 * The token the engine's swap venue pivots every pair through —
 * `SWAP_PIVOT` in `core/common/src/swap_routes/xlayer.rs`, which is
 * `Token::Usdg` (USDG).
 *
 * Routing consequence, from `SwapRoutes::pool_path`: a pair
 * with this token on either side crosses that token's own pool directly, one
 * hop; any other pair goes `in → pivot → out` in one atomic `exactInput`. Both
 * `exchange` surfaces state which case a rule is in, so the symbol is named
 * here once rather than spelled at each of them.
 */
export const SWAP_PIVOT_TOKEN: RoutingToken = "USDG";

/** How often a DCA fires. All four are `calendar` schedules anchored on the
 * first execution's own wall clock: `hourly` on the DSL's wildcard hour
 * (`"*:MM"`), the other three on a plain `"HH:MM"` under a day filter. See
 * {@link buildDcaDsl} for what each cadence emits. */
export type DcaCadence = "hourly" | "daily" | "weekly" | "monthly";

/** The cadences in the order the card's chip row offers them. */
export const DCA_CADENCES: readonly DcaCadence[] = ["hourly", "daily", "weekly", "monthly"];

/**
 * Everything the DCA form collects: spend `amount` of `fromToken` for
 * `toToken` on `cadence`, from `startAt` until `expiresAt` — or until revoked,
 * when no end is set.
 */
export interface DcaForm {
  ruleName: string;
  /** The asset each fire spends — always a literal amount of it, since a
   * calendar fire carries no `trigger.value` for a share to be a share of.
   * Either leg may be the chain's native coin (see
   * {@link SwapForm.amountUnit}), so leaving it out of a picker is a
   * **product choice** rather than an engine limit. */
  fromToken: RoutingToken;
  /** The asset each fire buys. Must differ from {@link fromToken}; an
   * identical pair names no pool and the engine refuses it. */
  toToken: RoutingToken;
  /** The number as typed, counted in {@link fromToken}'s units. */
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
  /** Whether the rule emails its account's inbox each time it fires — see
   * {@link RoutingForm.notifyByEmail}. */
  notifyByEmail: boolean;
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
 *
 * A payee with a {@link RoutingRecipient.bank} is paid by an `off_ramp` action
 * of its own instead, which the engine places with Monerium beside the
 * redemption — so the all-or-nothing guarantee covers the on-chain payees
 * only.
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
  /** Whether the rule emails its account's inbox each time it fires: a
   * `notify` on the email channel after the rule's own action, carrying the
   * form's fixed message ({@link FORM_NOTIFY_MESSAGES}). The rule names no
   * inbox: every `notify` of a document mails its `global.notification_email`,
   * which the engine refuses at staging unless it is the inbox the account
   * verified. */
  notifyByEmail: boolean;
}
