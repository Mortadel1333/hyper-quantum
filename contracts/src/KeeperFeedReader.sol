// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IHyperCoreReader} from "./interfaces/IHyperCoreReader.sol";

/// @notice Stand-in for Elysium's HyperCore market-data precompile while its interface is unpublished.
/// A keeper posts HyperCore best bid/ask and account equity. Trust model: you trust the keeper, the same way
/// the precompile asks you to trust the sequencer. Swap the vault's reader to the precompile adapter when it ships.
contract KeeperFeedReader is IHyperCoreReader {
    struct Quote { uint64 bidPx; uint64 askPx; uint64 updatedAt; }
    struct Account { int256 equityUsd; uint256 grossNotionalUsd; uint64 updatedAt; }

    address public owner;
    mapping(address => bool) public isKeeper;
    mapping(uint32 => Quote) internal quotes;
    mapping(address => Account) internal accounts;

    event KeeperSet(address indexed keeper, bool allowed);
    event QuotePosted(uint32 indexed asset, uint64 bidPx, uint64 askPx, uint64 updatedAt);
    event AccountPosted(address indexed user, int256 equityUsd, uint256 grossNotionalUsd, uint64 updatedAt);

    error NotOwner();
    error NotKeeper();
    error BadQuote();
    error Stale();

    constructor(address keeper) {
        owner = msg.sender;
        isKeeper[keeper] = true;
        emit KeeperSet(keeper, true);
    }

    function setKeeper(address keeper, bool allowed) external {
        if (msg.sender != owner) revert NotOwner();
        isKeeper[keeper] = allowed;
        emit KeeperSet(keeper, allowed);
    }

    function transferOwnership(address next) external {
        if (msg.sender != owner) revert NotOwner();
        owner = next;
    }

    /// Post several quotes at once. `updatedAt` is the HyperCore time the data comes from, never in the future.
    function postQuotes(uint32[] calldata assets, uint64[] calldata bids, uint64[] calldata asks, uint64 updatedAt) external {
        if (!isKeeper[msg.sender]) revert NotKeeper();
        if (updatedAt > block.timestamp) revert Stale();
        for (uint256 i; i < assets.length; ++i) {
            if (bids[i] == 0 || asks[i] < bids[i]) revert BadQuote();
            if (updatedAt < quotes[assets[i]].updatedAt) continue; // never go back in time
            quotes[assets[i]] = Quote(bids[i], asks[i], updatedAt);
            emit QuotePosted(assets[i], bids[i], asks[i], updatedAt);
        }
    }

    function postAccount(address user, int256 equityUsd, uint256 grossNotionalUsd, uint64 updatedAt) external {
        if (!isKeeper[msg.sender]) revert NotKeeper();
        if (updatedAt > block.timestamp || updatedAt < accounts[user].updatedAt) revert Stale();
        accounts[user] = Account(equityUsd, grossNotionalUsd, updatedAt);
        emit AccountPosted(user, equityUsd, grossNotionalUsd, updatedAt);
    }

    function bbo(uint32 asset) external view returns (uint64, uint64, uint64) {
        Quote memory q = quotes[asset];
        return (q.bidPx, q.askPx, q.updatedAt);
    }

    function account(address user) external view returns (int256, uint256, uint64) {
        Account memory a = accounts[user];
        return (a.equityUsd, a.grossNotionalUsd, a.updatedAt);
    }
}
