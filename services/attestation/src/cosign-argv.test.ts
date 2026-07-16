import { describe, expect, it } from '@jest/globals';
import {
  buildCosignSignBlobArgv,
  buildCosignSignEnv,
  buildCosignVerifyBlobArgv,
} from './cosign-argv';

describe('buildCosignSignBlobArgv', () => {
  it('builds a fixed argv array with no shell interpolation', () => {
    expect(
      buildCosignSignBlobArgv({
        keyPath: '/keys/cosign.key',
        signaturePath: '/out/prov.sig',
        certificatePath: '/out/prov.cert',
        payloadPath: '/out/payload.json',
      })
    ).toEqual([
      'sign-blob',
      '--key',
      '/keys/cosign.key',
      '--output-signature',
      '/out/prov.sig',
      '--output-certificate',
      '/out/prov.cert',
      '--yes',
      '/out/payload.json',
    ]);
  });

  it('rejects empty or null-byte paths', () => {
    expect(() =>
      buildCosignSignBlobArgv({
        keyPath: '',
        signaturePath: 'a',
        certificatePath: 'b',
        payloadPath: 'c',
      })
    ).toThrow(/keyPath/);

    expect(() =>
      buildCosignSignBlobArgv({
        keyPath: 'k\0ey',
        signaturePath: 'a',
        certificatePath: 'b',
        payloadPath: 'c',
      })
    ).toThrow(/null/);
  });

  it('never places the password in argv', () => {
    const argv = buildCosignSignBlobArgv({
      keyPath: 'key',
      signaturePath: 'sig',
      certificatePath: 'cert',
      payloadPath: 'payload',
    });
    expect(argv.join(' ')).not.toMatch(/password|secret|PASS/i);
  });
});

describe('buildCosignVerifyBlobArgv', () => {
  it('builds verify-blob argv with optional key', () => {
    expect(
      buildCosignVerifyBlobArgv({
        signaturePath: 'sig',
        certificatePath: 'cert',
        payloadPath: 'payload',
        keyPath: 'pub.key',
      })
    ).toEqual([
      'verify-blob',
      '--signature',
      'sig',
      '--certificate',
      'cert',
      '--key',
      'pub.key',
      'payload',
    ]);
  });

  it('omits --key when not provided', () => {
    expect(
      buildCosignVerifyBlobArgv({
        signaturePath: 'sig',
        certificatePath: 'cert',
        payloadPath: 'payload',
      })
    ).toEqual([
      'verify-blob',
      '--signature',
      'sig',
      '--certificate',
      'cert',
      'payload',
    ]);
  });
});

describe('buildCosignSignEnv', () => {
  it('passes COSIGN_PASSWORD via env only', () => {
    const env = buildCosignSignEnv({ PATH: '/usr/bin' }, 's3cret');
    expect(env.COSIGN_PASSWORD).toBe('s3cret');
    expect(env.PATH).toBe('/usr/bin');
  });
});
