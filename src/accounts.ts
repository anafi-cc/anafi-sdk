/**
 * The account surface of the backend's API: which accounts an EOA might use.
 *
 * The wire shapes mirror the backend's Rust account types. Discovery
 * is **advisory** — a suggestion authorizes nothing, and every action on one
 * of the addresses it names is authorized by that account's own signers — which
 * is the whole reason it can aggregate a vendor index beside its own
 * derivations.
 *
 * Every field of a discovery body that a consumer acts on is read here rather
 * than taken on trust. A reducer that runs in render walks, renders and
 * branches on each suggestion, so a row of the wrong shape is not a bad
 * suggestion but a throw inside somebody's render; the reader drops the row
 * instead.
 *
 * Completeness separates "this is all of them" from "this is as far as one
 * response got", and a surface that renders the second as the first tells the
 * user an account does not exist. A consumer therefore never gets `null` or an
 * absent completeness: a reducer reads either as "no answer yet", which
 * suppresses the notice a truncated list earns. A list this package shortened,
 * by a row dropped as malformed or by the cut at {@link MAX_SUGGESTION_ROWS},
 * is reported as {@link UNRECOGNIZED_COMPLETENESS} whatever the response
 * claimed, because a picker that stopped short is proof to its reader that the
 * account they cannot find does not exist. The stop reason of the response is
 * dropped with it: it describes the backend's own pass, not this one.
 */

import { isAddress } from "viem";
import type { Hex } from "./types";

/** Which delegation leg an account serves — the Rust type of the same name. */
export type AccountKind = "safe_module" | "erc20_allow";

/** Where a discovery suggestion came from. Advisory provenance, not
 * authority: a derived address that may not exist yet reads very differently
 * from one a vendor index named. */
export type AccountSuggestionSource = "predicted_safe" | "safe_transaction_service" | "connected_address";

/** Whether a response lists everything the deployment would have offered, and
 * what stopped it when it does not.
 *
 * The values the backend serialises, and only those. A consumer
 * holds {@link DiscoveryCompletenessRead}, which also covers anything else the
 * wire carried. */
export type DiscoveryCompleteness =
  | "every_source_consulted"
  | "stopped_at_the_candidate_cap"
  | "stopped_at_the_deadline";

/**
 * The response cannot establish completeness for the returned list. This
 * applies to an unknown completeness value, an omitted field, `null`, another
 * value type, a malformed list, dropped rows, or truncation.
 *
 * It means "not exhaustive, reason unknown".
 */
export const UNRECOGNIZED_COMPLETENESS = "unrecognized_completeness";

/** The completeness a discovery answer can be read as reporting: one of the
 * three values the backend serialises, or {@link UNRECOGNIZED_COMPLETENESS}
 * for anything else the wire carried. What every consumer of
 * {@link DiscoverAccountsResponse} holds, since this is the only shape the
 * response is trusted to have. */
export type DiscoveryCompletenessRead = DiscoveryCompleteness | typeof UNRECOGNIZED_COMPLETENESS;

/** One account the discovery surface offers for an EOA. */
export interface AccountSuggestion {
  /** The chain it lives on, as its canonical token (`anvil`, `xlayer`). */
  network: string;
  address: Hex;
  kind: AccountKind;
  source: AccountSuggestionSource;
  /** Whether code exists at the address today. Reported rather than used to
   * filter: a predicted account that does not exist yet is still where that
   * account would live. */
  deployed: boolean;
}

/** The discovery response after row validation and truncation. Completeness
 * reflects the response field and any loss from its suggestion list. */
export interface DiscoverAccountsResponse {
  suggestions: AccountSuggestion[];
  completeness: DiscoveryCompletenessRead;
}

/** How long an account request gets before it is abandoned — these are a
 * handful of chain reads behind one HTTP call, never a receipt wait. */
const ACCOUNTS_REQUEST_TIMEOUT_MS = 15_000;

async function fetchAccountsJson<T>(fetchImpl: typeof fetch, url: string, init?: RequestInit): Promise<T> {
  const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(ACCOUNTS_REQUEST_TIMEOUT_MS) });
  if (!res.ok) {
    throw new Error(`${init?.method ?? "GET"} ${url} failed: ${res.status} ${await res.text()}`);
  }
  return res.json() as Promise<T>;
}

/** The body as the wire actually carries it: JSON this package parsed, not a
 * structure anything validated. Both fields are `unknown` because both are
 * fields a surface acts on, and {@link discoverAccounts} is where each stops
 * being a claim about a remote server. */
interface DiscoverAccountsBody {
  suggestions: unknown;
  completeness: unknown;
}

/** The completeness values that the backend serialises. */
const SERIALISED_COMPLETENESS_VALUES: readonly DiscoveryCompleteness[] = [
  "every_source_consulted",
  "stopped_at_the_candidate_cap",
  "stopped_at_the_deadline",
];

