export type Hex = `0x${string}`;

/**
 * A wallet's DSL identity as `AnafiDslRegistry.commitments(aa)` holds it: the
 * committed document's commitment and the registry's per-wallet version, which
 * rises by one on every commit. The registry's "nothing committed" pair
 * (version 0, the zero hash) is never an `OnChainDsl`; every reader maps it to `null`.
 */
export interface OnChainDsl {
  /** The committed document's DSL commitment hash. */
  hash: Hex;
  /** The positive registry version, which rises by 1 per commit. */
  version: number;
}

/**
 * One sanity warning of the engine over a staged document, as the engine
 * seals it to the pusher.
 */
export interface DslStageWarning {
  /** The stable snake_case name of the engine's check that found it, such as
   * `fee_token_share_spends_top_ups`: a caller that shows its own text for a
   * check matches on this name, never on `message`. */
  check: string;
  /** The authored name of the one rule the warning is about, or `null` for a
   * warning about the whole document or about several rules. A caller that
   * shows its own text for the warning of one rule matches on `check` and
   * this name, never on `message`. */
  rule: string | null;
  /** The engine's text of the warning, to show verbatim. */
  message: string;
}

/**
 * Each chain's EVM chain id, keyed by its canonical token. The Rust
 * implementation of the network table owns both, and `test/network.test.ts` holds
 * this copy equal to `test/vectors.json`'s `networkChainIds` entry.
 */
export const NETWORK_CHAIN_IDS = {
  anvil: 31337,
  "ethereum-sepolia": 11155111,
  ethereum: 1,
  xlayer: 196,
  polygon: 137,
  "polygon-amoy": 80002,
} as const satisfies Record<string, number>;

/**
 * A chain's canonical token, spelled exactly as the Rust implementation of the network table writes
 * it — the one string clap, serde and `Display` all encode a variant to.
 *
 * The set is closed, and Rust owns it. A spelling outside the Rust network table names
 * no deployment. The DSL seal's domain tag carries this token. A near miss,
 * such as `x-layer`, produces an envelope that no engine can open.
 */
export type Network = keyof typeof NETWORK_CHAIN_IDS;

/**
 * Every chain Anafi names, in {@link NETWORK_CHAIN_IDS} order, for a caller
 * that enumerates the set or tests a runtime string against it.
 */
export const NETWORKS: readonly Network[] = Object.keys(NETWORK_CHAIN_IDS) as Network[];

/**
 * The incoming-amount filter the Routing form exposes.
 *
 * - `anyTx` emits **no** `trigger.value` at all, and an `incoming_tx` names its
 *   token inside that range — so dropping the range drops the token filter
 *   along with the amount filter. Such a rule watches *every* token the chain
 *   carries: its native coin plus every token the engine has an address for,
 *   narrowed by `global.token_allowlist` where a document sets one
 *   (the engine's watch set of a transfer trigger). That is what
 *   makes it the one condition firing on a plain wallet-to-wallet send of
 *   anything, and it is what {@link ANY_WATCHED_TOKEN} answers for.
 * - `any` is the open-upper range `0.. <TOKEN>` — any
 *   amount, but of a *named* token.
 * - `above` is the open-upper range `<min>.. <TOKEN>` with a positive `min`,
 *   also an open-upper range.
 * - `below` is the open-lower range, `between` is the bounded range.
 *
 * The DSL also has an exact-value shape, which this form doesn't
 * surface.
 */
export type RoutingCondition =
  | { kind: "anyTx" }
  | { kind: "any" }
  | { kind: "above"; min: string }
  | { kind: "below"; max: string }
  | { kind: "between"; min: string; max: string };

/**
 * A token symbol that a Routing rule can name. This type holds every symbol of
 * the DSL's token set.
 *
 * A symbol uses the canonical, case-sensitive DSL spelling. `USDC.e`
 * distinguishes bridged USDC. `USDT0` uses ASCII for the contract's `USD₮0`
 * symbol. `xETH`, `WETH`, and `ETH` name different assets.
 *
 * Emit these case-sensitive symbols from the form.
 *
 * This type does not encode token availability or native status for a network.
 * ETH is native on Anvil and Ethereum networks. OKB is native on X Layer, and
 * POL is native on Polygon PoS.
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
  | "EURe"
  | "DAI"
  | "USDS"
  | "RLUSD"
  | "wstETH"
  | "weETH"
  | "cbBTC"
  | "UNI"
  | "PAXG"
  | "EURC";

/** One ERC-20 of the chain: the symbol a document names and its contract. */
export interface Erc20Token {
  symbol: RoutingToken;
  address: Hex;
}

