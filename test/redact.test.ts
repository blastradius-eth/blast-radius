import { test } from 'node:test';
import assert from 'node:assert/strict';

test('configured secrets never survive redaction', async () => {
  process.env.ETHERSCAN_PRO_API_KEY = 'TESTKEY1234567890';
  process.env.INFURA_PROJECT_IDS = 'abcdef0123456789,fedcba9876543210';
  const { redact } = await import(`../src/config.ts?fresh=${Date.now()}`);
  const msg = redact('GET https://api.etherscan.io/v2/api?apikey=TESTKEY1234567890 via https://mainnet.infura.io/v3/fedcba9876543210 failed');
  assert.doesNotMatch(msg, /TESTKEY1234567890|fedcba9876543210/);
  assert.match(msg, /‹redacted›/);
  assert.match(redact(new Error('boom TESTKEY1234567890')), /‹redacted›/);
});