/** The account kinds that the backend serialises. */
const SERIALISED_ACCOUNT_KINDS: readonly AccountKind[] = ["safe_module", "erc20_allow"];

/** The suggestion sources that the backend serialises. */
const SERIALISED_SUGGESTION_SOURCES: readonly AccountSuggestionSource[] = [
  "predicted_safe",
  "safe_transaction_service",
  "connected_address",
];

/**
 * The most rows of a discovery body this package reads.
 *
 * The bound is above the candidate cap of the backend's discovery route,
 * and limits the work a consumer does to
 * render the rows. {@link readAccountSuggestions} cuts a longer list to this
 * length, and {@link discoverAccounts} then reports
 * {@link UNRECOGNIZED_COMPLETENESS}.
 */
const MAX_SUGGESTION_ROWS = 64;

/** What a discovery body's list was read as: the rows a consumer gets, and
 * whether they are all of what the body carried. */
interface AccountSuggestionsRead {
  suggestions: AccountSuggestion[];
  /** Whether every row the body carried is in the list beside it — `false`
   * where a row was dropped as malformed, where the list ran past
   * {@link MAX_SUGGESTION_ROWS}, and where the body carried no list at all.
   * What keeps a list this package shortened from being reported as the whole
   * answer: see {@link discoverAccounts}. */
  everyRowRead: boolean;
}

/**
 * The rows of a discovery body this package will hand a consumer: every row
 * carrying the fields {@link AccountSuggestion} declares and no others, up to
 * {@link MAX_SUGGESTION_ROWS} of them.
 *
 * A non-array value, which includes an omitted field or `null`, returns an
 * empty list with `everyRowRead` set to `false`.
 */
function readAccountSuggestions(suggestions: unknown): AccountSuggestionsRead {
  if (!Array.isArray(suggestions)) return { suggestions: [], everyRowRead: false };
  const rows = suggestions
    .slice(0, MAX_SUGGESTION_ROWS)
    .map(readAccountSuggestion)
    .filter((row): row is AccountSuggestion => row !== null);
  return { suggestions: rows, everyRowRead: rows.length === suggestions.length };
}

/**
 * One row of a discovery body, or `null` where the wire's row is not one.
 *
 * The address is checked for the 0x-and-40-hex shape rather than taken as a
 * `Hex`, because a consumer's first act on a row is to render its address, and
 * viem's `getAddress` throws on anything else — checksum casing is *not*
 * required, since plain lowercase hex is what the backend writes. The kind and
 * the source are membership tests against the serialised sets above: a value
 * outside either is a row no consumer can act on, since a `kind` decides which
 * door a grant is read through.
 *
 */
function readAccountSuggestion(row: unknown): AccountSuggestion | null {
  if (typeof row !== "object" || row === null) return null;
  const wire = row as Partial<Record<keyof AccountSuggestion, unknown>>;
  const kind = SERIALISED_ACCOUNT_KINDS.find((serialised) => serialised === wire.kind);
  const source = SERIALISED_SUGGESTION_SOURCES.find((serialised) => serialised === wire.source);
  if (!kind || !source) return null;
  if (typeof wire.network !== "string" || typeof wire.deployed !== "boolean") return null;
  if (typeof wire.address !== "string" || !isAddress(wire.address, { strict: false })) return null;
  return { network: wire.network, address: wire.address, kind, source, deployed: wire.deployed };
}

/**
 * `GET /api/accounts/discover?eoa=` — the accounts this EOA might want to use,
 * from every source the deployment has.
 *
 * Returns the whole response, not the list alone, because `completeness` is
 * part of the answer (see the module doc). {@link readAccountSuggestions}
 * drops each row of the wrong shape. A completeness outside the serialised
 * set, and the completeness of a list this package shortened, become
 * {@link UNRECOGNIZED_COMPLETENESS}, which every consumer can only read as
 * "not exhaustive, reason unknown".
 */
export async function discoverAccounts(
  backendUrl: string,
  eoa: Hex,
  fetchImpl: typeof fetch,
): Promise<DiscoverAccountsResponse> {
  const body = await fetchAccountsJson<DiscoverAccountsBody>(
    fetchImpl,
    `${backendUrl}/api/accounts/discover?eoa=${eoa}`,
  );
  const { suggestions, everyRowRead } = readAccountSuggestions(body.suggestions);
  const reported =
    SERIALISED_COMPLETENESS_VALUES.find((serialised) => serialised === body.completeness) ?? UNRECOGNIZED_COMPLETENESS;
  return { suggestions, completeness: everyRowRead ? reported : UNRECOGNIZED_COMPLETENESS };
}
