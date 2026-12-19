// node_api/src/services/redactHeaders.test.ts
// Unit test (no DB): credential headers never survive redaction (task B-O03).
import { test } from 'node:test';
import assert from 'node:assert';
import { redactHeaders, REDACTED } from './redactHeaders';

test('Authorization and X-Refresh-Token are redacted whatever their case', () => {
  const out = redactHeaders({
    Authorization: 'Bearer abc.def.ghi',
    'x-refresh-token': 'rt-secret',
    'X-REFRESH-TOKEN': 'rt-secret-2',
  });
  assert.equal(out.Authorization, REDACTED);
  assert.equal(out['x-refresh-token'], REDACTED);
  assert.equal(out['X-REFRESH-TOKEN'], REDACTED);
});

test('cookies and proxy credentials are redacted', () => {
  const out = redactHeaders({ cookie: 'sid=1', 'set-cookie': 'sid=2', 'proxy-authorization': 'Basic xyz' });
  assert.deepEqual(Object.values(out), [REDACTED, REDACTED, REDACTED]);
});

test('ordinary headers pass through unchanged and the input is not mutated', () => {
  const input = { 'user-agent': 'FinanceOS/1.0', 'content-type': 'application/json', authorization: 'Bearer x' };
  const out = redactHeaders(input);
  assert.equal(out['user-agent'], 'FinanceOS/1.0');
  assert.equal(out['content-type'], 'application/json');
  assert.equal(input.authorization, 'Bearer x', 'input untouched');
});

test('no credential value appears anywhere in the redacted output', () => {
  const secret = 'SUPER-SECRET-TOKEN-123';
  const out = redactHeaders({ authorization: `Bearer ${secret}`, 'x-refresh-token': secret, host: 'api' });
  assert.ok(!JSON.stringify(out).includes(secret));
});
