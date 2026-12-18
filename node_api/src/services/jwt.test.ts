import { test } from 'node:test';
import assert from 'node:assert';
import { signAccessToken, verifyAccessToken } from './jwt';

test('signAccessToken produces a token verifyAccessToken resolves back to the same userId', () => {
  process.env.JWT_SECRET = 'test-secret';
  delete process.env.JWT_SECRET_PREVIOUS;
  const token = signAccessToken('user-123');
  assert.strictEqual(verifyAccessToken(token), 'user-123');
});

test('verifyAccessToken returns null for a garbage token', () => {
  process.env.JWT_SECRET = 'test-secret';
  assert.strictEqual(verifyAccessToken('not-a-jwt'), null);
});

test('verifyAccessToken returns null for a token signed with a different secret', () => {
  process.env.JWT_SECRET = 'test-secret';
  const token = signAccessToken('user-123');
  process.env.JWT_SECRET = 'different-secret';
  delete process.env.JWT_SECRET_PREVIOUS;
  assert.strictEqual(verifyAccessToken(token), null);
});

test('verifyAccessToken accepts a token signed with JWT_SECRET_PREVIOUS during rotation', () => {
  process.env.JWT_SECRET = 'old-secret';
  const token = signAccessToken('user-123');
  process.env.JWT_SECRET = 'new-secret';
  process.env.JWT_SECRET_PREVIOUS = 'old-secret';
  assert.strictEqual(verifyAccessToken(token), 'user-123');
});
