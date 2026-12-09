import { describe, expect, it } from "vitest";
import { CONFIDENTIAL_CALL_REQUEST_INFO, openResponse, sealRequest } from "../src/channel";
import { dslSealInfo, seal, suite } from "../src/seal";
import { openRequestAndSealReply } from "./channelHarness";

const AA = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as const;
const NETWORK = "anvil";

describe("sealRequest", () => {
  it("carries the payload and yields a key that opens the reply, under a DSL push's account-bound tag", async () => {
    const keyPair = await suite.kem.generateKeyPair();
    const enginePubkey = new Uint8Array(await suite.kem.serializePublicKey(keyPair.publicKey));
    const info = dslSealInfo(NETWORK, AA);
    const body = new TextEncoder().encode("salt‖yaml");
    const findings = JSON.stringify({
      warnings: [{ check: "self_send", rule: "x", message: "rule 'x': pays this wallet itself" }],
    });

    const { sealed, secret } = await sealRequest(enginePubkey, info, body);
    const exchange = await openRequestAndSealReply(
      keyPair.privateKey,
      sealed,
      info,
      new TextEncoder().encode(findings),
    );
    expect(new TextDecoder().decode(exchange.request)).toBe("salt‖yaml");
    expect(new TextDecoder().decode(await openResponse(secret, exchange.response))).toBe(findings);
  });

  it("produces an envelope the one-way `seal` could have produced — the export costs nothing on the wire", async () => {
    const keyPair = await suite.kem.generateKeyPair();
    const enginePubkey = new Uint8Array(await suite.kem.serializePublicKey(keyPair.publicKey));
    const info = dslSealInfo(NETWORK, AA);
    const body = new TextEncoder().encode("same payload");

    const oneWay = await seal(enginePubkey, info, body);
    const { sealed } = await sealRequest(enginePubkey, info, body);
    expect(sealed.kem_pk).toHaveLength(oneWay.kem_pk.length);
    expect(sealed.ct).toHaveLength(oneWay.ct.length);
    const exchange = await openRequestAndSealReply(keyPair.privateKey, oneWay, info, new Uint8Array());
    expect(new TextDecoder().decode(exchange.request)).toBe("same payload");
  });

  it("binds the reply to one request — another push's secret opens nothing", async () => {
    const keyPair = await suite.kem.generateKeyPair();
    const enginePubkey = new Uint8Array(await suite.kem.serializePublicKey(keyPair.publicKey));
    const info = dslSealInfo(NETWORK, AA);
    const first = await sealRequest(enginePubkey, info, new TextEncoder().encode("push A"));
    const second = await sealRequest(enginePubkey, info, new TextEncoder().encode("push B"));
    const exchange = await openRequestAndSealReply(
      keyPair.privateKey,
      first.sealed,
      info,
      new TextEncoder().encode("for A only"),
    );

    expect(new TextDecoder().decode(await openResponse(first.secret, exchange.response))).toBe("for A only");
    await expect(openResponse(second.secret, exchange.response)).rejects.toThrow();
  });

  it("separates the two request tags — a recover context does not open a DSL push", async () => {
    const keyPair = await suite.kem.generateKeyPair();
    const enginePubkey = new Uint8Array(await suite.kem.serializePublicKey(keyPair.publicKey));
    const { sealed } = await sealRequest(
      enginePubkey,
      dslSealInfo(NETWORK, AA),
      new TextEncoder().encode("a document"),
    );
    await expect(
      openRequestAndSealReply(keyPair.privateKey, sealed, CONFIDENTIAL_CALL_REQUEST_INFO, new Uint8Array()),
    ).rejects.toThrow();
  });

  it("binds the account — a push sealed for one account does not open as another's", async () => {
    const keyPair = await suite.kem.generateKeyPair();
    const enginePubkey = new Uint8Array(await suite.kem.serializePublicKey(keyPair.publicKey));
    const { sealed } = await sealRequest(
      enginePubkey,
      dslSealInfo(NETWORK, AA),
      new TextEncoder().encode("a document"),
    );
    const other = dslSealInfo(NETWORK, "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    await expect(openRequestAndSealReply(keyPair.privateKey, sealed, other, new Uint8Array())).rejects.toThrow();
  });

  it("binds the chain — a push sealed for one network does not open at another's engine", async () => {
    const keyPair = await suite.kem.generateKeyPair();
    const enginePubkey = new Uint8Array(await suite.kem.serializePublicKey(keyPair.publicKey));
    const { sealed } = await sealRequest(
      enginePubkey,
      dslSealInfo(NETWORK, AA),
      new TextEncoder().encode("a document"),
    );
    const elsewhere = dslSealInfo("xlayer", AA);
    await expect(openRequestAndSealReply(keyPair.privateKey, sealed, elsewhere, new Uint8Array())).rejects.toThrow();
  });
});
