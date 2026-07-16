import {
  IN_TOTO_STATEMENT_TYPE,
  SLSA_PROVENANCE_PREDICATE_TYPE,
  type BuildInfo,
  type ResourceDescriptor,
  type SLSAProvenance,
  type SLSASubject,
} from './types';

const TYPE_URI_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export interface GenerateSLSAOptions {
  buildInfo: BuildInfo;
  builderId: string;
  now?: () => Date;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isDigestMap(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  return Object.values(value as Record<string, unknown>).every(
    v => typeof v === 'string' && v.length > 0
  );
}

function isResourceDescriptor(value: unknown): value is ResourceDescriptor {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const rd = value as ResourceDescriptor;
  return isNonEmptyString(rd.uri) && isDigestMap(rd.digest);
}

function subjectsFromArtifacts(
  artifacts: BuildInfo['artifacts']
): SLSASubject[] {
  return artifacts.map(a => ({
    name: a.uri,
    digest: { ...a.digest },
  }));
}

/**
 * Build a schema-conformant SLSA v1 provenance statement.
 */
export function generateSLSAProvenance(
  options: GenerateSLSAOptions
): SLSAProvenance {
  const { buildInfo, builderId } = options;
  const clock = options.now ?? (() => new Date());
  const started = clock();
  const finished = clock();

  if (!isNonEmptyString(builderId) || !TYPE_URI_RE.test(builderId)) {
    throw new Error(
      'SLSA builder.id must be a non-empty TypeURI (e.g. https://...)'
    );
  }
  if (
    !isNonEmptyString(buildInfo.buildType) ||
    !TYPE_URI_RE.test(buildInfo.buildType)
  ) {
    throw new Error('SLSA buildType must be a non-empty TypeURI');
  }
  if (!buildInfo.artifacts.length) {
    throw new Error('SLSA subject requires at least one artifact');
  }
  for (const artifact of buildInfo.artifacts) {
    if (!isNonEmptyString(artifact.uri) || !isDigestMap(artifact.digest)) {
      throw new Error('Each artifact must have a uri and non-empty digest map');
    }
  }

  const provenance: SLSAProvenance = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: subjectsFromArtifacts(buildInfo.artifacts),
    predicateType: SLSA_PROVENANCE_PREDICATE_TYPE,
    predicate: {
      buildDefinition: {
        buildType: buildInfo.buildType,
        externalParameters: { ...buildInfo.externalParameters },
        internalParameters: { ...buildInfo.internalParameters },
        resolvedDependencies: buildInfo.dependencies.map(d => ({
          uri: d.uri,
          digest: { ...d.digest },
        })),
      },
      runDetails: {
        builder: {
          id: builderId,
        },
        metadata: {
          invocationId: buildInfo.buildId,
          startedOn: started.toISOString(),
          finishedOn: finished.toISOString(),
        },
        byproducts: buildInfo.byproducts.map(b => ({
          uri: b.uri,
          digest: { ...b.digest },
        })),
      },
    },
  };

  const schemaErrors = validateSLSASchema(provenance);
  if (schemaErrors.length > 0) {
    throw new Error(
      `Generated SLSA provenance failed schema checks: ${schemaErrors.join('; ')}`
    );
  }

  return provenance;
}

/**
 * Validate SLSA v1 / in-toto Statement shape. Returns human-readable errors.
 */
