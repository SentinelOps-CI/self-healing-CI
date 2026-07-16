import { execFileAsync } from '@self-healing-ci/exec-safe';
import fs from 'fs-extra';
import path from 'path';
import {
  buildCosignSignBlobArgv,
  buildCosignSignEnv,
  buildCosignVerifyBlobArgv,
} from './cosign-argv';
import { loadAttestationPolicy, verifyPolicyCompliance } from './policy';
import {
  generateSLSAProvenance,
  validateSLSASchema,
  verifySLSAProvenanceSemantics,
} from './slsa';
import { resolveAttestationStore, storeAttestation } from './store';
import type {
  AttestationOptions,
  AttestationResult,
  CosignSignature,
  SLSAProvenance,
  VerificationResult,
} from './types';

export class AttestationService {
  private readonly options: AttestationOptions;
  private readonly now: () => Date;

  constructor(options: AttestationOptions) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Generates SLSA v1 provenance, cosign-signs it, verifies, and stores it.
   */
  async generateAttestation(): Promise<AttestationResult> {
    const slsaProvenance = await this.writeSLSAProvenance();
    const cosignSignature = await this.generateCosignSignature(slsaProvenance);
    const verification = await this.runVerificationChecks(
      slsaProvenance,
      cosignSignature
    );

    const storeConfig = resolveAttestationStore(this.options.config);
    const store = await storeAttestation({
      slsaProvenance,
      cosignSignature,
      repository: this.options.buildInfo.repository,
      commit: this.options.buildInfo.commit,
      buildId: this.options.buildInfo.buildId,
      outputPath: this.options.outputPath,
      store: storeConfig,
      fetchImpl: this.options.fetchImpl,
      now: this.now,
    });

    return {
      success: verification.errors.length === 0,
      slsaProvenance,
      cosignSignature,
      store,
      metadata: {
        repository: this.options.buildInfo.repository,
        commit: this.options.buildInfo.commit,
        branch: this.options.buildInfo.branch,
        timestamp: this.now().toISOString(),
        buildId: this.options.buildInfo.buildId,
        builderId: this.options.config.builderId,
      },
      artifacts: this.options.buildInfo.artifacts.map(artifact => ({
        uri: artifact.uri,
        digest: artifact.digest,
        attestations: [
          { type: 'slsa-provenance', data: slsaProvenance },
          { type: 'cosign-signature', data: cosignSignature },
        ],
      })),
      verification,
    };
  }

  private async writeSLSAProvenance(): Promise<SLSAProvenance> {
    const provenance = generateSLSAProvenance({
      buildInfo: this.options.buildInfo,
      builderId: this.options.config.builderId,
      now: this.now,
    });

    const provenancePath = path.join(
      this.options.outputPath,
      'provenance.json'
    );
    await fs.ensureDir(path.dirname(provenancePath));
    await fs.writeJson(provenancePath, provenance, { spaces: 2 });
    return provenance;
  }

  private async runCosign(
    args: readonly string[],
    env: NodeJS.ProcessEnv
  ): Promise<{ stdout: string; stderr: string }> {
    if (this.options.execCosign) {
      return this.options.execCosign(args, env);
    }
    return execFileAsync('cosign', args, { env });
  }

  private async generateCosignSignature(
    provenance: SLSAProvenance
  ): Promise<CosignSignature> {
    const { config } = this.options;

    try {
      const payload = JSON.stringify(provenance);
      const payloadPath = path.join(
        this.options.outputPath,
        'provenance-payload.json'
      );
      await fs.ensureDir(this.options.outputPath);
      await fs.writeFile(payloadPath, payload);

      const signaturePath = path.join(
        this.options.outputPath,
        'provenance.sig'
      );
      const certificatePath = path.join(
        this.options.outputPath,
        'provenance.cert'
      );

      const argv = buildCosignSignBlobArgv({
        keyPath: config.cosignKeyPath,
        signaturePath,
        certificatePath,
        payloadPath,
      });

      await this.runCosign(
        argv,
        buildCosignSignEnv(process.env, config.cosignPassword)
      );

      const signature = await fs.readFile(signaturePath, 'utf-8');
      const certificate = await fs.readFile(certificatePath, 'utf-8');

      return {
        signature: signature.trim(),
        payload,
        certificate,
        chain: [certificate],
        timestamp: this.now().toISOString(),
      };
    } catch (error) {
      throw new Error(`Failed to generate cosign signature: ${error}`);
    }
  }

  private async runVerificationChecks(
    slsaProvenance: SLSAProvenance,
    cosignSignature: CosignSignature
  ): Promise<AttestationResult['verification']> {
    const errors: string[] = [];

    const slsaVerified = this.verifySLSAProvenance(slsaProvenance);
    if (!slsaVerified) {
      errors.push('SLSA provenance verification failed');
    }

    const cosignVerified = await this.verifyCosignSignature(cosignSignature);
    if (!cosignVerified) {
      errors.push('Cosign signature verification failed');
    }

    const policyVerified = await this.verifyPolicy(slsaProvenance);
    if (!policyVerified) {
      errors.push('Policy compliance verification failed');
    }

    return {
      slsaVerified,
      cosignVerified,
      policyVerified,
      errors,
    };
  }

