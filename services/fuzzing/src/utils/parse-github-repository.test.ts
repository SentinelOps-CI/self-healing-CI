import { parseGitHubRepository } from '../utils/parse-github-repository';

describe('parseGitHubRepository', () => {
  it('parses owner/repo shorthand', () => {
    expect(parseGitHubRepository('acme/widget')).toEqual({
      owner: 'acme',
      repo: 'widget',
    });
  });

  it('parses https GitHub URLs', () => {
    expect(parseGitHubRepository('https://github.com/acme/widget.git')).toEqual(
      { owner: 'acme', repo: 'widget' }
    );
  });

  it('parses SSH GitHub URLs', () => {
    expect(parseGitHubRepository('git@github.com:acme/widget.git')).toEqual({
      owner: 'acme',
      repo: 'widget',
    });
  });

  it('rejects unparseable values', () => {
    expect(() => parseGitHubRepository('not-a-repo')).toThrow(/Cannot parse/);
  });
});