export function validateSLSASchema(provenance: unknown): string[] {
  const errors: string[] = [];

  if (!provenance || typeof provenance !== 'object') {
    return ['provenance must be an object'];
  }

  const p = provenance as Partial<SLSAProvenance>;

  if (p._type !== IN_TOTO_STATEMENT_TYPE) {
    errors.push(`_type must be ${IN_TOTO_STATEMENT_TYPE}`);
  }
  if (p.predicateType !== SLSA_PROVENANCE_PREDICATE_TYPE) {
    errors.push(`predicateType must be ${SLSA_PROVENANCE_PREDICATE_TYPE}`);
  }
  if (!Array.isArray(p.subject) || p.subject.length === 0) {
    errors.push('subject must be a non-empty array');
  } else {
    p.subject.forEach((s, i) => {
      if (!isNonEmptyString(s?.name)) {
        errors.push(`subject[${i}].name is required`);
      }
      if (!isDigestMap(s?.digest)) {
        errors.push(`subject[${i}].digest must be a non-empty string map`);
      }
    });
  }

  const predicate = p.predicate;
  if (!predicate || typeof predicate !== 'object') {
    errors.push('predicate is required');
    return errors;
  }

  const bd = predicate.buildDefinition;
  if (!bd || typeof bd !== 'object') {
    errors.push('predicate.buildDefinition is required');
  } else {
    if (!isNonEmptyString(bd.buildType) || !TYPE_URI_RE.test(bd.buildType)) {
      errors.push('predicate.buildDefinition.buildType must be a TypeURI');
    }
    if (
      !bd.externalParameters ||
      typeof bd.externalParameters !== 'object' ||
      Array.isArray(bd.externalParameters)
    ) {
      errors.push(
        'predicate.buildDefinition.externalParameters must be an object'
      );
    }
    if (bd.resolvedDependencies !== undefined) {
      if (!Array.isArray(bd.resolvedDependencies)) {
        errors.push(
          'predicate.buildDefinition.resolvedDependencies must be an array'
        );
      } else {
        bd.resolvedDependencies.forEach((d, i) => {
          if (!isResourceDescriptor(d)) {
            errors.push(
              `predicate.buildDefinition.resolvedDependencies[${i}] is invalid`
            );
          }
        });
      }
    }
  }

  const rd = predicate.runDetails;
  if (!rd || typeof rd !== 'object') {
    errors.push('predicate.runDetails is required');
  } else {
    if (!rd.builder || !isNonEmptyString(rd.builder.id)) {
      errors.push('predicate.runDetails.builder.id is required');
    } else if (!TYPE_URI_RE.test(rd.builder.id)) {
      errors.push('predicate.runDetails.builder.id must be a TypeURI');
    }
    const meta = rd.metadata;
    if (meta) {
      if (
        meta.startedOn !== undefined &&
        !ISO_TIMESTAMP_RE.test(meta.startedOn)
      ) {
        errors.push('predicate.runDetails.metadata.startedOn must be ISO-8601');
      }
      if (
        meta.finishedOn !== undefined &&
        !ISO_TIMESTAMP_RE.test(meta.finishedOn)
      ) {
        errors.push(
          'predicate.runDetails.metadata.finishedOn must be ISO-8601'
        );
      }
      if (
        meta.startedOn &&
        meta.finishedOn &&
        new Date(meta.startedOn).getTime() > new Date(meta.finishedOn).getTime()
      ) {
        errors.push('startedOn must not be after finishedOn');
      }
    }
    if (rd.byproducts !== undefined) {
      if (!Array.isArray(rd.byproducts)) {
        errors.push('predicate.runDetails.byproducts must be an array');
      } else {
        rd.byproducts.forEach((b, i) => {
          if (!isResourceDescriptor(b)) {
            errors.push(`predicate.runDetails.byproducts[${i}] is invalid`);
          }
        });
      }
    }
  }

  return errors;
}

/**
 * Semantic checks against expected builder / build id (beyond schema).
 */
export function verifySLSAProvenanceSemantics(
  provenance: SLSAProvenance,
  expected: { builderId: string; buildId: string; now?: Date }
): boolean {
  const schemaErrors = validateSLSASchema(provenance);
  if (schemaErrors.length > 0) {
    return false;
  }

  if (provenance.predicate.runDetails.builder.id !== expected.builderId) {
    return false;
  }

  const invocationId = provenance.predicate.runDetails.metadata?.invocationId;
  if (invocationId !== expected.buildId) {
    return false;
  }

  const startedOn = provenance.predicate.runDetails.metadata?.startedOn;
  const finishedOn = provenance.predicate.runDetails.metadata?.finishedOn;
  if (!startedOn || !finishedOn) {
    return false;
  }

  const started = new Date(startedOn);
  const finished = new Date(finishedOn);
  const now = expected.now ?? new Date();

  if (
    Number.isNaN(started.getTime()) ||
    Number.isNaN(finished.getTime()) ||
    started > now ||
    finished > now ||
    started > finished
  ) {
    return false;
  }

  return true;
}
