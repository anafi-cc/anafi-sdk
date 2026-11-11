import { describe, expect, it, vi } from "vitest";
import { GenerateDslError, generateDsl } from "../src/generateDsl";

const AA = `0x${"aa".repeat(20)}` as `0x${string}`;
const SIG = `0x${"ab".repeat(65)}` as `0x${string}`;

const REQUEST = {
  prompt: "send 1 USDT0 to bob every friday",
  aa: AA,
  now: "2026-09-03T20:15:04+02:00",
  timezone: "Europe/Berlin",
  siweMessage: "anafi wants you to sign in",
  signature: SIG,
};

function makeSpyJsonFetch(status: number, body: unknown): typeof fetch {
  return vi.fn(
    async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
  ) as unknown as typeof fetch;
}

describe("generateDsl", () => {
  // A wrong route and a disabled deployment both produce the same `unavailable`
  // failure, so the test asserts the route.
  it("posts to the route the backend serves", async () => {
    const fetchImpl = makeSpyJsonFetch(200, { yaml: "rules: {}" });
    await generateDsl("https://example.test", REQUEST, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://example.test/api/dsl/generate",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("keeps the relative form a same-origin deployment needs", async () => {
    const fetchImpl = makeSpyJsonFetch(200, { yaml: "rules: {}" });
    await generateDsl("", REQUEST, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledWith("/api/dsl/generate", expect.objectContaining({ method: "POST" }));
  });

  // The clock is what a description like "for a day" resolves against, and it
  // only helps if it survives the trip. It is a required field, so a caller
  // cannot drop it by accident — this pins that it is sent, not just typed.
  it("sends the caller's clock and zone in the body", async () => {
    const fetchImpl = makeSpyJsonFetch(200, { yaml: "rules: {}" });
    await generateDsl("", REQUEST, fetchImpl);
    const body = JSON.parse(
      (fetchImpl as unknown as { mock: { calls: [string, { body: string }][] } }).mock.calls[0][1].body,
    );
    expect(body.now).toBe("2026-09-03T20:15:04+02:00");
    expect(body.timezone).toBe("Europe/Berlin");
  });

  it("returns the generated document", async () => {
    await expect(generateDsl("", REQUEST, makeSpyJsonFetch(200, { yaml: "rules: {}" }))).resolves.toBe("rules: {}");
  });

  // Each failure asks the user for a different action, so each status must map
  // to the correct failure.
  it.each([
    [404, "unavailable"],
    [401, "signIn"],
    [500, "failed"],
  ])("reports %i as %s", async (status, failure) => {
    await expect(generateDsl("", REQUEST, makeSpyJsonFetch(status, { error: "no" }))).rejects.toMatchObject({
      failure,
    });
  });

  it("carries the backend's own wording", async () => {
    await expect(
      generateDsl("", REQUEST, makeSpyJsonFetch(422, { error: "that rule needs a token this chain does not carry" })),
    ).rejects.toMatchObject({
      reason: "that rule needs a token this chain does not carry",
    });
  });

  it("refuses an empty document as a failure rather than returning it", async () => {
    await expect(generateDsl("", REQUEST, makeSpyJsonFetch(200, { yaml: "   " }))).rejects.toBeInstanceOf(
      GenerateDslError,
    );
  });
});
