/**
 * `@anafi/sdk` public surface — the barrel this package's exports field uses.
 *
 * It exposes DSL construction, the normal layout of a DSL document and the
 * document updates made in it, HPKE request/response channels, shared SIWE
 * rendering, notification-email verification, recovery, adapter and account
 * reads, Safe construction, contract fragments, activity reads, generation,
 * and the orchestrating client with the failures its backend requests raise.
 *
 * Human-authenticated requests use EIP-4361 personal-sign messages; Safe
 * transactions keep their EIP-712 typed-data signatures.
 */
export * from "./types";
export * from "./siwe";
export * from "./notificationEmail";
export * from "./dsl";
export * from "./document";
export * from "./exchangeDsl";
export * from "./seal";
export * from "./channel";
export * from "./recover";
export * from "./adapters";
export * from "./accounts";
export * from "./safe";
export * from "./abi";
export * from "./activity";
export * from "./generateDsl";
export * from "./client";
export * from "./backendErrors";
export {
  normalizeDocument,
  printRuleDocument,
  type DocumentNormalization,
  type DslMap,
  type DslValue,
  type PlainScalarKind,
} from "./normalLayout";
