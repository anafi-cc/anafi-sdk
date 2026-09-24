import { parseAbi } from "viem";

/** Delegation Framework structs in their Solidity ABI field order. */
export const DELEGATION_STRUCTS = [
  "struct Caveat { address enforcer; bytes terms; bytes args; }",
  "struct Delegation { address delegate; address delegator; bytes32 authority; Caveat[] caveats; uint256 salt; bytes signature; }",
] as const;

/** Framework-free Anafi registry reads used by every account leg. */
export const ANAFI_REGISTRY_ABI = parseAbi([
  "function engineEncKey() view returns (bytes32)",
  "function engineSigKey() view returns (address)",
  "function delegationAdapters() view returns (address[])",
]);
/** Adapter-bound DSL commitment storage. */
export const ANAFI_DSL_REGISTRY_ABI = parseAbi([
  "function commitDsl(bytes32 hash, uint256 validUntil, bytes engineSig, address adapter)",
  "function commitments(address aa) view returns (bytes32 hash, uint64 version)",
]);

/** The stock Delegation Framework account execution surface. */
export const MULTISIG_DELEGATOR_ABI = parseAbi([
  ...DELEGATION_STRUCTS,
  "function execute(bytes32 mode, bytes executionCalldata) payable",
  "function disableDelegation(Delegation delegation)",
  "function eip712Domain() view returns (bytes1 fields, string name, string version, uint256 chainId, address verifyingContract, bytes32 salt, uint256[] extensions)",
]);

/** ERC-5267 domain reader shared by DeleGators and DelegationManager. */
export const EIP712_DOMAIN_ABI = parseAbi([
  "function eip712Domain() view returns (bytes1 fields, string name, string version, uint256 chainId, address verifyingContract, bytes32 salt, uint256[] extensions)",
]);

/** Canonical manager calls required to sign and revoke DF grants. */
export const DELEGATION_MANAGER_ABI = parseAbi([
  ...DELEGATION_STRUCTS,
  "function ROOT_AUTHORITY() view returns (bytes32)",
  "function disabledDelegations(bytes32 delegationHash) view returns (bool)",
  "function disableDelegation(Delegation delegation)",
]);

/** The DF adapter's classification, activation and read-back surface. */
export const ANAFI_DF_ADAPTER_ABI = parseAbi([
  ...DELEGATION_STRUCTS,
  "function activateGrant(Delegation delegation)",
  "event GrantActivated(address indexed delegator, bytes32 indexed delegationGrantHash, Delegation delegation)",
  "function delegationManager() view returns (address)",
  "function admittedDeleGatorCodehashes(bytes32 codehash) view returns (bool)",
  "function admittedDeleGatorProxyCodehashes(bytes32 codehash) view returns (bool)",
  "function latestActivatedGrantHash(address delegator) view returns (bytes32)",
  "function latestActivatedGrantBlock(address delegator) view returns (uint64)",
]);

/** ERC-4337 EntryPoint nonce reader for backend-supported DF UserOp routes. */
export const ENTRY_POINT_ABI = parseAbi(["function getNonce(address sender, uint192 key) view returns (uint256)"]);

/** ERC-20 transfer calldata used by the standalone send route. */
export const ERC20_ABI = parseAbi(["function transfer(address to, uint256 amount) returns (bool)"]);

/** Safe owner, module-list and transaction methods used by the SDK. */
export const SAFE_ABI = parseAbi([
  "function setup(address[] owners, uint256 threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address payable paymentReceiver)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool success)",
  "function enableModule(address module)",
  "function disableModule(address prevModule, address module)",
  "function isModuleEnabled(address module) view returns (bool)",
  "function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)",
  "function isOwner(address owner) view returns (bool)",
  "function getThreshold() view returns (uint256)",
  "function masterCopy() view returns (address)",
  "function nonce() view returns (uint256)",
]);

/** Safe proxy factory reads needed for deterministic prediction. */
export const SAFE_PROXY_FACTORY_ABI = parseAbi([
  "function proxyCreationCode() view returns (bytes)",
  "function createProxyWithNonce(address singleton, bytes initializer, uint256 saltNonce) returns (address proxy)",
]);

/** Safe's L2 setup entry point, delegatecalled by a provisioned Safe's `setup`. */
export const SAFE_TO_L2_SETUP_ABI = parseAbi(["function setupToL2(address l2Singleton)"]);

/** Safe adapter admission sets used after runtime-code classification. */
export const ANAFI_SAFE_ADAPTER_ABI = parseAbi([
  "function admittedSafeProxyCodehashes(bytes32 codehash) view returns (bool)",
  "function admittedSafeSingletons(address singleton) view returns (bool)",
]);

/** Safe MultiSend's single batch entry point. */
export const SAFE_MULTI_SEND_ABI = parseAbi(["function multiSend(bytes transactions) payable"]);