/**
 * Sentinel for a transaction trigger with no range.
 *
 * The trigger watches the native coin and all registered tokens.
 */
export const ANY_WATCHED_TOKEN = "any" as const;

/** The asset a trigger watches: one token, or {@link ANY_WATCHED_TOKEN} for a
 * rule that watches every token the chain carries. */
export type WatchedAsset = RoutingToken | typeof ANY_WATCHED_TOKEN;

/** Provides every {@link RoutingToken} value as a runtime array. */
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
  "DAI",
  "USDS",
  "RLUSD",
  "wstETH",
  "weETH",
  "cbBTC",
  "UNI",
  "PAXG",
  "EURC",
];

/**
 * Defines the decimals for each token symbol, as the Rust token table
 * specifies. Each symbol has the same decimal
 * scale on the built-in networks. The engine checks each registered contract's
 * `decimals()` value at boot.
 *
 * Native coins and most ERC-20 tokens use 18 decimals. xSOL uses 9. WBTC,
 * xBTC, uniBTC, and cbBTC use 8. USDC, USDC.e, USDT, USDT0, USDG, PYUSD, and
 * EURC use 6.
 */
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
  DAI: 18,
  USDS: 18,
  RLUSD: 18,
  wstETH: 18,
  weETH: 18,
  cbBTC: 8,
  UNI: 18,
  PAXG: 18,
  EURC: 6,
};

/**
 * What an amount counts in — a Routing payee's {@link RoutingRecipient.amount}
 * or a Swap's {@link SwapForm.amount}: a token, for a literal `"<n> <TOKEN>"`,
 * or `"percent"`, for a share of the incoming transfer that fired the rule
 * (`"trigger.value * <n>%"`).
 *
 * `percent` carries no token. The engine applies its ratio to `trigger.value`
 * and keeps that value's token.
 */
export type RoutingAmountUnit = RoutingToken | "percent";

/** Whose bank account an off-ramp pays, the way the DSL's `off_ramp` `to:`
 * and Monerium's counterpart name it: a natural person by first and last name
 * apart, or a company by its registered name. */
export type BankHolder =
  | { kind: "person"; firstName: string; lastName: string }
  | { kind: "company"; companyName: string };

/**
 * The bank account an off-ramp payee is paid into — the `to:` block of the
 * DSL's `off_ramp` action, plus the
 * transfer's reference line.
 */
export interface BankPayee {
  /** Canonical spelling — uppercase, no spaces — the only one the DSL
   * accepts. */
  iban: string;
  /** The account holder. Every supplied name must contain a non-whitespace character. */
  holder: BankHolder;
  /** The account holder's ISO 3166-1 alpha-2 country code, as 2 uppercase ASCII letters. */
  country: string;
  /** The transfer reference. An empty string omits the memo. Otherwise, the memo has at most 140 Unicode characters and at least 5 after removal of outer whitespace. */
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
   * `value:`, and the engine resolves each independently,
   * so one fire can pay one address a
   * literal 5 ETH, another 20 USDC, and a third half of whatever arrived.
   * Distinct from {@link RoutingForm.token}, which is the asset the *trigger*
   * watches. A percent payee receives the asset from the transfer that fires the
   * rule. For a token-specific incoming-transfer condition, that asset is
   * {@link RoutingForm.token}. Under `anyTx`, {@link RoutingForm.token} is
   * ignored. */
  amountUnit: RoutingAmountUnit;
}

/**
 * When a Routing or Swap rule fires: an incoming-transfer condition or one
 * fixed instant.
 *
 * `atTime` stands for "swap now": the DSL has no manual trigger, so "swap
 * now" is a one-shot `at_fixed_time` a moment in the future. The timestamp is
 * the RFC-3339 text that the DSL carries verbatim, so the form round-trips
 * byte for byte through the emitted document.
 */
