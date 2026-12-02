import { expect, it, vi } from "vitest";
import { buildClaimGasCreditCalldata, readGasCredit } from "../src/gasCredit";
import type { Hex } from "../src/types";

const ADAPTER: Hex = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PAYEE: Hex = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const TOKEN: Hex = "0x1111111111111111111111111111111111111111";
const TO: Hex = "0x2222222222222222222222222222222222222222";

it("reads gasCredit(payee, token) from the selected adapter", async () => {
  const readContract = vi.fn().mockResolvedValue(123n);
  await expect(
    readGasCredit({ publicClient: { readContract } as never, adapter: ADAPTER, payee: PAYEE, token: TOKEN }),
  ).resolves.toBe(123n);
  expect(readContract).toHaveBeenCalledWith({
    address: ADAPTER,
    abi: expect.any(Array),
    functionName: "gasCredit",
    args: [PAYEE, TOKEN],
  });
});

it("encodes claimGasCredit(token, to) to fixed ABI bytes", () => {
  expect(buildClaimGasCreditCalldata(TOKEN, TO)).toBe(
    "0xc66c4bca00000000000000000000000011111111111111111111111111111111111111110000000000000000000000002222222222222222222222222222222222222222",
  );
});
