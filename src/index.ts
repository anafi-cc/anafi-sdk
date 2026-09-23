/**
 * `@anafi/sdk` public surface — the barrel this package's `exports` field and
 * `tsup.config.ts`'s single entry point (`src/index.ts`) both point at.
 *
 * Re-exports everything a consumer (the webapp; the webapp's live e2e test)
 * needs: DSL generation (`dsl.ts` for Routing, `exchangeDsl.ts` for Swap and
 * DCA), HPKE sealing (`seal.ts`) and the
 * request/response channel (`channel.ts`), the confidential read-back's wire
 * type and signature check (`recover.ts`), delegation-grant construction and
 * hashing (`grant.ts`), the account surface's wire types (`accounts.ts`), the
 * Safe leg's owner-door construction (`safe.ts`), contract fragments
 * (`abi.ts`), UserOp building and EIP-712 typed data (`userop.ts`), the
 * activity feed (`activity.ts`), and the orchestrating client (`client.ts`).
 *
 * There is no request-authentication module any more: the redesign made the
 * DSL push unauthenticated, so every signature this package asks for is
 * EIP-712 over something the user can read.
 */
export * from "./types";
export * from "./dsl";
export * from "./document";
export * from "./exchangeDsl";
export * from "./seal";
export * from "./channel";
export * from "./recover";
export * from "./grant";
export * from "./adapters";
export * from "./accounts";
export * from "./safe";
export * from "./abi";
export * from "./userop";
export * from "./activity";
export * from "./generateDsl";
export * from "./client";
