import { describe, expect, it } from "vitest";
import vectors from "./vectors.json";
import { buildErc20TransferCalldata } from "../src/erc20Payment";
import type { Hex } from "../src/types";

describe("ERC-20 payment calldata", () => {
  /** The transfer calldata equals the bytes that `core/client` builds. */
  it("buildErc20TransferCalldata reproduces erc20TransferCall", () => {
    const vector = vectors.erc20TransferCall;
    expect(buildErc20TransferCalldata(vector.to as Hex, BigInt(vector.amount))).toBe(vector.expected);
  });
});
