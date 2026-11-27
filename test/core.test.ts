import { test } from 'node:test';
import assert from 'node:assert/strict';
import { satisfies, validateRange } from '../src/util/semver.ts';
import { splitSource, compilerVersion, languageOf, stripSolidity } from '../src/analyze/source.ts';
import { analyze } from '../src/analyze/features.ts';
import { minimalProxyTarget, slotAddress, hasDelegatecall, codeHash } from '../src/analyze/bytecode.ts';
import { priorityFromWei } from '../src/ingest/discover.ts';

test('version ranges', () => {
  const vy = '0.2.15 || 0.2.16 || 0.3.0';
  assert.equal(satisfies('0.2.15', vy), true);
  assert.equal(satisfies('0.3.0', vy), true);
  assert.equal(satisfies('0.3.1', vy), false);
  assert.equal(satisfies('0.2.14', vy), false);
  assert.equal(satisfies('0.8.19', '>=0.8.0 <0.8.20'), true);
  assert.equal(satisfies('0.8.20', '>=0.8.0 <0.8.20'), false);
  assert.equal(satisfies('0.2.8', '0.2.x'), true);
  assert.equal(satisfies('0.3.0', '0.2.x'), false);
  assert.equal(satisfies('0.8.24', '^0.8.0'), true);
  assert.equal(satisfies('4.9.3', '<4.9.4'), true);
  assert.equal(satisfies('4.9.4', '<4.9.4'), false);
  assert.equal(satisfies('v0.8.19+commit.7dd6d404', '>= 0.8.19'), true);
  assert.equal(satisfies(null, '0.2.15'), false);
  assert.equal(satisfies('1.0.0', ''), true);
  assert.match(validateRange('>=banana') ?? '', /Bad version/);
});

test('compiler strings', () => {
  assert.equal(compilerVersion('v0.8.19+commit.7dd6d404'), '0.8.19');
  assert.equal(compilerVersion('vyper:0.2.15'), '0.2.15');
  assert.equal(languageOf('vyper:0.3.0'), 'vyper');
  assert.equal(languageOf('v0.6.12+commit.27d51765'), 'solidity');
});

test('Etherscan source shapes', () => {
  const plain = splitSource('pragma solidity ^0.8.0;\ncontract A {}', 'A', 'v0.8.19+commit.7dd6d404');
  assert.deepEqual(plain.files.map((f) => f.path), ['A.sol']);

  const std = splitSource(
    '{{"language":"Solidity","sources":{"contracts/A.sol":{"content":"contract A {}"},"@openzeppelin/contracts/utils/Context.sol":{"content":"abstract contract Context {}"}},"settings":{"optimizer":{"enabled":true}}}}',
    'A',
    'v0.8.19+commit.7dd6d404',
  );
  assert.equal(std.files.length, 2);
  assert.equal(std.settings.optimizer.enabled, true);

  const multi = splitSource('{"A.sol":{"content":"contract A {}"},"B.sol":{"content":"contract B {}"}}', 'A', 'v0.7.6+commit.7338295f');
  assert.deepEqual(multi.files.map((f) => f.path).sort(), ['A.sol', 'B.sol']);

  const vy = splitSource('# @version 0.2.15\n@external\ndef f(): pass', 'Pool', 'vyper:0.2.15');
  assert.equal(vy.language, 'vyper');
  assert.equal(vy.files[0].path, 'Pool.vy');
});

test('comment and string stripping keeps offsets', () => {
  const src = 'contract A { // is B\n string s = "contract X is Y {"; /* contract Z {} */ }';
  const out = stripSolidity(src);
  assert.equal(out.length, src.length);
  assert.doesNotMatch(out, /contract X|contract Z|is B/);
});

test('Solidity analysis: inheritance, libraries, contact, factory', () => {
  const files = [
    {
      path: 'contracts/Token.sol',
      content: `/// @custom:security-contact security@example.org
contract Token is ERC20Base, ERC2771ContextUpgradeable, MulticallUpgradeable {
  function deploy() external { new Child(); }
}
contract Child {}`,
    },
    { path: 'contracts/Base.sol', content: 'abstract contract ERC20Base is Context("x") {}' },
    {
      path: '@openzeppelin/contracts-upgradeable/utils/MulticallUpgradeable.sol',
      content: '// OpenZeppelin Contracts (last updated v4.5.0) (utils/Multicall.sol)\nabstract contract MulticallUpgradeable is Initializable { function multicall(bytes[] calldata data) external {} }',
    },
  ];
  const a = analyze('solidity', files, 'Token');
  assert.ok(a.inherits.includes('ERC2771ContextUpgradeable'));
  assert.ok(a.inherits.includes('Context'), 'transitive base through ERC20Base');
  assert.ok(a.inherits.includes('Initializable'), 'transitive base through the library file');
  assert.equal(a.securityContact, 'security@example.org');
  assert.equal(a.isFactory, true);
  assert.ok(a.features.includes('sol:multicall'));
  const lib = a.libs.find((l) => l.path.includes('MulticallUpgradeable'));
  assert.equal(lib?.lib, '@openzeppelin/contracts-upgradeable');
  assert.equal(lib?.libFile, 'utils/MulticallUpgradeable.sol');
  assert.equal(lib?.libVersion, '4.5.0');
});

