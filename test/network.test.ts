import { describe, expect, it } from "vitest";
import vectors from "./vectors.json";
import { NETWORK_CHAIN_IDS } from "../src/types";

describe("NETWORK_CHAIN_IDS", () => {
  // `networkChainIds` is generated from Rust's `Network::ALL` and
  // `Network::chain_id()`, so a chain id or a network that differs on either
  // side fails here instead of at a wallet's chain switch.
  it("matches the Rust vector exactly", () => {
    const actual = Object.fromEntries(
      Object.entries(NETWORK_CHAIN_IDS).map(([network, chainId]) => [network, String(chainId)]),
    );
    expect(actual).toEqual(vectors.networkChainIds);
  });
});
