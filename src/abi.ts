import { parseAbi, parseAbiItem } from "viem";

/** Anafi registry reads: the engine's keys and the live adapter list. */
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

/** Safe owner, module-list, and transaction methods. */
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

/** Safe proxy factory methods for deterministic address prediction and proxy creation. */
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

/** The ERC20Allow adapter's owner entries, the views of one account's delegation, and its swap executor. */
export const ANAFI_ERC20_ALLOW_ADAPTER_ABI = parseAbi([
  "function setBlocked(bool blocked)",
  "function setCaps((address token, uint256 limit, uint32 periodSeconds)[] entries)",
  "function clearCaps(address[] tokens)",
  "function isBlocked(address account) view returns (bool)",
  "function capOf(address account, address token) view returns (bool isSet, uint256 limit, uint32 periodSeconds, uint256 spentInPeriod)",
  "function swapExecutor() view returns (address)",
]);

/** Gas-credit methods shared by both delegation adapters. */
export const ANAFI_GAS_CREDIT_ABI = parseAbi([
  "function gasCredit(address payee, address token) view returns (uint256)",
  "function claimGasCredit(address token, address to)",
]);

/** The ERC-20 approval entry and view that the ERC20Allow leg uses. */
export const ERC20_APPROVAL_ABI = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
]);

/** The ERC-20 `transfer` call of a plain payment, and the `Transfer` event that proves it. */
export const ERC20_TRANSFER_ABI = parseAbi([
  "function transfer(address to, uint256 amount) returns (bool)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

/** The ERC-20 `Transfer` event alone: the event filter of a log read for the transfers of a payment. */
export const ERC20_TRANSFER_EVENT_ABI = parseAbiItem(
  "event Transfer(address indexed from, address indexed to, uint256 value)",
);

/**
 * The Safe `ExecutionSuccess` event alone: the event filter of a log read for
 * the executions of a Safe. A read without `args` filters on the event's topic
 * only, which the Safe 1.3.0 layout (the SafeTx hash in `data`) and the 1.4.1
 * layout (the SafeTx hash indexed) share.
 */
export const SAFE_EXECUTION_SUCCESS_EVENT_ABI = parseAbiItem(
  "event ExecutionSuccess(bytes32 indexed txHash, uint256 payment)",
);

/** Safe MultiSend's single batch entry point. */
export const SAFE_MULTI_SEND_ABI = parseAbi(["function multiSend(bytes transactions) payable"]);
