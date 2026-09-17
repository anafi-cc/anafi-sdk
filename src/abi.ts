import { parseAbi } from "viem";

/**
 * Every contract fragment this SDK encodes or reads, in viem's human-readable
 * form.
 *
 * They live in one module because the client now *builds* the operations it
 * signs rather than receiving them from the backend
 * (`design/2026-07-29_flow-signature-redesign.md` §9.1): the calldata a wallet
 * commits to is derived here, so a fragment that drifts from the deployed
 * contract produces a signature over the wrong call rather than a decode error.
 * Each one is transcribed from `core/contracts/src/` (or the vendored
 * Delegation Framework) and mirrors the `sol!` block in
 * `core/client/src/contracts.rs` that the Rust reference client encodes
 * against.
 */

/** `Delegation`/`Caveat` exactly as `lib/delegation-framework/src/utils/Types.sol`
 * declares them — field order is the ABI encoding, so it must not be reordered. */
const DELEGATION_STRUCTS = [
  "struct Caveat { address enforcer; bytes terms; bytes args; }",
  "struct Delegation { address delegate; address delegator; bytes32 authority; Caveat[] caveats; uint256 salt; bytes signature; }",
] as const;

/**
 * `AnafiRegistry` — the grant surface plus the two engine keys it publishes.
 *
 * `activateGrant` is the **only** activation call, and it takes no engine
 * signature: a grant is public chain state that needs no attestation, so the
 * attested variant that once sat beside it was deleted rather than left as a
 * second way in (`core/contracts/src/AnafiRegistry.sol`).
 */
export const ANAFI_REGISTRY_ABI = parseAbi([
  ...DELEGATION_STRUCTS,
  "function activateGrant(Delegation delegation)",
  // The grant's only readable trace: `activateGrant` writes no storage, so
  // the event is the record. It carries the whole struct precisely so a caller
  // holding nothing but its EOA can reconstruct a grant it needs to revoke or
  // rotate (both take the struct, not the hash) — see the NatSpec on the event.
  "event GrantActivated(address indexed delegator, bytes32 indexed delegationGrantHash, Delegation delegation)",
  "function engineEncKey() view returns (bytes32)",
  "function engineSigKey() view returns (address)",
  "function delegationManager() view returns (address)",
]);

/** `AnafiDslRegistry` — the attested commit plus the per-wallet version counter
 * a client reads to detect that another commit raced ahead of the one it staged. */
export const ANAFI_DSL_REGISTRY_ABI = parseAbi([
  "function commitDsl(bytes32 hash, uint256 validUntil, bytes engineSig)",
  "function commitments(address aa) view returns (bytes32 hash, uint64 version)",
]);

/** `AnafiWalletFactory` — `getAddress` predicts the CREATE2 image before the
 * wallet exists, which is what lets the onboard op name a `sender` that is only
 * deployed by that same op's `initCode`. */
export const ANAFI_WALLET_FACTORY_ABI = parseAbi([
  "function deploy(address userEoa) returns (address wallet)",
  "function getAddress(address userEoa) view returns (address)",
]);

/**
 * The AA wallet's own surface: ERC-7579 `execute` (the dispatch every op's
 * `callData` is), `disableDelegation` (revocation, an `onlyEntryPointOrSelf`
 * entry point that is *not* `execute`-wrapped), and the ERC-5267 domain reader.
 *
 * The two-argument `execute(bytes32,bytes)` overload is the mode-dispatched one;
 * `DeleGatorCore` also declares `execute(Execution)`, which this SDK never
 * calls. Naming only the overload used keeps `encodeFunctionData` unambiguous.
 */
export const MULTISIG_DELEGATOR_ABI = parseAbi([
  ...DELEGATION_STRUCTS,
  "function execute(bytes32 mode, bytes executionCalldata) payable",
  "function disableDelegation(Delegation delegation)",
  "function eip712Domain() view returns (bytes1 fields, string name, string version, uint256 chainId, address verifyingContract, bytes32 salt, uint256[] extensions)",
]);

/** ERC-5267, implemented by both the wallet and the `DelegationManager` (via
 * OpenZeppelin's `EIP712` base) — one fragment serves both domain reads. */
export const EIP712_DOMAIN_ABI = parseAbi([
  "function eip712Domain() view returns (bytes1 fields, string name, string version, uint256 chainId, address verifyingContract, bytes32 salt, uint256[] extensions)",
]);

/** `DelegationManager.ROOT_AUTHORITY()` — the sentinel a parentless grant's
 * `authority` must equal (32 bytes of `0xff`, **not** zero). */
export const DELEGATION_MANAGER_ABI = parseAbi([
  "function ROOT_AUTHORITY() view returns (bytes32)",
  // Whether a *known* grant hash has been disabled. There is no way to
  // enumerate a wallet's grants from here, which is why finding the live one
  // means scanning `GrantActivated` and asking this about each candidate.
  "function disabledDelegations(bytes32 delegationHash) view returns (bool)",
]);

/** `EntryPoint.getNonce` — the account's next nonce under 192-bit key `0`, the
 * one input an op builder cannot derive locally. */
export const ENTRY_POINT_ABI = parseAbi(["function getNonce(address sender, uint192 key) view returns (uint256)"]);

/** The one ERC-20 call the send flow wraps. */
export const ERC20_ABI = parseAbi(["function transfer(address to, uint256 amount) returns (bool)"]);

/**
 * A Safe account, in the entry points the Safe leg reaches for — every one of
 * them shared by v1.3.0 and later.
 *
 * `execTransaction` is the whole of the owner door: it carries the owners'
 * signatures and the Safe checks them itself, so this SDK builds its arguments
 * and never holds authority over the account. The module calls travel *inside*
 * it, as records of a batch, which is why they are declared here rather than
 * called directly.
 */
export const SAFE_ABI = parseAbi([
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool success)",
  "function enableModule(address module)",
  "function disableModule(address prevModule, address module)",
  "function isModuleEnabled(address module) view returns (bool)",
  // Newest-first from `start`, plus the cursor to continue from. Read to find
  // the predecessor `disableModule` takes, which is a position in this list
  // rather than a property of the module.
  "function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)",
  "function isOwner(address owner) view returns (bool)",
  "function nonce() view returns (uint256)",
]);

/** `AnafiSafeModule` — the grant an account records at the module, and the
 * grant record itself, which is the whole of the Safe leg's delegation state. */
export const ANAFI_SAFE_MODULE_ABI = parseAbi([
  "function enable(address avatar)",
  "function disable()",
  "function grants(address account) view returns (bool enabled, address avatar)",
]);

/** Safe's `MultiSend` batcher: the one call that carries several owner-door
 * records under a single owner signature. */
export const SAFE_MULTI_SEND_ABI = parseAbi(["function multiSend(bytes transactions) payable"]);
