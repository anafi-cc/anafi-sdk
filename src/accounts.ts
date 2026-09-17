import { isAddress } from "viem";
import type { Hex } from "./types";

/**
 * The account surface of the backend's API: which accounts an EOA might use.
 *
 * The wire shapes mirror `core/client/src/api.rs`'s account types. Discovery
 * is **advisory** — a suggestion authorizes nothing, and every action on one
 * of the addresses it names is authorized by that account's own signers — which
 * is the whole reason it can aggregate a vendor index beside its own
 * derivations.
 */

/** Which delegation leg an account serves — `core/common`'s `AccountKind`. */
export type AccountKind = "df" | "safe_module" | "erc7579";

/** Where a discovery suggestion came from. Advisory provenance, not
 * authority: a derived address that may not exist yet reads very differently
 * from one a vendor index named. */
export type AccountSuggestionSource = "predicted_wallet" | "predicted_safe" | "safe_transaction_service";

/** Whether a response lists everything the deployment would have offered, and
 * what stopped it when it does not. Reported rather than inferred from the
 * list's length, which cannot tell "this EOA has three accounts" from "three
 * is as far as one response got".
 *
 * The three values `core/client/src/api.rs` serialises, and only those: what a
 * consumer holds is {@link DiscoveryCompletenessRead}, because the wire can
 * carry things this union cannot. */
export type DiscoveryCompleteness = "every_source_consulted" | "stopped_at_the_candidate_cap" | "stopped_at_the_deadline";

/**
 * The response said nothing about completeness that this build can read: a
 * stop reason added to the backend after it, a field the response omitted, a
 * literal `null`, a value of another type.
 *
 * Its own value rather than one of the three above, and rather than the
 * absence the wire offered. Each of the three states something a surface acts
 * on, and the one thing every consumer must not do with an unreadable answer
 * is read it as "this is all of them" — or as its own "no answer yet", which
 * is what a `null` reaching a reducer that spells that state as `null` became.
 * Both readings render a list that stopped short as an exhaustive one, which
 * tells a user whose account fell past the backend's cap that the account does
 * not exist.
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
  /** The chain it lives on, as its canonical token (`anvil`, `xlayer-mainnet`). */
  network: string;
  address: Hex;
  kind: AccountKind;
  source: AccountSuggestionSource;
  /** Whether code exists at the address today. Reported rather than used to
   * filter: a predicted account that does not exist yet is still where that
   * account would live. */
  deployed: boolean;
}

/** The body of `GET /api/accounts/discover?eoa=`, as a consumer gets it:
 * `completeness` is what {@link discoverAccounts} could read off the field the
 * response carried, never the field itself. */
export interface DiscoverAccountsResponse {
  suggestions: AccountSuggestion[];
  completeness: DiscoveryCompletenessRead;
}

/** How long an account request gets before it is abandoned — these are a
 * handful of chain reads behind one HTTP call, never a receipt wait. */
const ACCOUNTS_REQUEST_TIMEOUT_MS = 15_000;

async function readJson<T>(fetchImpl: typeof fetch, url: string, init?: RequestInit): Promise<T> {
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

/** Which completeness values the backend serialises (`core/client/src/api.rs`),
 * listed once so the read below is a membership test rather than a chain of
 * comparisons that can fall out of step with {@link DiscoveryCompleteness}. */
const SERIALISED_COMPLETENESS_VALUES: readonly DiscoveryCompleteness[] = ["every_source_consulted", "stopped_at_the_candidate_cap", "stopped_at_the_deadline"];

/** Which account kinds the backend serialises, listed once for the same reason
 * the completeness values above are. */
const SERIALISED_ACCOUNT_KINDS: readonly AccountKind[] = ["df", "safe_module", "erc7579"];

/** Which suggestion sources the backend serialises, listed once for the same
 * reason the completeness values above are. */
const SERIALISED_SUGGESTION_SOURCES: readonly AccountSuggestionSource[] = ["predicted_wallet", "predicted_safe", "safe_transaction_service"];

/**
 * The most rows of a discovery body this package will read.
 *
 * The backend resolves at most `MAX_DISCOVERED_ACCOUNTS` candidates — sixteen
 * — and reports one row per candidate
 * (`core/backend/src/routes/accounts.rs`), so this is that bound with room
 * over it: four times it covers a deployment that raises its own cap, or one
 * that reports a row per source rather than per address, without this build
 * having to ship first. What it bounds is the work the answer costs a
 * consumer, which walks and folds every row **in render**: unbounded, a
 * well-formed body of tens of thousands of rows freezes the tab, which denies
 * the same controls a malformed row used to take down by throwing.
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
 * A body carrying no list at all — the field omitted, a literal `null`, a
 * value of another type — reads as the empty list, which is what every
 * consumer already handles: an answer that names no account. It is not read as
 * an *exhaustive* one, because nothing here read a list to say so.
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
 * outside either is a row no consumer can branch on, and the branch a `kind`
 * drives is which door a grant is read through.
 *
 * A dropped row costs the *answer* its exhaustive claim rather than only
 * itself — see {@link AccountSuggestionsRead.everyRowRead}.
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
 * The whole response is returned rather than the list alone, because
 * `completeness` is what separates "this is all of them" from "this is as far
 * as one response got", and a surface that renders the second as the first
 * tells the user an account does not exist.
 *
 * **Every field a consumer acts on is read here rather than taken on trust**,
 * which is the whole body: a suggestion is walked, rendered and branched on by
 * a reducer that runs in render, so a row of the wrong shape is not a bad
 * suggestion but a throw inside somebody's render — see
 * {@link readAccountSuggestions}, which drops the row instead. `completeness`
 * is read for a second reason on top: the two values it must never hand a
 * consumer — `null` and absent — are exactly the ones a reducer reaches for to
 * mean "no answer yet", so either arrives looking like an answer nobody has
 * given yet and suppresses the notice a truncated list earns. Anything outside
 * the serialised set becomes {@link UNRECOGNIZED_COMPLETENESS}, which every
 * consumer can only read as "not exhaustive, reason unknown".
 *
 * **A list this package shortened is reported the same way**, whatever the
 * response claimed: a row dropped as malformed and a list cut at
 * {@link MAX_SUGGESTION_ROWS} both leave a list that is not what the backend
 * answered, and a shortened list read as exhaustive is the very failure
 * `completeness` exists to prevent — a picker that stopped short is proof to
 * its reader that the account they cannot find does not exist. The stop
 * reason the response gave is dropped with it, because it describes the
 * backend's own pass and not this one.
 *
 * Checked by hand rather than by a schema library: this is one enum field plus
 * a row of five, and a schema would be a dependency plus a second description
 * of the types above.
 */
export async function discoverAccounts(backendUrl: string, eoa: Hex, fetchImpl: typeof fetch): Promise<DiscoverAccountsResponse> {
  const body = await readJson<DiscoverAccountsBody>(fetchImpl, `${backendUrl}/api/accounts/discover?eoa=${eoa}`);
  const { suggestions, everyRowRead } = readAccountSuggestions(body.suggestions);
  const reported = SERIALISED_COMPLETENESS_VALUES.find((serialised) => serialised === body.completeness) ?? UNRECOGNIZED_COMPLETENESS;
  return { suggestions, completeness: everyRowRead ? reported : UNRECOGNIZED_COMPLETENESS };
}