test('flattened source: OpenZeppelin files found by header', () => {
  const flat = `// File: @openzeppelin/contracts/utils/Context.sol
// OpenZeppelin Contracts v4.4.1 (utils/Context.sol)
abstract contract Context {}
// File: @openzeppelin/contracts/metatx/ERC2771Context.sol
// OpenZeppelin Contracts (last updated v4.9.3) (metatx/ERC2771Context.sol)
abstract contract ERC2771Context is Context {}
contract App is ERC2771Context {}`;
  const a = analyze('solidity', [{ path: 'App.sol', content: flat }], 'App');
  const files = a.libs.map((l) => `${l.libFile}@${l.libVersion}`);
  assert.deepEqual(files.sort(), ['metatx/ERC2771Context.sol@4.9.3', 'utils/Context.sol@4.4.1']);
  assert.ok(a.inherits.includes('ERC2771Context') && a.inherits.includes('Context'));
});

test('Vyper analysis: shared lock key is what the 2023 bug needs', () => {
  const shared = `
@external
@nonreentrant('lock')
def add_liquidity(): pass

@external
@nonreentrant('lock')
def remove_liquidity():
    raw_call(msg.sender, b"", value=1)
`;
  const single = `
@external
@nonreentrant('lock')
def exchange(): pass

@external
@nonreentrant('other')
def claim(): pass
# @nonreentrant('lock') in a comment does not count
`;
  const a = analyze('vyper', [{ path: 'Pool.vy', content: shared }], 'Pool');
  assert.ok(a.features.includes('vy:nonreentrant'));
  assert.ok(a.features.includes('vy:nonreentrant-shared-key'));
  assert.ok(a.features.includes('vy:raw-call'));
  const b = analyze('vyper', [{ path: 'Pool.vy', content: single }], 'Pool');
  assert.ok(b.features.includes('vy:nonreentrant'));
  assert.ok(!b.features.includes('vy:nonreentrant-shared-key'));
  const f = analyze('vyper', [{ path: 'F.vy', content: '@external\ndef deploy() -> address:\n    return create_forwarder_to(self.impl)' }], 'F');
  assert.equal(f.isFactory, true);
});

test('bytecode: clones, slots, delegatecall', () => {
  const impl = '6326debbaa15bcfe603d831e7d75f4fc10d9b43e';
  assert.equal(minimalProxyTarget(`0x363d3d373d3d3d363d73${impl}5af43d82803e903d91602b57fd5bf3`), `0x${impl}`);
  assert.equal(minimalProxyTarget('0x6080604052'), null);
  assert.equal(slotAddress(`0x000000000000000000000000${impl}`), `0x${impl}`);
  assert.equal(slotAddress(`0x${'0'.repeat(64)}`), null);
  assert.equal(hasDelegatecall('0x5af4'), true);
  // 0xf4 inside PUSH2 data is not an opcode
  assert.equal(hasDelegatecall('0x61f4f400'), false);
  assert.equal(codeHash('0x'), null);
  assert.equal(codeHash('0x00')?.length, 64);
});

test('library file matching treats Upgradeable variants as the same file', async () => {
  const { libFileMatches } = await import('../src/query/engine.ts');
  assert.equal(libFileMatches('utils/MulticallUpgradeable.sol', 'utils/Multicall.sol'), true);
  assert.equal(libFileMatches('utils/Multicall.sol', 'Multicall.sol'), true);
  assert.equal(libFileMatches('metatx/ERC2771Context.sol', 'utils/Multicall.sol'), false);
  assert.equal(libFileMatches('token/ERC20/ERC20.sol', 'ERC20.sol'), true);
  assert.equal(libFileMatches('token/ERC20/extensions/ERC20Permit.sol', 'ERC20.sol'), false);
});

test('discovery priority grows with balance', () => {
  assert.equal(priorityFromWei('0'), 0);
  assert.ok(priorityFromWei(String(10n ** 21n)) > priorityFromWei(String(10n ** 18n)));
});
