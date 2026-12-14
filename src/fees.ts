import { getAddress, isAddress } from "viem";
import { BackendRequestError } from "./backendErrors";
import { DECIMAL_INTEGER } from "./decimalInteger";
import { responseRecord } from "./responseRecord";
import { ROUTING_TOKENS, type Hex, type RoutingToken } from "./types";

/** `GET /api/wallets/:aa/sponsorship`: whether this network's fees are on, and whether the account has a sponsor. */
export interface WalletSponsorship {
  feesOn: boolean;
  sponsored: boolean;
}

/** The least fee that one leg in `token` pays, in the token's raw units: the backend's wire form of the Rust type of the same name. */
export interface TokenFeeFloor {
  token: RoutingToken;
  /** The token contract, or the zero address for the native coin. */
  tokenAddress: Hex;
  /** A decimal integer string, never a JavaScript number. */
  amountRaw: string;
}

/**
 * `GET /api/fees`: the engine's live fee terms for this network. `feeTokens`
 * stays present in all states. When fees are off, `treasury`, `bps`,
 * `floorUsdCents`, and `observedAt` are `null`, and `floors` is empty.
 */
export interface FeeTerms {
  feesOn: boolean;
  treasury: Hex | null;
  /** The fee of one leg in basis points of its gross amount, before the floor. */
  bps: number | null;
  /** The floor of every leg in US cents, which `floors` gives in each token. */
  floorUsdCents: number | null;
  floors: TokenFeeFloor[];
  /** The fee tokens this network serves, in server order. */
  feeTokens: RoutingToken[];
  /** Unix seconds of the price observation behind `floors`, or `null`. */
  observedAt: number | null;
  /** The gas-cost terms, or `null` when the answer has no `gas` field. */
  gas: FeeGasTerms | null;
}

/** The gas-cost terms of `GET /api/fees`, with wire decimal integers parsed to bigint. */
export interface FeeGasTerms {
  transferCostBoundBaseWei: bigint;
  transferCostBoundPerLegWei: bigint;
  swapCostBoundWei: bigint;
  maxSendBatchRecipients: number;
  rates: TokenGasRate[];
  /** The gas deposits that the adapter collects before the legs, or `null` when the answer has no `deposit` field. */
  deposit: FeeGasDeposit | null;
}

/**
 * The gas deposits of `GET /api/fees`, in wei, at the display gas price of the
 * network: the estimate of the network fee that the adapter collects before
 * the legs. The adapter collects the deposit at the gas price of the
 * transaction, so the real amount follows the gas price. A run that uses more
 * gas than the estimate takes the difference after the legs, and a run that
 * uses less returns the rest. The deposit of a transfer with `n` legs is
 * `transferDepositBaseWei + n * transferDepositPerLegWei`.
 */
export interface FeeGasDeposit {
  transferDepositBaseWei: bigint;
  transferDepositPerLegWei: bigint;
  swapDepositWei: bigint;
  /** The display gas price of the network, at which each deposit of this object is computed, in wei. */
  depositGasPriceWei: bigint;
  /**
   * The largest gas price that the network accepts for a redeem, in wei, or
   * `null` when the answer has no `maxGasPriceWei` field. A
   * `depositGasPriceWei` equal to it is the price limit of the network.
   */
  maxGasPriceWei: bigint | null;
}

/** The gas rate of one fee token: the price of 1 native coin in its smallest unit. */
export interface TokenGasRate {
  token: RoutingToken;
  tokenAddress: Hex;
  tokenUnitsPerNativeCoin: bigint;
}

/** Returns the maximum native-coin cost of a transfer with `legs` adapter legs. */
export function transferCostBoundWei(gas: FeeGasTerms, legs: number): bigint {
  if (!Number.isSafeInteger(legs) || legs < 0) throw new RangeError("transfer legs must be a nonnegative integer");
  return gas.transferCostBoundBaseWei + gas.transferCostBoundPerLegWei * BigInt(legs);
}

