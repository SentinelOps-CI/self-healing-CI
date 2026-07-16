import { afterEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { AttestationService } from './attestation-service';
import {
  buildCosignSignBlobArgv,
  buildCosignVerifyBlobArgv,
} from './cosign-argv';
import type { AttestationOptions, BuildInfo } from './types';

const fixedNow = () => new Date('2026-07-16T10:00:00.000Z');

const buildInfo: BuildInfo = {
  repository: 'https://github.com/acme/app',
  commit: 'abc1234',
  branch: 'main',
  buildId: 'build-42',
  buildType: 'https://slsa.dev/buildTypes/v1',
  externalParameters: { workflow: 'ci.yml' },
  internalParameters: {},
  dependencies: [],
  artifacts: [{ uri: 'pkg:acme/app@1', digest: { sha256: 'aa' } }],
  byproducts: [],
};

describe('AttestationService integration (mocked cosign)', () => {
  const tmpDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tmpDirs.splice(0).map(d => fs.remove(d)));
  });

  it('signs with exec-safe argv and stores locally without OPA claims', async () => {
    const outputPath = await fs.mkdtemp(path.join(os.tmpdir(), 'attest-svc-'));
    tmpDirs.push(outputPath);

    const seenArgv: string[][] = [];
    const execCosign = jest.fn(
      async (args: readonly string[], env: NodeJS.ProcessEnv) => {
        seenArgv.push([...args]);
        if (args[0] === 'sign-blob') {
          expect(env.COSIGN_PASSWORD).toBe('pw');
          const sigIdx = args.indexOf('--output-signature');
          const certIdx = args.indexOf('--output-certificate');
          await fs.writeFile(args[sigIdx + 1]!, 'signed');
          await fs.writeFile(args[certIdx + 1]!, 'cert-pem');
        }
        return { stdout: '', stderr: '' };
      }
    );

    const options: AttestationOptions = {
      buildInfo,
      config: {
        slsaVersion: '1.0',
        builderId: 'https://github.com/acme/builder',
        buildType: buildInfo.buildType,
        cosignKeyPath: path.join(outputPath, 'cosign.key'),
        cosignPassword: 'pw',
        policyPath: path.join(outputPath, 'missing-policy.json'),
        attestationTypes: ['slsa'],
        verificationEnabled: true,
        storeMode: 'local',
      },
      outputPath,
      verifyOnly: false,
      now: fixedNow,
      execCosign,
    };

    const service = new AttestationService(options);
    const result = await service.generateAttestation();

    expect(result.success).toBe(true);
    expect(result.store.mode).toBe('local');
    expect(result.store.path).toBeDefined();
    expect(JSON.stringify(result)).not.toMatch(/OPA registry/i);

    expect(seenArgv[0]).toEqual(
      buildCosignSignBlobArgv({
        keyPath: options.config.cosignKeyPath,
        signaturePath: path.join(outputPath, 'provenance.sig'),
        certificatePath: path.join(outputPath, 'provenance.cert'),
        payloadPath: path.join(outputPath, 'provenance-payload.json'),
      })
    );
    expect(seenArgv[1]).toEqual(
      buildCosignVerifyBlobArgv({
        signaturePath: path.join(outputPath, 'verify-signature.sig'),
        certificatePath: path.join(outputPath, 'verify-certificate.cert'),
        payloadPath: path.join(outputPath, 'verify-payload.json'),
        keyPath: options.config.cosignKeyPath,
      })
    );

    expect(result.slsaProvenance._type).toBe('https://in-toto.io/Statement/v1');
    expect(result.verification.policyVerified).toBe(true);
  });
});
