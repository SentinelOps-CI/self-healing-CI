import fs from 'fs-extra';
import type { AttestationPolicy, PolicyRule, SLSAProvenance } from './types';

export function defaultAttestationPolicy(createdAt: string): AttestationPolicy {
  return {
    version: '1.0.0',
    rules: [
      {
        name: 'require-build-type-uri',
        type: 'require',
        conditions: [
          {
            field: 'predicate.buildDefinition.buildType',
            operator: 'regex',
            value: '^[a-zA-Z][a-zA-Z0-9+.-]*:',
          },
        ],
        message: 'Build must declare a TypeURI buildType',
      },
      {
        name: 'require-authenticated-builder',
        type: 'require',
        conditions: [
          {
            field: 'predicate.runDetails.builder.id',
            operator: 'contains',
            value: '://',
          },
        ],
        message: 'Build must use an authenticated builder TypeURI',
      },
    ],
    metadata: {
      name: 'Default Attestation Policy',
      description: 'Default policy for supply chain attestation',
      version: '1.0.0',
      createdBy: 'self-healing-ci',
      createdAt,
    },
  };
}

export async function loadAttestationPolicy(
  policyPath: string,
  now: () => Date = () => new Date()
): Promise<AttestationPolicy> {
  if (!(await fs.pathExists(policyPath))) {
    return defaultAttestationPolicy(now().toISOString());
  }
  return (await fs.readJson(policyPath)) as AttestationPolicy;
}

export function getFieldValue(
  provenance: SLSAProvenance,
  field: string
): unknown {
  const parts = field.split('.');
  let value: unknown = provenance;

  for (const part of parts) {
    if (value && typeof value === 'object' && part in (value as object)) {
      value = (value as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }

  return value;
}

export function evaluatePolicyRule(
  rule: PolicyRule,
  provenance: SLSAProvenance
): boolean {
  for (const condition of rule.conditions) {
    const value = getFieldValue(provenance, condition.field);

    switch (condition.operator) {
      case 'equals':
        if (value !== condition.value) {
          return false;
        }
        break;
      case 'contains':
        if (!String(value).includes(String(condition.value))) {
          return false;
        }
        break;
      case 'regex': {
        const regex = new RegExp(String(condition.value));
        if (!regex.test(String(value))) {
          return false;
        }
        break;
      }
      case 'in':
        if (
          !Array.isArray(condition.value) ||
          !condition.value.includes(value)
        ) {
          return false;
        }
        break;
      default:
        return false;
    }
  }

  return true;
}

/**
 * Returns whether all require/deny rules pass, plus failing rule messages.
 */
export function verifyPolicyCompliance(
  provenance: SLSAProvenance,
  policy: AttestationPolicy
): { ok: boolean; failures: string[] } {
  const failures: string[] = [];

  for (const rule of policy.rules) {
    const matched = evaluatePolicyRule(rule, provenance);

    if (rule.type === 'require' && !matched) {
      failures.push(`Policy rule '${rule.name}' failed: ${rule.message}`);
    }
    if (rule.type === 'deny' && matched) {
      failures.push(`Policy rule '${rule.name}' denied: ${rule.message}`);
    }
    if (rule.type === 'allow' && !matched) {
      failures.push(`Policy rule '${rule.name}' not allowed: ${rule.message}`);
    }
  }

  return { ok: failures.length === 0, failures };
}