/** Returns the native-coin deposit of a transfer with `legs` adapter legs. */
export function transferDepositWei(deposit: FeeGasDeposit, legs: number): bigint {
  if (!Number.isSafeInteger(legs) || legs < 0) throw new RangeError("transfer legs must be a nonnegative integer");
  return deposit.transferDepositBaseWei + deposit.transferDepositPerLegWei * BigInt(legs);
}

/** Converts a wei cost to token base units and rounds every remainder up. */
export function tokenAmountOfWei(costWei: bigint, tokenUnitsPerNativeCoin: bigint): bigint {
  const weiPerNativeCoin = 10n ** 18n;
  return (costWei * tokenUnitsPerNativeCoin + weiPerNativeCoin - 1n) / weiPerNativeCoin;
}

/** How long one fee, sponsorship or testing request may take; the backend answers each from one engine call or two. */
const FEE_READ_TIMEOUT_MS = 10_000;

/** Basis points in a whole: a fee share is never more than its leg. */
const BPS_IN_WHOLE = 10_000;

/**
 * GETs `url`, or POSTs `postBody` to it as JSON, and parses the JSON body of
 * the answer. A missing or non-success answer is a {@link BackendRequestError}.
 */
async function requestBackendJson(url: string, fetchImpl: typeof fetch, postBody?: unknown): Promise<unknown> {
  const method = postBody === undefined ? "GET" : "POST";
  const route = `${method} ${url}`;
  const signal = AbortSignal.timeout(FEE_READ_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchImpl(
      url,
      postBody === undefined
        ? { method, signal }
        : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(postBody), signal },
    );
  } catch (error) {
    throw new BackendRequestError({
      route,
      status: null,
      responseText: "",
      message: `${route} failed: ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
    });
  }
  if (!response.ok)
    throw new BackendRequestError({ route, status: response.status, responseText: await response.text() });
  return response.json();
}

/**
 * Reads `value` as an address in any letter case and returns its checksummed
 * form. Throws an `Error` that names `label` when `value` is not an address.
 */
function readFeeAddress(value: unknown, label: string): Hex {
  if (typeof value !== "string" || !isAddress(value, { strict: false }))
    throw new Error(`${label}: expected an address`);
  return getAddress(value);
}

/** Reads `value` as a safe integer from 0 to `max`. Throws an `Error` that names `label` for any other value. */
function readFeeWholeNumber(value: unknown, label: string, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new Error(`${label}: expected an integer from 0 to ${max}`);
  }
  return value;
}

/** Reads the unique fee tokens that the SDK can route. */
function readFeeTokens(value: unknown): RoutingToken[] {
  if (!Array.isArray(value)) throw new Error("fee terms feeTokens: expected an array");
  const tokens = value.map((token, index) => {
    if (typeof token !== "string" || !(ROUTING_TOKENS as readonly string[]).includes(token)) {
      throw new Error(`fee terms feeTokens[${index}]: expected a known token`);
    }
    return token as RoutingToken;
  });
  if (new Set(tokens).size !== tokens.length) throw new Error("fee terms feeTokens: expected unique tokens");
  return tokens;
}

/**
 * Reads the floors that a form can name. A row in a token outside
 * {@link ROUTING_TOKENS} is dropped. A row of any other wrong shape refuses
 * the answer.
 */
function readTokenFeeFloors(value: unknown): TokenFeeFloor[] {
  if (!Array.isArray(value)) throw new Error("fee terms floors: expected an array");
  const floors: TokenFeeFloor[] = [];
  value.forEach((entry, index) => {
    const label = `fee terms floors[${index}]`;
    const row = responseRecord(entry, label);
    if (typeof row.token !== "string") throw new Error(`${label}.token: expected a symbol`);
    const tokenAddress = readFeeAddress(row.tokenAddress, `${label}.tokenAddress`);
    if (typeof row.amountRaw !== "string" || !DECIMAL_INTEGER.test(row.amountRaw))
      throw new Error(`${label}.amountRaw: expected a decimal integer`);
    if ((ROUTING_TOKENS as readonly string[]).includes(row.token))
      floors.push({ token: row.token as RoutingToken, tokenAddress, amountRaw: row.amountRaw });
  });
  return floors;
}

/** Reads `value` as a decimal integer string and returns it as a bigint. Throws an `Error` that names `label` for any other value. */
function readFeeDecimalBigInt(value: unknown, label: string): bigint {
  if (typeof value !== "string" || !DECIMAL_INTEGER.test(value)) {
    throw new Error(`${label}: expected a decimal integer`);
  }
  return BigInt(value);
}

/** Reads the gas rates, one row for each unique token that the SDK can route. A row of any wrong shape refuses the answer. */
function readTokenGasRates(value: unknown): TokenGasRate[] {
  if (!Array.isArray(value)) throw new Error("fee terms gas.rates: expected an array");
  const rates = value.map((entry, index) => {
    const label = `fee terms gas.rates[${index}]`;
    const row = responseRecord(entry, label);
    if (typeof row.token !== "string" || !(ROUTING_TOKENS as readonly string[]).includes(row.token)) {
      throw new Error(`${label}.token: expected a known token`);
    }
    return {
      token: row.token as RoutingToken,
      tokenAddress: readFeeAddress(row.tokenAddress, `${label}.tokenAddress`),
      tokenUnitsPerNativeCoin: readFeeDecimalBigInt(row.tokenUnitsPerNativeCoin, `${label}.tokenUnitsPerNativeCoin`),
    };
  });
  if (new Set(rates.map((row) => row.token)).size !== rates.length) {
    throw new Error("fee terms gas.rates: expected unique tokens");
  }
  return rates;
}

/**
 * Reads the `deposit` object of the gas terms. A missing or malformed field
 * refuses the answer, except that a missing `maxGasPriceWei` gives `null`; an
 * explicit `maxGasPriceWei: null` is malformed.
 */
function readFeeGasDeposit(value: unknown): FeeGasDeposit {
  const body = responseRecord(value, "fee terms gas.deposit");
  return {
    transferDepositBaseWei: readFeeDecimalBigInt(
      body.transferDepositBaseWei,
      "fee terms gas.deposit.transferDepositBaseWei",
    ),
    transferDepositPerLegWei: readFeeDecimalBigInt(
      body.transferDepositPerLegWei,
      "fee terms gas.deposit.transferDepositPerLegWei",
    ),
    swapDepositWei: readFeeDecimalBigInt(body.swapDepositWei, "fee terms gas.deposit.swapDepositWei"),
    depositGasPriceWei: readFeeDecimalBigInt(body.depositGasPriceWei, "fee terms gas.deposit.depositGasPriceWei"),
    maxGasPriceWei:
      body.maxGasPriceWei === undefined
        ? null
        : readFeeDecimalBigInt(body.maxGasPriceWei, "fee terms gas.deposit.maxGasPriceWei"),
  };
}

/**
 * Reads the complete `gas` object of `GET /api/fees`. A missing or malformed
 * field refuses the answer. A `gas` object with no `deposit` field gives
 * `deposit: null`; an explicit `deposit: null` is malformed.
 */
function readFeeGasTerms(value: unknown): FeeGasTerms {
  const body = responseRecord(value, "fee terms gas");
  return {
    transferCostBoundBaseWei: readFeeDecimalBigInt(
      body.transferCostBoundBaseWei,
      "fee terms gas.transferCostBoundBaseWei",
    ),
    transferCostBoundPerLegWei: readFeeDecimalBigInt(
      body.transferCostBoundPerLegWei,
      "fee terms gas.transferCostBoundPerLegWei",
    ),
    swapCostBoundWei: readFeeDecimalBigInt(body.swapCostBoundWei, "fee terms gas.swapCostBoundWei"),
    maxSendBatchRecipients: readFeeWholeNumber(
      body.maxSendBatchRecipients,
      "fee terms gas.maxSendBatchRecipients",
      Number.MAX_SAFE_INTEGER,
    ),
    rates: readTokenGasRates(body.rates),
    deposit: body.deposit === undefined ? null : readFeeGasDeposit(body.deposit),
  };
}

/**
 * Reads `GET /api/fees` without a cast. A missing or malformed field refuses
 * the answer. An answer with no `gas` field gives `gas: null`; an explicit
 * `gas: null` is malformed.
 */
export async function fetchFeeTerms(backendUrl: string, fetchImpl: typeof fetch): Promise<FeeTerms> {
  const body = responseRecord(await requestBackendJson(`${backendUrl}/api/fees`, fetchImpl), "fee terms");
  const feeTokens = readFeeTokens(body.feeTokens);
  const observedAt =
    body.observedAt === null
      ? null
      : readFeeWholeNumber(body.observedAt, "fee terms observedAt", Number.MAX_SAFE_INTEGER);
  if (typeof body.feesOn !== "boolean") throw new Error("fee terms feesOn: expected a boolean");
  const gas = body.gas === undefined ? null : readFeeGasTerms(body.gas);
  if (!body.feesOn)
    return { feesOn: false, treasury: null, bps: null, floorUsdCents: null, floors: [], feeTokens, observedAt, gas };
  return {
    feesOn: true,
    treasury: readFeeAddress(body.treasury, "fee terms treasury"),
    bps: readFeeWholeNumber(body.bps, "fee terms bps", BPS_IN_WHOLE),
    floorUsdCents: readFeeWholeNumber(body.floorUsdCents, "fee terms floorUsdCents", Number.MAX_SAFE_INTEGER),
    floors: readTokenFeeFloors(body.floors),
    feeTokens,
    observedAt,
    gas,
  };
}

/** Reads a `{ feesOn, sponsored }` answer rather than casting it. */
function readWalletSponsorship(value: unknown): WalletSponsorship {
  const body = responseRecord(value, "wallet sponsorship");
  if (typeof body.feesOn !== "boolean" || typeof body.sponsored !== "boolean")
    throw new Error("wallet sponsorship: expected boolean feesOn and sponsored");
  return { feesOn: body.feesOn, sponsored: body.sponsored };
}

/** `GET /api/wallets/:aa/sponsorship`, read rather than cast. */
export async function fetchWalletSponsorship(
  backendUrl: string,
  aa: Hex,
  fetchImpl: typeof fetch,
): Promise<WalletSponsorship> {
  return readWalletSponsorship(await requestBackendJson(`${backendUrl}/api/wallets/${aa}/sponsorship`, fetchImpl));
}

/**
 * `POST /api/testing/wallets/:aa/sponsorship`: gives `aa` Anafi's own
 * sponsor, or removes its sponsor, on a backend that serves the testing
 * routes, and reads the sponsorship it then answers. A backend without them
 * answers `404`, a {@link BackendRequestError}.
 */
export async function setTestingSponsorship(
  backendUrl: string,
  aa: Hex,
  sponsored: boolean,
  fetchImpl: typeof fetch,
): Promise<WalletSponsorship> {
  return readWalletSponsorship(
    await requestBackendJson(`${backendUrl}/api/testing/wallets/${aa}/sponsorship`, fetchImpl, { sponsored }),
  );
}

/**
 * `GET /api/testing/enabled`: whether the backend serves the testing routes.
 * A backend without them answers `{ enabled: false }`; an older backend
 * answers `404`, which is also `false`. Any other failure, or an answer
 * without a boolean `enabled`, throws.
 */
export async function fetchTestingRoutesEnabled(backendUrl: string, fetchImpl: typeof fetch): Promise<boolean> {
  let answer: unknown;
  try {
    answer = await requestBackendJson(`${backendUrl}/api/testing/enabled`, fetchImpl);
  } catch (error) {
    if (error instanceof BackendRequestError && error.status === 404) return false;
    throw error;
  }
  const { enabled } = responseRecord(answer, "testing routes");
  if (typeof enabled !== "boolean") throw new Error("testing routes: expected a boolean enabled");
  return enabled;
}
