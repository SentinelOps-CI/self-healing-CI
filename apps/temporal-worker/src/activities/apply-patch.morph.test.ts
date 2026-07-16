import { describe, expect, it } from '@jest/globals';
import { mapMorphApplyResult } from './morph-tip.js';

describe('mapMorphApplyResult', () => {
  const healingBranch = 'self-healing-ci/9-abcdef0';

  it('returns coherent { branch, headSha } preferring Morph headSha', () => {
    const mapped = mapMorphApplyResult(
      {
        success: true,
        headSha: 'morph-tip-sha',
        patchSha: 'legacy-patch-id',
        branch: 'self-healing-ci/9-abcdef0',
        filesChanged: ['a.ts'],
      },
      healingBranch
    );

    expect(mapped).toEqual({
      success: true,
      branch: 'self-healing-ci/9-abcdef0',
      headSha: 'morph-tip-sha',
      patchSha: 'morph-tip-sha',
      filesChanged: ['a.ts'],
    });
  });

  it('falls back to patchSha when headSha omitted', () => {
    const mapped = mapMorphApplyResult(
      { success: true, patchSha: 'only-patch-sha' },
      healingBranch
    );
    expect(mapped.success).toBe(true);
    expect(mapped.headSha).toBe('only-patch-sha');
    expect(mapped.branch).toBe(healingBranch);
  });

  it('fails closed when tip SHA is missing', () => {
    const mapped = mapMorphApplyResult({ success: true }, healingBranch);
    expect(mapped.success).toBe(false);
    expect(mapped.error).toMatch(/missing headSha/i);
    expect(mapped.headSha).toBeUndefined();
  });

  it('propagates Morph failure errors', () => {
    const mapped = mapMorphApplyResult(
      { success: false, error: 'compile failed' },
      healingBranch
    );
    expect(mapped).toEqual({ success: false, error: 'compile failed' });
  });
});
