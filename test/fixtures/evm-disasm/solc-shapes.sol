// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// Shapes the CFG must handle: an internal function called from several places (and from a loop), try/catch,
/// a modifier, an internal function pointer, and recursion.
contract Shapes {
    mapping(address => uint256) public balanceOf;
    uint256 public total;
    address public owner = msg.sender;
    bool private locked;

    event Deposit(address indexed who, uint256 amount);

    modifier nonReentrant() {
        require(!locked, "locked");
        locked = true;
        _;
        locked = false;
    }

    function _add(uint256 a, uint256 b) internal pure returns (uint256) {
        return a + b;
    }

    function deposit(uint256 x) external nonReentrant {
        balanceOf[msg.sender] = _add(balanceOf[msg.sender], x);
        total = _add(total, x);
        emit Deposit(msg.sender, x);
    }

    function sum(uint256[] calldata xs) external pure returns (uint256 s) {
        for (uint256 i = 0; i < xs.length; i++) s = _add(s, xs[i]);
    }

    function probe(address t) external view returns (bool) {
        try Shapes(t).total() returns (uint256 v) {
            return v > 0;
        } catch {
            return false;
        }
    }

    function pick(bool up, uint256 a) external pure returns (uint256) {
        function(uint256, uint256) internal pure returns (uint256) f = up ? _add : _sub;
        return f(a, 1);
    }

    function _sub(uint256 a, uint256 b) internal pure returns (uint256) {
        return a - b;
    }

    function fib(uint256 n) external pure returns (uint256) {
        return _fib(n);
    }

    function _fib(uint256 n) internal pure returns (uint256) {
        return n < 2 ? n : _fib(n - 1) + _fib(n - 2);
    }

    function withdraw(uint256 x) external nonReentrant {
        require(msg.sender == owner, "owner");
        balanceOf[msg.sender] -= x;
        (bool ok, ) = msg.sender.call{value: x}("");
        require(ok, "send");
    }
}
