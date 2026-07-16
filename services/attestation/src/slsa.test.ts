import { describe, expect, it } from '@jest/globals';
import {
  generateSLSAProvenance,
  validateSLSASchema,
  verifySLSAProvenanceSemantics,
} from './slsa';
import {
  IN_TOTO_STATEMENT_TYPE,
  SLSA_PROVENANCE_PREDICATE_TYPE,
  type BuildInfo,
} from './types';

const fixedNow = () => new Date('2026-07-16T10:00:00.000Z');

function sampleBuildInfo(overrides: Partial<BuildInfo> = {}): BuildInfo {
  return {
    repository: 'https://github.com/acme/app',
    commit: 'abc1234',
    branch: 'main',
    buildId: 'build-42',
    buildType: 'https://slsa.dev/buildTypes/v1',
    externalParameters: { ref: 'refs/heads/main' },
    internalParameters: { runner: 'ubuntu' },
    dependencies: [
      {
        uri: 'git+https://github.com/acme/app@abc1234',
        digest: { sha1: 'abc1234' },
      },
    ],
    artifacts: [
      {
        uri: 'pkg:github/acme/app@abc1234',
        digest: { sha256: 'deadbeef' },
      },
    ],
    byproducts: [],
    ...overrides,
  };
}

describe('generateSLSAProvenance / validateSLSASchema', () => {
  it('emits an in-toto Statement with SLSA v1 predicate', () => {
    const provenance = generateSLSAProvenance({
      buildInfo: sampleBuildInfo(),
      builderId: 'https://github.com/acme/builder',
      now: fixedNow,
    });

    expect(provenance._type).toBe(IN_TOTO_STATEMENT_TYPE);
    expect(provenance.predicateType).toBe(SLSA_PROVENANCE_PREDICATE_TYPE);
    expect(provenance.subject).toEqual([
      { name: 'pkg:github/acme/app@abc1234', digest: { sha256: 'deadbeef' } },
    ]);
    expect(provenance.predicate.buildDefinition.buildType).toBe(
      'https://slsa.dev/buildTypes/v1'
    );
    expect(provenance.predicate.runDetails.builder.id).toBe(
      'https://github.com/acme/builder'
    );
    expect(validateSLSASchema(provenance)).toEqual([]);
  });

  it('rejects missing artifacts / invalid builder TypeURI', () => {
    expect(() =>
      generateSLSAProvenance({
        buildInfo: sampleBuildInfo({ artifacts: [] }),
        builderId: 'https://github.com/acme/builder',
      })
    ).toThrow(/subject|artifact/i);

    expect(() =>
      generateSLSAProvenance({
        buildInfo: sampleBuildInfo(),
        builderId: 'not-a-uri',
      })
    ).toThrow(/TypeURI/);
  });

  it('flags schema violations', () => {
    const errors = validateSLSASchema({
      _type: 'wrong',
      subject: [],
      predicateType: 'wrong',
      predicate: {},
    });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some(e => e.includes('_type'))).toBe(true);
    expect(errors.some(e => e.includes('subject'))).toBe(true);
  });
});

describe('verifySLSAProvenanceSemantics', () => {
  it('accepts matching builder and build id', () => {
    const provenance = generateSLSAProvenance({
      buildInfo: sampleBuildInfo(),
      builderId: 'https://github.com/acme/builder',
      now: fixedNow,
    });

    expect(
      verifySLSAProvenanceSemantics(provenance, {
        builderId: 'https://github.com/acme/builder',
        buildId: 'build-42',
        now: fixedNow(),
      })
    ).toBe(true);
  });

  it('rejects mismatched builder or build id', () => {
    const provenance = generateSLSAProvenance({
      buildInfo: sampleBuildInfo(),
      builderId: 'https://github.com/acme/builder',
      now: fixedNow,
    });

    expect(
      verifySLSAProvenanceSemantics(provenance, {
        builderId: 'https://other.example/builder',
        buildId: 'build-42',
        now: fixedNow(),
      })
    ).toBe(false);

    expect(
      verifySLSAProvenanceSemantics(provenance, {
        builderId: 'https://github.com/acme/builder',
        buildId: 'other-build',
        now: fixedNow(),
      })
    ).toBe(false);
  });
});
