// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {QuantumAgentVault} from "./QuantumAgentVault.sol";
import {IHyperCoreReader} from "./interfaces/IHyperCoreReader.sol";

/// @title HyperQuantumVault
/// @notice A post-quantum vault whose trading agent can trade two ways, and never take funds out:
///         - spot swaps through a DEX router (inherited agentSwap, output always back in the vault);
///         - orders on HyperCore order books, each checked here before it exists: allowed market, fresh
///           HyperCore quote, limit price inside a band around the mid, size cap in USD, rate limit.
///           Reduce-only orders always pass the size cap, so the agent can always get smaller.
///         Only the owner's Lamport key (post-quantum) can withdraw, change the rules, send capital to
///         HyperCore, or prepare a recovery. A prepared recovery switches the vault to a backup key after
///         24 hours, and the current key can cancel it until then.
/// @dev Order intents are emitted for an executor (the keeper) that places them on HyperCore with an API
///      key that can trade but not withdraw. When Elysium's HyperCore write interface ships, the keeper is
///      replaced by an adapter; the checks here do not change.
contract HyperQuantumVault is QuantumAgentVault {
    enum Tif { Gtc, Ioc, Alo }
    enum Status { None, Pending, Filled, PartiallyFilled, Cancelled, Rejected }

    struct CorePolicy {
        address reader;          // HyperCore market data (precompile adapter, or a keeper feed until then)
        address keeper;          // places accepted orders on HyperCore and reports results
        address coreAccount;     // the HyperCore account this vault trades
        address coreDeposit;     // where capital is sent to reach HyperCore
        uint64 maxOrderUsd;      // max notional of one order, USD with 6 decimals
        uint16 maxSlippageBps;   // limit price must stay within this band around the HyperCore mid
        uint32 maxQuoteAge;      // seconds
        uint16 maxOrdersPerWindow;
        uint32 window;           // seconds
        uint32[] assets;         // HyperCore perp markets the agent may trade
    }

    struct Order {
        uint32 asset;
        bool isBuy;
        bool reduceOnly;
        Tif tif;
        uint64 limitPx; // 1e8
        uint64 sz;      // 1e8 units of the asset
        Status status;
        uint64 filledSz;
        uint64 avgPx;
    }

    uint256 public constant RECOVERY_DELAY = 24 hours;
    bytes32 private constant CORE_TAG = keccak256("HyperQuantumVault.corePolicy.v1");
    bytes32 private constant SEND_TAG = keccak256("HyperQuantumVault.sendToCore.v1");
    bytes32 private constant PREPARE_TAG = keccak256("HyperQuantumVault.prepareRecovery.v1");
    bytes32 private constant CANCEL_TAG = keccak256("HyperQuantumVault.cancelRecovery.v1");

    // recovery
    bytes32 public recoveryKey;
    uint64 public recoveryAt;
    /// @notice Key index offset: off-chain tools sign key #(nonce - keyBase) of the active seed.
    uint256 public keyBase;

    // HyperCore
    IHyperCoreReader public reader;
    address public keeper;
    address public coreAccount;
    address public coreDeposit;
    uint64 public maxOrderUsd;
    uint16 public maxSlippageBps;
    uint32 public maxQuoteAge;
    uint16 public maxOrdersPerWindow;
    uint32 public window;
    uint256 public corePolicyVersion;
    mapping(uint256 => mapping(uint32 => bool)) private _assetAllowed;
    uint256 public orderCount;
    mapping(uint256 => Order) public orders;
    uint64 public windowStart;
    uint16 public ordersInWindow;

    event RecoveryPrepared(uint256 indexed nonce, bytes32 recoveryKey, uint64 activeFrom);
    event RecoveryCancelled(uint256 indexed nonce);
    event RecoveryActivated(bytes32 key, uint256 keyBase);
    event CorePolicySet(uint256 indexed nonce, uint256 indexed version, address reader, address keeper, address coreAccount);
    event SentToCore(uint256 indexed nonce, address indexed token, uint256 amount, address to);
    event OrderIntent(uint256 indexed id, address indexed coreAccount, uint32 indexed asset, bool isBuy, uint64 limitPx, uint64 sz, bool reduceOnly, Tif tif);
    event CancelIntent(uint256 indexed id, address indexed coreAccount, uint32 indexed asset);
    event OrderResult(uint256 indexed id, Status status, uint64 filledSz, uint64 avgPx);

    error NoRecovery();
    error RecoveryNotDue();
    error NotKeeper();
    error AssetNotAllowed();
    error ZeroSize();
    error StaleQuote();
    error PriceOutOfBand();
    error OrderTooLarge();
    error RateLimited();
    error UnknownOrder();
    error AlreadyFinal();
    error NoCore();

    constructor(bytes32 initialKey) QuantumAgentVault(initialKey) {}

    // ---------------------------------------------------------------- recovery (post-quantum)

    function prepareRecoveryDigest(bytes32 successor, bytes32 nextKey) public view returns (bytes32) {
        return keccak256(abi.encode(PREPARE_TAG, block.chainid, address(this), nonce, successor, nextKey));
    }

    function cancelRecoveryDigest(bytes32 nextKey) public view returns (bytes32) {
        return keccak256(abi.encode(CANCEL_TAG, block.chainid, address(this), nonce, nextKey));
    }

    /// @notice Name a backup key. 24 hours later anyone can switch the vault to it.
    function prepareRecovery(bytes32 successor, bytes32 nextKey, bytes32[256] calldata revealed, bytes32[256] calldata complement) external {
        if (successor == bytes32(0)) revert ZeroKey();
        _authorize(prepareRecoveryDigest(successor, nextKey), nextKey, revealed, complement);
        recoveryKey = successor;
        recoveryAt = uint64(block.timestamp + RECOVERY_DELAY);
        emit RecoveryPrepared(nonce - 1, successor, recoveryAt);
    }

    /// @notice The current key can cancel a prepared recovery at any time before it is activated.
    function cancelRecovery(bytes32 nextKey, bytes32[256] calldata revealed, bytes32[256] calldata complement) external {
        if (recoveryKey == bytes32(0)) revert NoRecovery();
        _authorize(cancelRecoveryDigest(nextKey), nextKey, revealed, complement);
        recoveryKey = bytes32(0);
        recoveryAt = 0;
        emit RecoveryCancelled(nonce - 1);
    }

    /// @notice Anyone can switch the vault to the backup key once the delay has passed.
    function activateRecovery() external {
        if (recoveryKey == bytes32(0)) revert NoRecovery();
        if (block.timestamp < recoveryAt) revert RecoveryNotDue();
        pqKey = recoveryKey;
        keyBase = nonce;
        recoveryKey = bytes32(0);
        recoveryAt = 0;
        emit RecoveryActivated(pqKey, keyBase);
    }

    // ---------------------------------------------------------------- HyperCore rules (post-quantum)

    function corePolicyDigest(CorePolicy calldata p, bytes32 nextKey) public view returns (bytes32) {
        return keccak256(abi.encode(CORE_TAG, block.chainid, address(this), nonce, keccak256(abi.encode(p)), nextKey));
    }

    function setCorePolicy(CorePolicy calldata p, bytes32 nextKey, bytes32[256] calldata revealed, bytes32[256] calldata complement) external {
        _authorize(corePolicyDigest(p, nextKey), nextKey, revealed, complement);
        uint256 v = ++corePolicyVersion;
        reader = IHyperCoreReader(p.reader);
        keeper = p.keeper;
        coreAccount = p.coreAccount;
        coreDeposit = p.coreDeposit;
        maxOrderUsd = p.maxOrderUsd;
        maxSlippageBps = p.maxSlippageBps;
        maxQuoteAge = p.maxQuoteAge;
        maxOrdersPerWindow = p.maxOrdersPerWindow;
        window = p.window;
        for (uint256 i; i < p.assets.length; ++i) _assetAllowed[v][p.assets[i]] = true;
        emit CorePolicySet(nonce - 1, v, p.reader, p.keeper, p.coreAccount);
    }

    function sendToCoreDigest(address token, uint256 amount, bytes32 nextKey) public view returns (bytes32) {
        return keccak256(abi.encode(SEND_TAG, block.chainid, address(this), nonce, token, amount, coreDeposit, nextKey));
    }

    /// @notice Move capital to the HyperCore account. Like any transfer out, it needs the owner's signature.
    function sendToCore(address token, uint256 amount, bytes32 nextKey, bytes32[256] calldata revealed, bytes32[256] calldata complement) external {
        address to = coreDeposit;
        if (to == address(0)) revert NoCore();
        _authorize(sendToCoreDigest(token, amount, nextKey), nextKey, revealed, complement);
        (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20.transfer, (to, amount)));
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "transfer failed");
        emit SentToCore(nonce - 1, token, amount, to);
    }

    function assetAllowed(uint32 asset) public view returns (bool) {
        return _assetAllowed[corePolicyVersion][asset];
    }

    // ---------------------------------------------------------------- HyperCore orders (agent key)

    function submitOrder(uint32 asset, bool isBuy, uint64 limitPx, uint64 sz, bool reduceOnly, Tif tif) external returns (uint256 id) {
        if (msg.sender != agent || agent == address(0)) revert NotAgent();
        if (!assetAllowed(asset)) revert AssetNotAllowed();
        if (sz == 0 || limitPx == 0) revert ZeroSize();
        (uint64 bid, uint64 ask, uint64 at) = reader.bbo(asset);
        if (at == 0 || block.timestamp > uint256(at) + maxQuoteAge) revert StaleQuote();
        uint256 mid = (uint256(bid) + uint256(ask)) / 2;
        uint256 band = (mid * maxSlippageBps) / 10_000;
        if (limitPx > mid + band || uint256(limitPx) + band < mid) revert PriceOutOfBand();
        if (!reduceOnly && (uint256(sz) * uint256(limitPx)) / 1e10 > maxOrderUsd) revert OrderTooLarge();
        if (block.timestamp >= uint256(windowStart) + window) {
            windowStart = uint64(block.timestamp);
            ordersInWindow = 0;
        }
        if (ordersInWindow >= maxOrdersPerWindow) revert RateLimited();
        ++ordersInWindow;
        id = ++orderCount;
        orders[id] = Order(asset, isBuy, reduceOnly, tif, limitPx, sz, Status.Pending, 0, 0);
        emit OrderIntent(id, coreAccount, asset, isBuy, limitPx, sz, reduceOnly, tif);
    }

    function cancelOrder(uint256 id) external {
        if (msg.sender != agent || agent == address(0)) revert NotAgent();
        Order storage o = orders[id];
        if (o.status != Status.Pending && o.status != Status.PartiallyFilled) revert UnknownOrder();
        emit CancelIntent(id, coreAccount, o.asset);
    }

    /// @notice The keeper reports what HyperCore did. A final order cannot be reported again.
    function reportResult(uint256 id, Status status, uint64 filledSz, uint64 avgPx) external {
        if (msg.sender != keeper) revert NotKeeper();
        Order storage o = orders[id];
        if (o.status == Status.None) revert UnknownOrder();
        if (o.status != Status.Pending && o.status != Status.PartiallyFilled) revert AlreadyFinal();
        if (status == Status.None || status == Status.Pending) revert UnknownOrder();
        o.status = status;
        o.filledSz = filledSz;
        o.avgPx = avgPx;
        emit OrderResult(id, status, filledSz, avgPx);
    }
}
