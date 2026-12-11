// Sign in with Apple: identity tokens are checked against Apple's keys,
// issuer and the app's bundle ID. No network: Apple's key list is mocked.
jest.mock('axios', () => ({ __esModule: true, default: { get: jest.fn() } }));

import { generateKeyPairSync } from 'crypto';
import jwt from 'jsonwebtoken';
import axios from 'axios';
import { verifyAppleIdentityToken, AppleTokenError, _resetAppleKeyCache } from '../src/services/appleAuth.service';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };

const sign = (claims: object, opts: jwt.SignOptions = {}, key = privateKey) =>
  jwt.sign({ sub: 'apple-user-1', email: 'a@privaterelay.appleid.com', email_verified: 'true', ...claims }, key, {
    algorithm: 'RS256', keyid: 'k1', issuer: 'https://appleid.apple.com', audience: 'com.proptriz.app', expiresIn: 600, ...opts,
  });

beforeEach(() => {
  process.env.APPLE_CLIENT_ID = 'com.proptriz.app';
  _resetAppleKeyCache();
  (axios.get as jest.Mock).mockReset().mockResolvedValue({ data: { keys: [jwk] } });
});

describe('verifyAppleIdentityToken', () => {
  it('accepts a valid token and reads the string email_verified', async () => {
    await expect(verifyAppleIdentityToken(sign({}))).resolves.toEqual({
      sub: 'apple-user-1', email: 'a@privaterelay.appleid.com', email_verified: true,
    });
  });

  it('accepts any listed audience', async () => {
    process.env.APPLE_CLIENT_ID = 'com.proptriz.web, com.proptriz.app';
    await expect(verifyAppleIdentityToken(sign({}))).resolves.toMatchObject({ sub: 'apple-user-1' });
  });

  it('rejects another audience, issuer, signer or an expired token', async () => {
    await expect(verifyAppleIdentityToken(sign({}, { audience: 'com.evil.app' }))).rejects.toBeInstanceOf(AppleTokenError);
    await expect(verifyAppleIdentityToken(sign({}, { issuer: 'https://evil.example' }))).rejects.toBeInstanceOf(AppleTokenError);
    await expect(verifyAppleIdentityToken(sign({}, {}, other.privateKey))).rejects.toBeInstanceOf(AppleTokenError);
    await expect(verifyAppleIdentityToken(sign({}, { expiresIn: -10 }))).rejects.toBeInstanceOf(AppleTokenError);
  });

  it('refreshes keys once for an unknown key id, then rejects', async () => {
    await expect(verifyAppleIdentityToken(sign({}, { keyid: 'k2' }))).rejects.toBeInstanceOf(AppleTokenError);
    expect(axios.get).toHaveBeenCalledTimes(2);
  });

  it('rejects junk and requires APPLE_CLIENT_ID', async () => {
    await expect(verifyAppleIdentityToken('not-a-jwt')).rejects.toBeInstanceOf(AppleTokenError);
    process.env.APPLE_CLIENT_ID = '';
    await expect(verifyAppleIdentityToken(sign({}))).rejects.toThrow('APPLE_CLIENT_ID is not set');
  });
});
