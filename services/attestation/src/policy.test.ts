import { describe, expect, it } from '@jest/globals';
import {
  defaultAttestationPolicy,
  evaluatePolicyRule,
  verifyPolicyCompliance,
} from './policy';
import { generateSLSAProvenance } from './slsa';
import type { BuildInfo, PolicyRule } from './types';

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

describe('policy verification', () => {
  it('passes the default policy for schema-valid provenance', () => {
    const provenance = generateSLSAProvenance({
      buildInfo,
      builderId: 'https://github.com/acme/builder',
      now: fixedNow,
    });
    const policy = defaultAttestationPolicy(fixedNow().toISOString());
    const result = verifyPolicyCompliance(provenance, policy);
    expect(result.ok).toBe(true);
    expect(result.failures).toEqual([]);
  });

  it('fails require rules that do not match', () => {
    const provenance = generateSLSAProvenance({
      buildInfo,
      builderId: 'https://github.com/acme/builder',
      now: fixedNow,
    });

    const rule: PolicyRule = {
      name: 'require-github-builder',
      type: 'require',
      conditions: [
        {
          field: 'predicate.runDetails.builder.id',
          operator: 'contains',
          value: 'gitlab.com',
        },
      ],
      message: 'Must use GitLab builder',
    };

    expect(evaluatePolicyRule(rule, provenance)).toBe(false);
    expect(
      verifyPolicyCompliance(provenance, {
        version: '1',
        rules: [rule],
        metadata: {
          name: 't',
          description: 't',
          version: '1',
          createdBy: 'test',
          createdAt: fixedNow().toISOString(),
        },
      }).ok
    ).toBe(false);
  });

  it('supports equals, regex, and in operators', () => {
    const provenance = generateSLSAProvenance({
      buildInfo,
      builderId: 'https://github.com/acme/builder',
      now: fixedNow,
    });

    expect(
      evaluatePolicyRule(
        {
          name: 'eq',
          type: 'require',
          conditions: [
            {
              field: 'predicate.buildDefinition.buildType',
              operator: 'equals',
              value: 'https://slsa.dev/buildTypes/v1',
            },
          ],
          message: 'eq',
        },
        provenance
      )
    ).toBe(true);

    expect(
      evaluatePolicyRule(
        {
          name: 're',
          type: 'require',
          conditions: [
            {
              field: 'predicate.runDetails.builder.id',
              operator: 'regex',
              value: '^https://github\\.com/',
            },
          ],
          message: 're',
        },
        provenance
      )
    ).toBe(true);

    expect(
      evaluatePolicyRule(
        {
          name: 'in',
          type: 'require',
          conditions: [
            {
              field: 'predicate.runDetails.metadata.invocationId',
              operator: 'in',
              value: ['build-42', 'other'],
            },
          ],
          message: 'in',
        },
        provenance
      )
    ).toBe(true);
  });

  it('deny rules fail when the condition matches', () => {
    const provenance = generateSLSAProvenance({
      buildInfo,
      builderId: 'https://evil.example/builder',
      now: fixedNow,
    });

    const result = verifyPolicyCompliance(provenance, {
      version: '1',
      rules: [
        {
          name: 'deny-evil',
          type: 'deny',
          conditions: [
            {
              field: 'predicate.runDetails.builder.id',
              operator: 'contains',
              value: 'evil.example',
            },
          ],
          message: 'Evil builders denied',
        },
      ],
      metadata: {
        name: 't',
        description: 't',
        version: '1',
        createdBy: 'test',
        createdAt: fixedNow().toISOString(),
      },
    });

    expect(result.ok).toBe(false);
    expect(result.failures[0]).toMatch(/denied/);
  });
});