export type RoutingTrigger = RoutingCondition | { kind: "atTime"; timestamp: string };

/** Defines an alias for the trigger shapes that {@link SwapForm} accepts. */
export type SwapTrigger = RoutingTrigger;

/**
 * Everything the Swap form collects: sell `amount`, counted in `amountUnit`,
 * for `toToken` when `trigger` fires — emitted as one rule whose action is the
 * DSL's `exchange`.
 *
 * The trigger watches {@link watchedToken} under conditions that name a token.
 * The amount is either a token amount or a share of the transfer that fires the rule.
 * See {@link RoutingAmountUnit}.
 */
export interface SwapForm {
  ruleName: string;
  trigger: SwapTrigger;
  /** The asset whose arrival fires the rule under the conditions that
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
   * A token can be the chain's native coin. The swap aggregator's router
   * takes and pays the native coin itself, so a picker can include it. */
  amountUnit: RoutingAmountUnit;
  /** The asset bought. Must differ from the asset sold; an identical pair
   * names no pool and the engine refuses it. */
  toToken: RoutingToken;
  /** Whether the rule emails its account's inbox each time it fires — see
   * {@link RoutingForm.notifyByEmail}. */
  notifyByEmail: boolean;
}

/**
 * Defines the USDG pivot token of X Layer: the fixed quote side of each DCA.
 */
export const SWAP_PIVOT_TOKEN: RoutingToken = "USDG";

/**
 * Defines how often the rule fires. `once` fires one time, at the first
 * execution, as a one-shot `at_fixed_time` trigger. Every other value maps to
 * a calendar schedule anchored on the first execution's wall clock, and each
 * such schedule carries a day filter. Hourly schedules use `*:MM` as the time
 * of day. Other schedules use `HH:MM`. See {@link buildDcaDsl} for the
 * emitted schedule.
 */
export type DcaCadence = "once" | "hourly" | "daily" | "weekly" | "monthly";

/** Provides the DCA cadence values in display order. */
export const DCA_CADENCES: readonly DcaCadence[] = ["once", "hourly", "daily", "weekly", "monthly"];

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
   * Under `once`, emitted as the one `at_fixed_time` timestamp. Under every
   * calendar cadence, emitted as the rule-level `start:` bound (spelled UTC via
   * `new Date(...).toISOString()`), and also as the anchor the cadence is read
   * off: its wall-clock reading in {@link timezone} names the `time_of_day` —
   * the minute alone under `hourly` — and, per cadence, the weekday or the day
   * of month. */
  startAt: string;
  /** The IANA timezone every calendar cadence keeps time in — the browser's
   * own at draft time, read back verbatim from a committed document. A `once`
   * document names no zone. */
  timezone: string;
  /** The stop time as an RFC-3339 instant, emitted as the rule's `expiry:`.
   * An empty string means no end. The rule then runs until revocation or
   * removal. A `once` rule emits no `expiry:`. */
  expiresAt: string;
  /** Whether the rule emails its account's inbox each time it fires — see
   * {@link RoutingForm.notifyByEmail}. */
  notifyByEmail: boolean;
}

/** The schedule part of a {@link DcaForm}: the cadence, its timezone, the
 * first execution and the optional end. */
export type DcaSchedule = Pick<DcaForm, "cadence" | "timezone" | "startAt" | "expiresAt">;

/** The cadences a standing order repeats on: the calendar cadences of a
 * recurring payment. Every one is a {@link DcaCadence}, so the schedule emits
 * through the DCA rule's schedule builder. */
export type StandingOrderCadence = Extract<DcaCadence, "daily" | "weekly" | "monthly">;

/** Provides the standing order cadence values in display order. */
export const STANDING_ORDER_CADENCES: readonly StandingOrderCadence[] = ["daily", "weekly", "monthly"];

/**
 * Everything the Standing order form collects: pay `recipients` on
 * `cadence`, from `startAt` until `expiresAt` — or until revoked, when no end
 * is set. The schedule fields mean what they mean on {@link DcaForm}.
 */
