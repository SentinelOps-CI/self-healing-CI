/**
 * Parse `owner/repo` from a GitHub URL or shorthand.
 */
export function parseGitHubRepository(repository: string): {
  owner: string;
  repo: string;
} {
  const trimmed = repository.trim().replace(/\.git$/i, '');

  const shorthand = trimmed.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (shorthand) {
    return { owner: shorthand[1]!, repo: shorthand[2]! };
  }

  const urlMatch = trimmed.match(
    /(?:github\.com[:/]|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/i
  );
  if (urlMatch) {
    return { owner: urlMatch[1]!, repo: urlMatch[2]! };
  }

  throw new Error(
    `Cannot parse GitHub owner/repo from repository: ${repository.slice(0, 80)}`
  );
}
