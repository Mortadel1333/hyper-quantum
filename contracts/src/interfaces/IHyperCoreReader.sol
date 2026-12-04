// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice What the vault needs to know about HyperCore.
/// Elysium will serve this through a market-data precompile (attested by the sequencer, stamped with the
/// HyperCore block and timestamp). Until Kinetiq publishes its address and ABI, an adapter fills this role.
/// Prices use 1e8 decimals. USD values use 1e6 decimals (USDC).
interface IHyperCoreReader {
    /// Best bid and ask of a HyperCore perp market, with the time the HyperCore data was produced.
    function bbo(uint32 asset) external view returns (uint64 bidPx, uint64 askPx, uint64 updatedAt);

    /// Equity and gross open notional of a HyperCore account, in USD (1e6), with the time they were produced.
    function account(address user) external view returns (int256 equityUsd, uint256 grossNotionalUsd, uint64 updatedAt);
}
