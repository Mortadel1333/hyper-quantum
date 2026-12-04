// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {QuantumVault} from "./QuantumVault.sol";

/// @notice Uniswap V2 style router, the interface most EVM DEXs expose.
interface IV2Router {
    function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] calldata path, address to, uint256 deadline)
        external
        returns (uint256[] memory amounts);
}

/// @title QuantumAgentVault
/// @notice A post-quantum vault that a trading agent can trade from, but never empty.
/// @dev Two kinds of keys:
///      - The owner's Lamport key (post-quantum, see QuantumVault). It is the only thing that can
///        withdraw, rotate, or change the agent's rules. Every such action rotates the key.
///      - The agent's ordinary ECDSA address. It can only call agentSwap: an allowed pair, through
///        the allowed router, within a per-trade and a per-day limit, and the output always lands
///        back in this vault.
///      So if a quantum computer (or anyone) gets the agent's key, the worst they can do is make
///      bad trades up to the daily limit. They cannot send a single token out of the vault.
contract QuantumAgentVault is QuantumVault {
    struct Pair {
        address tokenIn;
        address tokenOut;
    }

    struct Limit {
        address token; // limits are in units of the token being sold
        uint128 maxPerTrade;
        uint128 dailyCap;
    }

    struct Policy {
        address agent; // address(0) = no agent, trading off
        address router;
        Pair[] pairs;
        Limit[] limits;
    }

    bytes32 private constant POLICY_TAG = keccak256("QuantumAgentVault.policy.v1");

    address public agent;
    address public router;
    /// @notice Bumped on every policy change, so old pairs and limits stop counting at once.
    uint256 public policyVersion;

    mapping(uint256 => mapping(bytes32 => bool)) private _pairAllowed;
    mapping(uint256 => mapping(address => Limit)) private _limit;
    mapping(uint256 => mapping(address => mapping(uint256 => uint256))) private _spent; // version => token => day => amount

    uint256 private _lock = 1;

    event PolicySet(uint256 indexed nonce, uint256 indexed version, address agent, address router, bytes32 nextKey);
    event AgentSwap(address indexed agent, address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut);

    error NotAgent();
    error PairNotAllowed();
    error OverTradeLimit();
    error OverDailyCap();
    error Slippage();
    error Locked();

    constructor(bytes32 initialKey) QuantumVault(initialKey) {}

    // ---------------------------------------------------------------- owner (post-quantum)

    function policyDigest(Policy calldata p, bytes32 nextKey) public view returns (bytes32) {
        return keccak256(abi.encode(POLICY_TAG, block.chainid, address(this), nonce, keccak256(abi.encode(p)), nextKey));
    }

    /// @notice Replace the agent's rules. Needs the owner's Lamport signature; anyone may submit it.
    function setPolicy(Policy calldata p, bytes32 nextKey, bytes32[256] calldata revealed, bytes32[256] calldata complement)
        external
    {
        _authorize(policyDigest(p, nextKey), nextKey, revealed, complement);
        uint256 v = ++policyVersion;
        agent = p.agent;
        router = p.router;
        for (uint256 i; i < p.pairs.length; ++i) {
            _pairAllowed[v][_pairKey(p.pairs[i].tokenIn, p.pairs[i].tokenOut)] = true;
        }
        for (uint256 i; i < p.limits.length; ++i) {
            _limit[v][p.limits[i].token] = p.limits[i];
        }
        emit PolicySet(nonce - 1, v, p.agent, p.router, nextKey);
    }

    // ---------------------------------------------------------------- agent (ordinary key)

    /// @notice Sell `amountIn` of tokenIn for tokenOut through the allowed router. Output stays in the vault.
    function agentSwap(address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut)
        external
        returns (uint256 amountOut)
    {
        if (_lock != 1) revert Locked();
        _lock = 2;
        if (msg.sender != agent || agent == address(0)) revert NotAgent();
        uint256 v = policyVersion;
        if (!_pairAllowed[v][_pairKey(tokenIn, tokenOut)]) revert PairNotAllowed();
        Limit memory l = _limit[v][tokenIn];
        if (amountIn == 0 || amountIn > l.maxPerTrade) revert OverTradeLimit();
        uint256 day = block.timestamp / 1 days;
        uint256 spent = _spent[v][tokenIn][day] + amountIn;
        if (spent > l.dailyCap) revert OverDailyCap();
        _spent[v][tokenIn][day] = spent;

        uint256 before = IERC20(tokenOut).balanceOf(address(this));
        _approve(tokenIn, router, amountIn);
        address[] memory path = new address[](2);
        path[0] = tokenIn;
        path[1] = tokenOut;
        IV2Router(router).swapExactTokensForTokens(amountIn, minOut, path, address(this), block.timestamp);
        _approve(tokenIn, router, 0);
        // measure what actually arrived instead of trusting the router's return value
        amountOut = IERC20(tokenOut).balanceOf(address(this)) - before;
        if (amountOut < minOut) revert Slippage();
        emit AgentSwap(msg.sender, tokenIn, tokenOut, amountIn, amountOut);
        _lock = 1;
    }

    // ---------------------------------------------------------------- views

    function pairAllowed(address tokenIn, address tokenOut) external view returns (bool) {
        return _pairAllowed[policyVersion][_pairKey(tokenIn, tokenOut)];
    }

    function limitOf(address token) external view returns (uint128 maxPerTrade, uint128 dailyCap, uint256 spentToday) {
        Limit memory l = _limit[policyVersion][token];
        return (l.maxPerTrade, l.dailyCap, _spent[policyVersion][token][block.timestamp / 1 days]);
    }

    // ---------------------------------------------------------------- internals

    function _pairKey(address a, address b) private pure returns (bytes32) {
        return keccak256(abi.encode(a, b));
    }

    function _approve(address token, address spender, uint256 amount) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20.approve, (spender, amount)));
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "approve failed");
    }
}
