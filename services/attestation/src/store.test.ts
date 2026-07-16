import { afterEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { resolveAttestationStore, storeAttestation } from './store';
import { generateSLSAProvenance } from './slsa';
import type { BuildInfo, CosignSignature } from './types';

const fixedNow = () => new Date('2026-07-16T10:00:00.000Z');

const buildInfo: BuildInfo = {
  repository: 'https://github.com/acme/app',
  commit: 'abc1234',
  branch: 'main',
  buildId: 'build-42',
  buildType: 'https://slsa.dev/buildTypes/v1',
  externalParameters: {},
  internalParameters: {},
  dependencies: [],
  artifacts: [{ uri: 'pkg:acme/app@1', digest: { sha256: 'aa' } }],
  byproducts: [],
};

const signature: CosignSignature = {
  signature: 'sig',
  payload: '{}',
  certificate: 'cert',
  chain: ['cert'],
  timestamp: fixedNow().toISOString(),
};

describe('resolveAttestationStore', () => {
  it('requires an explicit ATTESTATION_STORE', () => {
    expect(() => resolveAttestationStore({}, {})).toThrow(/ATTESTATION_STORE/);
  });

  it('resolves local without registry URL', () => {
    expect(resolveAttestationStore({ storeMode: 'local' }, {})).toEqual({
      mode: 'local',
    });
    expect(resolveAttestationStore({}, { ATTESTATION_STORE: 'local' })).toEqual(
      { mode: 'local' }
    );
  });

  it('requires ATTESTATION_REGISTRY_URL for oci and opa', () => {
    expect(() =>
      resolveAttestationStore({}, { ATTESTATION_STORE: 'oci' })
    ).toThrow(/ATTESTATION_REGISTRY_URL/);

    expect(() =>
      resolveAttestationStore({}, { ATTESTATION_STORE: 'opa' })
    ).toThrow(/ATTESTATION_REGISTRY_URL/);
  });

  it('resolves oci/opa with auth from env', () => {
    expect(
      resolveAttestationStore(
        {},
        {
          ATTESTATION_STORE: 'opa',
          ATTESTATION_REGISTRY_URL: 'https://opa.example.com',
          ATTESTATION_REGISTRY_TOKEN: 'tok',
        }
      )
    ).toEqual({
      mode: 'opa',
      registryUrl: 'https://opa.example.com',
      registryToken: 'tok',
      registryUsername: undefined,
      registryPassword: undefined,
    });
  });
});

describe('storeAttestation', () => {
  const tmpDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tmpDirs.splice(0).map(d => fs.remove(d)));
  });

  it('writes local disk and never claims OPA/OCI registry', async () => {
    const outputPath = await fs.mkdtemp(path.join(os.tmpdir(), 'attest-'));
    tmpDirs.push(outputPath);

    const provenance = generateSLSAProvenance({
      buildInfo,
      builderId: 'https://github.com/acme/builder',
      now: fixedNow,
    });

    const result = await storeAttestation({
      slsaProvenance: provenance,
      cosignSignature: signature,
      repository: buildInfo.repository,
      commit: buildInfo.commit,
      buildId: buildInfo.buildId,
      outputPath,
      store: { mode: 'local' },
      now: fixedNow,
    });

    expect(result.mode).toBe('local');
    expect(result.path).toBeDefined();
    expect(result.location).toBeUndefined();
    expect(result.path).not.toMatch(/opa-registry/i);

    const written = await fs.readJson(result.path!);
    expect(written.slsaProvenance._type).toBe(
      'https://in-toto.io/Statement/v1'
    );
  });

  it('PUTs to OPA data API with bearer auth', async () => {
    const fetchImpl = jest.fn(async (url: string | URL, init?: RequestInit) => {
      expect(String(url)).toBe(
        'https://opa.example.com/v1/data/attestations/build-42'
      );
      expect(init?.method).toBe('PUT');
      expect((init?.headers as Record<string, string>).authorization).toBe(
        'Bearer secret-token'
      );
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    const provenance = generateSLSAProvenance({
      buildInfo,
      builderId: 'https://github.com/acme/builder',
      now: fixedNow,
    });

    const result = await storeAttestation({
      slsaProvenance: provenance,
      cosignSignature: signature,
      repository: buildInfo.repository,
      commit: buildInfo.commit,
      buildId: buildInfo.buildId,
      outputPath: '/tmp',
      store: {
        mode: 'opa',
        registryUrl: 'https://opa.example.com',
        registryToken: 'secret-token',
      },
      fetchImpl,
      now: fixedNow,
    });

    expect(result).toEqual({
      mode: 'opa',
      location: 'https://opa.example.com/v1/data/attestations/build-42',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('PUTs to OCI registry companion path', async () => {
    const fetchImpl = jest.fn(async () => {
      return new Response('ok', { status: 201 });
    }) as unknown as typeof fetch;

    const provenance = generateSLSAProvenance({
      buildInfo,
      builderId: 'https://github.com/acme/builder',
      now: fixedNow,
    });

    const result = await storeAttestation({
      slsaProvenance: provenance,
      cosignSignature: signature,
      repository: buildInfo.repository,
      commit: buildInfo.commit,
      buildId: buildInfo.buildId,
      outputPath: '/tmp',
      store: {
        mode: 'oci',
        registryUrl: 'https://registry.example.com',
        registryUsername: 'user',
        registryPassword: 'pass',
      },
      fetchImpl,
      now: fixedNow,
    });

    expect(result.mode).toBe('oci');
    expect(result.location).toBe(
      'https://registry.example.com/v2/attestations/build-42'
    );

    const [, init] = (fetchImpl as jest.Mock).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(init.method).toBe('PUT');
    expect((init.headers as Record<string, string>).authorization).toMatch(
      /^Basic /
    );
    expect((init.headers as Record<string, string>)['content-type']).toBe(
      'application/vnd.in-toto+json'
    );
  });

  it('fails closed when remote store returns non-OK', async () => {
    const fetchImpl = jest.fn(async () => {
      return new Response('nope', { status: 401 });
    }) as unknown as typeof fetch;

    const provenance = generateSLSAProvenance({
      buildInfo,
      builderId: 'https://github.com/acme/builder',
      now: fixedNow,
    });

    await expect(
      storeAttestation({
        slsaProvenance: provenance,
        cosignSignature: signature,
        repository: buildInfo.repository,
        commit: buildInfo.commit,
        buildId: buildInfo.buildId,
        outputPath: '/tmp',
        store: {
          mode: 'opa',
          registryUrl: 'https://opa.example.com',
          registryToken: 'bad',
        },
        fetchImpl,
        now: fixedNow,
      })
    ).rejects.toThrow(/401/);
  });
});