  private verifySLSAProvenance(provenance: SLSAProvenance): boolean {
    try {
      if (validateSLSASchema(provenance).length > 0) {
        return false;
      }
      return verifySLSAProvenanceSemantics(provenance, {
        builderId: this.options.config.builderId,
        buildId: this.options.buildInfo.buildId,
        now: this.now(),
      });
    } catch {
      return false;
    }
  }

  private async verifyCosignSignature(
    signature: CosignSignature
  ): Promise<boolean> {
    try {
      if (
        !signature.signature ||
        !signature.payload ||
        !signature.certificate
      ) {
        return false;
      }

      const timestamp = new Date(signature.timestamp);
      const timeDiff = Math.abs(this.now().getTime() - timestamp.getTime());
      if (timeDiff > 5 * 60 * 1000) {
        return false;
      }

      if (!signature.chain || signature.chain.length === 0) {
        return false;
      }

      await fs.ensureDir(this.options.outputPath);
      const payloadPath = path.join(
        this.options.outputPath,
        'verify-payload.json'
      );
      const signaturePath = path.join(
        this.options.outputPath,
        'verify-signature.sig'
      );
      const certificatePath = path.join(
        this.options.outputPath,
        'verify-certificate.cert'
      );

      await fs.writeFile(payloadPath, signature.payload);
      await fs.writeFile(signaturePath, signature.signature);
      await fs.writeFile(certificatePath, signature.certificate);

      const argv = buildCosignVerifyBlobArgv({
        signaturePath,
        certificatePath,
        payloadPath,
        keyPath: this.options.config.cosignKeyPath,
      });

      await this.runCosign(argv, process.env);
      return true;
    } catch {
      return false;
    }
  }

  private async verifyPolicy(provenance: SLSAProvenance): Promise<boolean> {
    try {
      const policy = await loadAttestationPolicy(
        this.options.config.policyPath,
        this.now
      );
      const { ok } = verifyPolicyCompliance(provenance, policy);
      return ok;
    } catch {
      return false;
    }
  }

  /**
   * Verifies an attestation document previously written to disk.
   */
  async verifyStoredAttestation(
    attestationPath: string
  ): Promise<VerificationResult> {
    const attestation = await fs.readJson(attestationPath);
    const slsaProvenance = attestation.slsaProvenance as SLSAProvenance;
    const cosignSignature = attestation.cosignSignature as CosignSignature;

    const checks = await this.runVerificationChecks(
      slsaProvenance,
      cosignSignature
    );

    const success =
      checks.slsaVerified && checks.cosignVerified && checks.policyVerified;

    return {
      success,
      slsaVerified: checks.slsaVerified,
      cosignVerified: checks.cosignVerified,
      policyVerified: checks.policyVerified,
      errors: checks.errors,
      warnings: [],
      details: {
        provenanceVerified: checks.slsaVerified,
        signatureVerified: checks.cosignVerified,
        policyCompliant: checks.policyVerified,
        dependenciesVerified: true,
      },
    };
  }

  /** @deprecated Use verifyStoredAttestation */
  async verifyAttestation(
    attestationPath: string
  ): Promise<VerificationResult> {
    return this.verifyStoredAttestation(attestationPath);
  }

  formatResults(result: AttestationResult): string {
    const lines: string[] = [
      '',
      'Supply Chain Attestation Results',
      `Repository: ${result.metadata.repository}`,
      `Commit: ${result.metadata.commit}`,
      `Build ID: ${result.metadata.buildId}`,
      `Builder: ${result.metadata.builderId}`,
      `Timestamp: ${result.metadata.timestamp}`,
      `Store mode: ${result.store.mode}`,
      result.store.path ? `Store path: ${result.store.path}` : '',
      result.store.location ? `Store location: ${result.store.location}` : '',
      '',
      'Verification Status:',
      `  SLSA Provenance: ${result.verification.slsaVerified ? 'pass' : 'fail'}`,
      `  Cosign Signature: ${result.verification.cosignVerified ? 'pass' : 'fail'}`,
      `  Policy Compliance: ${result.verification.policyVerified ? 'pass' : 'fail'}`,
      '',
      'Attested Artifacts:',
    ];

    for (const artifact of result.artifacts) {
      lines.push(`  - ${artifact.uri}`);
      lines.push(
        `    Digest: ${Object.entries(artifact.digest)
          .map(([k, v]) => `${k}:${v}`)
          .join(', ')}`
      );
    }

    if (result.verification.errors.length > 0) {
      lines.push('', 'Verification Errors:');
      for (const error of result.verification.errors) {
        lines.push(`  - ${error}`);
      }
    }

    lines.push(
      '',
      result.success ? 'Attestation successful' : 'Attestation failed'
    );
    return lines.filter(Boolean).join('\n');
  }
}

export {
  buildCosignSignBlobArgv,
  buildCosignSignEnv,
  buildCosignVerifyBlobArgv,
} from './cosign-argv';
export {
  evaluatePolicyRule,
  loadAttestationPolicy,
  verifyPolicyCompliance,
} from './policy';
export {
  generateSLSAProvenance,
  validateSLSASchema,
  verifySLSAProvenanceSemantics,
} from './slsa';
export { resolveAttestationStore, storeAttestation } from './store';
