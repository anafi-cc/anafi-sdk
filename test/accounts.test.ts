import { getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { discoverAccounts, UNRECOGNIZED_COMPLETENESS, type AccountSuggestion, type DiscoverAccountsResponse, type DiscoveryCompleteness } from "../src/accounts";
import type { Hex } from "../src/types";

const EOA: Hex = `0x${"ee".repeat(20)}`;

const SUGGESTION: AccountSuggestion = {
  network: "anvil",
  address: `0x${"11".repeat(20)}`,
  kind: "safe_module",
  source: "predicted_safe",
  deployed: true,
};

/** A `fetch` stub answering one JSON body, whatever is asked of it — the
 * discovery route is the only call behind `discoverAccounts`. The body is
 * `unknown` on purpose: every test here is about a response this build's own
 * types would not admit. */
function fetchAnswering(body: unknown): typeof fetch {
  return (async () => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
}

describe("discoverAccounts", () => {
  // The bug this closes. `completeness` is what separates "this is all of
  // them" from "this is as far as one response got", and the response was cast
  // rather than read — so a literal `null` on the wire arrived at the consumer
  // as the very value its own state used for "no answer yet", which is the one
  // value that renders a truncated list as exhaustive. A missing field and a
  // stop reason added to the backend after this build are the same defect.
  it.each<[string, unknown]>([
    ["a literal null", null],
    ["a missing field", undefined],
    ["a stop reason this build does not know", "stopped_at_some_reason_added_later"],
    ["a value of another type entirely", 7],
  ])("reports %s as unrecognized rather than as an answer", async (_case, completeness) => {
    const body: Record<string, unknown> = { suggestions: [SUGGESTION] };
    if (completeness !== undefined) body.completeness = completeness;
    const answer = await discoverAccounts("http://backend", EOA, fetchAnswering(body));
    expect(answer.completeness).toBe(UNRECOGNIZED_COMPLETENESS);
    // Nothing a consumer can mistake for "no answer yet", which is what a
    // reducer holding one of those spells out as a value of its own.
    expect(answer.completeness).not.toBeNull();
    expect(answer.completeness).not.toBeUndefined();
    // And the list itself is still returned: an unreadable completeness says
    // nothing about the suggestions beside it.
    expect(answer.suggestions).toEqual([SUGGESTION]);
  });

  it("passes every completeness the backend actually serialises through untouched", async () => {
    const serialised: DiscoveryCompleteness[] = ["every_source_consulted", "stopped_at_the_candidate_cap", "stopped_at_the_deadline"];
    for (const completeness of serialised) {
      const answer = await discoverAccounts("http://backend", EOA, fetchAnswering({ suggestions: [], completeness }));
      expect(answer.completeness).toBe(completeness);
    }
  });
});

/**
 * What a consumer does with the rows, as `frontend/webapp`'s own reducer does
 * it: walk the list, keep the rows for the chain this build talks to, and take
 * each address as viem does.
 *
 * Every step of that throws over a row the wire can carry and this package's
 * types cannot — `filter` over a `suggestions` that is not an array, `.network`
 * on a row that is not an object, `getAddress` on a string that is not an
 * address — and the consumer runs inside a React reducer, where a throw takes
 * the whole page down rather than the list.
 */
function readAsConsumer(answer: DiscoverAccountsResponse): AccountSuggestion[] {
  return answer.suggestions.filter((row) => row.network === "anvil").map((row) => ({ ...row, address: getAddress(row.address) }));
}

describe("discoverAccounts — the rows are read, not cast", () => {
  // The bug this closes, and it is the whole body rather than one field: the
  // list was cast and handed on, so a malformed row reached a reducer that
  // walks it in render and threw there — taking the page's dead banner and its
  // Revoke control down with the React root.
  it.each<[string, unknown]>([
    ["a missing list", undefined],
    ["a literal null", null],
    ["a string where the list should be", "hello"],
    ["a list of one null row", [null]],
    ["a row whose address is not hex at all", [{ network: "anvil", address: "hello", kind: "safe_module", source: "predicted_safe", deployed: false }]],
    ["a row whose address is too short", [{ network: "anvil", address: "0x12", kind: "safe_module", source: "predicted_safe", deployed: false }]],
  ])("drops %s rather than handing it to a consumer", async (_case, suggestions) => {
    const body: Record<string, unknown> = { completeness: "every_source_consulted" };
    if (suggestions !== undefined) body.suggestions = suggestions;
    const answer = await discoverAccounts("http://backend", EOA, fetchAnswering(body));
    expect(answer.suggestions).toEqual([]);
    expect(() => readAsConsumer(answer)).not.toThrow();
    // And the answer stops calling itself exhaustive: a list this package
    // shortened is not what the backend sent, and read as complete it is
    // proof to its reader that the account they cannot find does not exist.
    expect(answer.completeness).toBe(UNRECOGNIZED_COMPLETENESS);
  });

  // A malformed row costs itself and nothing else: every other row is an
  // account the user may own, and a list dropped over one bad row is the same
  // silence the completeness notice exists to break.
  it("keeps the rows beside a malformed one, and stops reporting the answer as exhaustive", async () => {
    const body = { suggestions: [{ ...SUGGESTION, kind: "not_a_kind" }, SUGGESTION], completeness: "every_source_consulted" };
    const answer = await discoverAccounts("http://backend", EOA, fetchAnswering(body));
    expect(answer.suggestions).toEqual([SUGGESTION]);
    expect(answer.completeness).toBe(UNRECOGNIZED_COMPLETENESS);
  });

  it("passes a well-formed answer through untouched", async () => {
    const safe: AccountSuggestion = { network: "anvil", address: `0x${"22".repeat(20)}`, kind: "safe_module", source: "safe_transaction_service", deployed: false };
    const answer = await discoverAccounts("http://backend", EOA, fetchAnswering({ suggestions: [SUGGESTION, safe], completeness: "every_source_consulted" }));
    expect(answer.suggestions).toEqual([SUGGESTION, safe]);
    expect(readAsConsumer(answer)).toHaveLength(2);
    // Nothing was dropped, so the answer's own claim stands.
    expect(answer.completeness).toBe("every_source_consulted");
  });

  // Plain lowercase hex is what the backend writes, and the row is what a
  // consumer renders as an address — so the shape check may not demand the
  // checksum casing viem's own address guard asks for by default.
  it("admits the lowercase address the backend actually writes", async () => {
    const lowercased: Hex = "0xabcdef0123456789abcdef0123456789abcdef01";
    const body = { suggestions: [{ ...SUGGESTION, address: lowercased }], completeness: "every_source_consulted" };
    const answer = await discoverAccounts("http://backend", EOA, fetchAnswering(body));
    expect(answer.suggestions.map((row) => row.address)).toEqual([lowercased]);
  });
});

/** `count` well-formed rows at distinct addresses — a body that is valid in
 * every way except its length. */
function distinctRows(count: number): AccountSuggestion[] {
  return Array.from({ length: count }, (_, n) => ({ ...SUGGESTION, address: `0x${n.toString(16).padStart(40, "0")}` as Hex }));
}

describe("discoverAccounts — the list is bounded", () => {
  // The denial this closes is by volume rather than by shape: every row is
  // walked and folded by a reducer `useReducer` runs **during render** on the
  // main thread, so a well-formed body of tens of thousands of rows freezes
  // the tab — taking down the same dead banner and Revoke control a
  // malformed row used to take down by throwing.
  it("stops at its row cap rather than reading every row a body carries", async () => {
    const body = { suggestions: distinctRows(20_000), completeness: "every_source_consulted" };
    const answer = await discoverAccounts("http://backend", EOA, fetchAnswering(body));
    expect(answer.suggestions).toHaveLength(64);
    // The cut is reported for the reason a dropped row is: what is on screen
    // is not the answer, and only the notice says so.
    expect(answer.completeness).toBe(UNRECOGNIZED_COMPLETENESS);
  });

  // The cap is the backend's own bound with room over it, so the largest
  // answer that backend can give arrives whole and still calls itself
  // exhaustive — a cap that truncated a real answer would fire the notice on
  // every full list.
  it("carries a whole answer of the backend's own maximum length", async () => {
    const body = { suggestions: distinctRows(16), completeness: "every_source_consulted" };
    const answer = await discoverAccounts("http://backend", EOA, fetchAnswering(body));
    expect(answer.suggestions).toHaveLength(16);
    expect(answer.completeness).toBe("every_source_consulted");
  });
});
