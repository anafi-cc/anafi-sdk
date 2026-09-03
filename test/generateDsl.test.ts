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

function respond(status: number, body: unknown): typeof fetch {
  return vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
}

describe("generateDsl", () => {
  // The path is the one thing about this call no test could reach through its
  // return value, and the one thing a running backend disagrees with silently:
  // a route that is spelled wrong answers 404, which this module reports as
  // `unavailable` — the same word it uses for a deployment that switched the
  // feature off. Both webapp buttons then look deliberate while being broken,
  // which is exactly what shipped. So the URL is asserted, not just the shape.
  it("posts to the route the backend serves", async () => {
    const fetchImpl = respond(200, { yaml: "rules: {}" });
    await generateDsl("https://example.test", REQUEST, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledWith("https://example.test/api/dsl/generate", expect.objectContaining({ method: "POST" }));
  });

  it("keeps the relative form a same-origin deployment needs", async () => {
    const fetchImpl = respond(200, { yaml: "rules: {}" });
    await generateDsl("", REQUEST, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledWith("/api/dsl/generate", expect.objectContaining({ method: "POST" }));
  });

  // The clock is what a description like "for a day" resolves against, and it
  // only helps if it survives the trip. It is a required field, so a caller
  // cannot drop it by accident — this pins that it is sent, not just typed.
  it("sends the caller's clock and zone in the body", async () => {
    const fetchImpl = respond(200, { yaml: "rules: {}" });
    await generateDsl("", REQUEST, fetchImpl);
    const body = JSON.parse((fetchImpl as unknown as { mock: { calls: [string, { body: string }][] } }).mock.calls[0][1].body);
    expect(body.now).toBe("2026-09-03T20:15:04+02:00");
    expect(body.timezone).toBe("Europe/Berlin");
  });

  it("returns the generated document", async () => {
    await expect(generateDsl("", REQUEST, respond(200, { yaml: "rules: {}" }))).resolves.toBe("rules: {}");
  });

  // The three failures ask the user for three different things, so each one has
  // to survive the trip from a status code to a `failure`.
  it.each([
    [404, "unavailable"],
    [401, "signIn"],
    [500, "failed"],
  ])("reports %i as %s", async (status, failure) => {
    await expect(generateDsl("", REQUEST, respond(status, { error: "no" }))).rejects.toMatchObject({ failure });
  });

  it("carries the backend's own wording", async () => {
    await expect(generateDsl("", REQUEST, respond(422, { error: "that rule needs a token this chain does not carry" }))).rejects.toMatchObject({
      reason: "that rule needs a token this chain does not carry",
    });
  });

  it("refuses an empty document as a failure rather than returning it", async () => {
    await expect(generateDsl("", REQUEST, respond(200, { yaml: "   " }))).rejects.toBeInstanceOf(GenerateDslError);
  });
});
