# @anafi-cc/anafi-sdk

[![npm](https://img.shields.io/npm/v/@anafi-cc/anafi-sdk)](https://www.npmjs.com/package/@anafi-cc/anafi-sdk) [![ci](https://github.com/anafi-cc/anafi-sdk/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/anafi-cc/anafi-sdk/actions/workflows/ci.yml)

The TypeScript client for Anafi. It generates rule documents, seals them to the engine, and drives the delegation flows of an Anafi backend.

The documentation is at [docs.ana.fi](https://docs.ana.fi): start with the [quickstart](https://docs.ana.fi/quickstart), or read the [SDK reference](https://docs.ana.fi/sdk/overview).

## Install

```sh
npm install @anafi-cc/anafi-sdk
```

## Example

This example creates a client for one chain and reads the public encryption key of the engine. It uses [viem](https://viem.sh) for the chain clients. Replace each `0x<...>` value with the address of the Anafi deployment on that chain.

```ts
import { createAnafiClient } from "@anafi-cc/anafi-sdk";
import { createPublicClient, createWalletClient, custom, http, type EIP1193Provider } from "viem";
import { polygonAmoy } from "viem/chains";

// The browser wallet's EIP-1193 provider, for example `window.ethereum`.
declare const provider: EIP1193Provider;

const anafi = createAnafiClient({
  chainId: 80002,
  network: "polygon-amoy",
  backendUrl: "https://backend.example.com",
  addresses: {
    anafiRegistry: "0x<AnafiRegistry address>",
    dslRegistry: "0x<AnafiDslRegistry address>",
  },
  delegationAdapters: {
    erc20_allow: "0x<AnafiDelegationAdapterERC20Allow address>",
  },
  native: "POL",
  erc20s: [{ symbol: "USDC", address: "0x<USDC address>" }],
  publicClient: createPublicClient({ chain: polygonAmoy, transport: http() }),
  walletClient: createWalletClient({ chain: polygonAmoy, transport: custom(provider) }),
});

const engineEncKey: Uint8Array = await anafi.readEngineEncKey();
console.log(engineEncKey.length); // 32
```

## Status

The API is `0.x`. A minor release can change it.

## Issues

Report a bug as an issue of this repository. This repository is a mirror, and it takes no pull requests.

## License

MIT, see `LICENSE`.
