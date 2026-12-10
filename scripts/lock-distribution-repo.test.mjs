// Checks lock-distribution-repo.sh only accepts the distribution repositories
// README.md lists, so the two can't drift apart.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const root = join(import.meta.dirname, '..');

/** The repository names in the README's Actions table, in order. */
function readmeRepos() {
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  const section = readme.split(/^## Actions$/m)[1]?.split(/^## /m)[0];
  assert.ok(section, 'README.md has no "## Actions" section');
  return [...section.matchAll(/^\| \[`([^`]+)`\]\(https:\/\/github\.com\/OctopusDeploy\/([^)]+)\)/gm)].map(
    ([, name, repo]) => {
      assert.equal(repo, name, `README.md links ${name} to OctopusDeploy/${repo}`);
      return name;
    },
  );
}

/** The names in the script's DISTRIBUTION_REPOS array, in order. */
function scriptRepos() {
  const script = readFileSync(join(root, 'scripts', 'lock-distribution-repo.sh'), 'utf8');
  const body = script.match(/^readonly DISTRIBUTION_REPOS=\(\n([\s\S]*?)^\)$/m)?.[1];
  assert.ok(body, 'lock-distribution-repo.sh has no DISTRIBUTION_REPOS array');
  return body
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

describe('lock-distribution-repo.sh', () => {
  it('lists exactly the distribution repositories in README.md', () => {
    const readme = readmeRepos();
    assert.ok(readme.length > 0, 'found no Actions in README.md');
    assert.deepEqual(scriptRepos(), readme);
  });
});