export interface StandingOrderForm {
  ruleName: string;
  /** The payees, in row order, never empty. Each is paid a literal amount: a
   * calendar fire carries no `trigger.value` for a share to be a share of. */
  recipients: RoutingRecipient[];
  /** How often the rule pays — see {@link StandingOrderCadence}. */
  cadence: StandingOrderCadence;
  /** The first payment, as an RFC-3339 instant — see {@link DcaForm.startAt}. */
  startAt: string;
  /** The IANA timezone the schedule keeps time in — see {@link DcaForm.timezone}. */
  timezone: string;
  /** The stop time as an RFC-3339 instant, or `""` for no end — see {@link DcaForm.expiresAt}. */
  expiresAt: string;
  /** Whether the rule emails its account's inbox each time it fires — see
   * {@link RoutingForm.notifyByEmail}. */
  notifyByEmail: boolean;
}

/**
 * Everything the Limit order form collects: sell `amount` of `fromToken` for
 * `toToken` each time `trigger` fires, until `expiresAt` — or until revoked, when
 * no end is set.
 */
export interface LimitForm {
  ruleName: string;
  /** The `price_crossed` trigger the trade waits on. Its token is always a
   * concrete symbol, so the document follows from the form alone. */
  trigger: PriceTrigger;
  /** Draft-only, never in the document. `true`: the watched token may follow
   * the trade's priced side; `false`: the watched token stays as it is. */
  watchedTokenFollows: boolean;
  /** The number as typed, counted in {@link fromToken}'s units. */
  amount: string;
  /** The asset the trade sells — always a literal amount of it. */
  fromToken: RoutingToken;
  /** The asset the trade buys. */
  toToken: RoutingToken;
  /** RFC-3339 instant of the rule's `expiry:`, or "" for no end. */
  expiresAt: string;
  /** Whether the rule emails its account's inbox each time it fires — see
   * {@link RoutingForm.notifyByEmail}. */
  notifyByEmail: boolean;
}

/** Which side of a `price_crossed` level is the on side: `above` is on at a
 * price at or over the level, `below` at a price at or under it. */
export type PriceDirection = "above" | "below";

/**
 * A `price_crossed` trigger: the rule fires
 * when the USD price of `token` crosses `priceUsd` in `direction` and stays on
 * that side for `holdSeconds`. A cross less than `cooldownSeconds` after the
 * last fire starts no hold.
 */
export interface PriceTrigger {
  token: RoutingToken;
  direction: PriceDirection;
  /** The level in US dollars, as typed: a decimal text that `isPriceUsdText`
   * (`priceTriggerDsl.ts`) accepts once the form is complete. */
  priceUsd: string;
  /** How long the price stays past the level before the rule fires, in whole
   * seconds; `0` fires at the cross. */
  holdSeconds: number;
  /** How long after a fire a cross is skipped, in whole seconds; `0` skips
   * none, and {@link PRICE_TRIGGER_ONE_SHOT_COOLDOWN_SECONDS} fires the rule once. */
  cooldownSeconds: number;
}

/** The cooldown that makes a price trigger fire once: 100 years, which no
 * second cross can outlast. */
export const PRICE_TRIGGER_ONE_SHOT_COOLDOWN_SECONDS = 3_153_600_000;

/**
 * Defines the values that the Routing form collects.
 *
 * The form maps one on-chain payee to `send_one` and multiple on-chain payees
 * to `send_batch`. The engine redeems a batch atomically. It pays all on-chain
 * payees or none.
 *
 * A payee with a {@link RoutingRecipient.bank} uses an `off_ramp` action.
 * The atomic guarantee applies only to the on-chain payees.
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
  /** The recipients of the rule. A valid form contains at least one recipient. */
  recipients: RoutingRecipient[];
  /** Whether the rule emails its account's inbox each time it fires: a
   * `notify` on the email channel after the rule's own action, carrying the
   * form's fixed message ({@link FORM_NOTIFY_MESSAGES}). The rule names no
   * inbox: every `notify` of a document mails its `global.notification_email`,
   * which the engine refuses at staging unless it is the inbox the account
   * verified. */
  notifyByEmail: boolean;
}
