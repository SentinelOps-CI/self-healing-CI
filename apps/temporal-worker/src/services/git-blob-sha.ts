import { createHash } from 'node:crypto';

/**
 * Git blob object SHA-1 used by the GitHub Contents API.
 */
export function gitBlobSha(content: string | Buffer): string {
  const buf =
    typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  return createHash('sha1')
    .update(`blob ${buf.length}\0`)
    .update(buf)
    .digest('hex');
}
