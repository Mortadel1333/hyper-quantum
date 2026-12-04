// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title QuantumVault
/// @notice A vault whose funds move only with a post-quantum signature.
/// @dev Authorization is a Lamport one-time signature over keccak256, checked on-chain.
///      Hash-based signatures stay secure against a quantum computer as long as the hash
///      function does (Grover only halves the preimage security of a 256-bit hash).
///      Who sends the transaction doesn't matter: an ECDSA key, even a broken one, cannot
///      move anything. Each signature reveals half of the one-time key, so every action
///      also commits to the next key, and the vault rotates to it.
///
///      Key: for i in 0..255 and b in {0,1}, a secret s[i][b] and its public half
///      p[i][b] = keccak256(s[i][b]). The vault stores only
///      pqKey = keccak256(p[0][0] ‖ p[0][1] ‖ p[1][0] ‖ … ‖ p[255][1]).
///      To sign a 256-bit digest d, reveal s[i][d_i] for every bit i (MSB first). The
///      verifier hashes each revealed secret into p[i][d_i], takes p[i][1-d_i] from the
///      caller, rebuilds the key and compares it with pqKey.
///
///      A signature must never be revealed for two different messages under the same key.
///      So once the signature checks out, the key rotates even if the transfer itself fails:
///      a failed payout never leaves a half-revealed key in place.
contract QuantumVault {
    /// @notice keccak256 of the current one-time public key.
    bytes32 public pqKey;
    /// @notice Number of signed actions so far. Part of every signed message.
    uint256 public nonce;

    bytes32 private constant WITHDRAW_TAG = keccak256("QuantumVault.withdraw.v1");
    bytes32 private constant ROTATE_TAG = keccak256("QuantumVault.rotate.v1");

    event Deposited(address indexed from, uint256 amount);
    event Withdrawn(uint256 indexed nonce, address indexed token, address indexed to, uint256 amount, bytes32 nextKey, bool sent);
    event KeyRotated(uint256 indexed nonce, bytes32 nextKey);

    error BadSignature();
    error ZeroKey();

    constructor(bytes32 initialKey) {
        if (initialKey == bytes32(0)) revert ZeroKey();
        pqKey = initialKey;
    }

    receive() external payable {
        emit Deposited(msg.sender, msg.value);
    }

    /// @notice Digest to sign for a withdrawal. token = address(0) for native HYPE.
    function withdrawDigest(address token, address to, uint256 amount, bytes32 nextKey) public view returns (bytes32) {
        return keccak256(abi.encode(WITHDRAW_TAG, block.chainid, address(this), nonce, token, to, amount, nextKey));
    }

    /// @notice Digest to sign for a key rotation without moving funds.
    function rotateDigest(bytes32 nextKey) public view returns (bytes32) {
        return keccak256(abi.encode(ROTATE_TAG, block.chainid, address(this), nonce, nextKey));
    }

    /// @notice Move funds out. Anyone may submit; only the Lamport signature authorizes.
    function withdraw(
        address token,
        address payable to,
        uint256 amount,
        bytes32 nextKey,
        bytes32[256] calldata revealed,
        bytes32[256] calldata complement
    ) external {
        _authorize(withdrawDigest(token, to, amount, nextKey), nextKey, revealed, complement);
        bool sent;
        if (token == address(0)) {
            (sent,) = to.call{value: amount}("");
        } else if (token.code.length != 0) {
            (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20.transfer, (to, amount)));
            sent = ok && (ret.length == 0 || (ret.length == 32 && abi.decode(ret, (bool))));
        }
        // a failed payout does not revert: the key has to rotate either way (see above)
        emit Withdrawn(nonce - 1, token, to, amount, nextKey, sent);
    }

    /// @notice Retire the current key, for example if its seed may have leaked.
    function rotate(bytes32 nextKey, bytes32[256] calldata revealed, bytes32[256] calldata complement) external {
        _authorize(rotateDigest(nextKey), nextKey, revealed, complement);
        emit KeyRotated(nonce - 1, nextKey);
    }

    /// @notice Rebuild the one-time public key from a signature over `digest`.
    function recoverKey(bytes32 digest, bytes32[256] calldata revealed, bytes32[256] calldata complement)
        public
        pure
        returns (bytes32 key)
    {
        bytes memory pk = new bytes(512 * 32);
        uint256 d = uint256(digest);
        for (uint256 i; i < 256; ++i) {
            bytes32 h = keccak256(abi.encodePacked(revealed[i]));
            bytes32 c = complement[i];
            uint256 bit = (d >> (255 - i)) & 1;
            (bytes32 p0, bytes32 p1) = bit == 0 ? (h, c) : (c, h);
            assembly ("memory-safe") {
                let at := add(add(pk, 32), mul(i, 64))
                mstore(at, p0)
                mstore(add(at, 32), p1)
            }
        }
        key = keccak256(pk);
    }

    function _authorize(
        bytes32 digest,
        bytes32 nextKey,
        bytes32[256] calldata revealed,
        bytes32[256] calldata complement
    ) internal {
        if (nextKey == bytes32(0)) revert ZeroKey();
        if (recoverKey(digest, revealed, complement) != pqKey) revert BadSignature();
        // effects before any transfer: the used key is retired and the nonce moves on
        pqKey = nextKey;
        unchecked {
            ++nonce;
        }
    }
}
