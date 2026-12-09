// Fails a pull request that changes a package's dist/ under a title that makes no release.
//
//   gh api --paginate repos/<owner>/<repo>/pulls/<number>/files --jq '.[] | .filename, .previous_filename // empty' \
//     | node scripts/check-dist-release-type.mjs --title "<pull request title>"
//
// Reads the changed files from stdin, one per line. conventional-commit-pr-title.yml runs it as part of
// `Validate PR title`.
//
// Consumers run each Action's committed dist/index.js, so a dist/ change ships with the package's next release
// whatever the title says. Pull requests are squash merged, so the title is the commit Release Please reads. A
// `chore:`, `ci:`, `docs:` or `test:` title makes no release and no changelog entry, so the change would go out
// unannounced, in whatever release came next.

import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

/**
 * Types that Release Please releases and lists in the changelog: its default visible changelog sections, since
 * release-please-config.json doesn't set changelog-sections. Any type with `!` is a breaking change, which releases.
 */
const RELEASING_TYPES = new Set(['feat', 'fix', 'perf', 'revert']);

/** Matches the type, optional scope and optional `!` of a Conventional Commits title. */
const TITLE_PATTERN = /^(?<type>[a-z]+)(?:\([^)]*\))?(?<breaking>!)?:/;

/** Matches a file in a package's dist/. */
const DIST_PATTERN = /^packages\/[^/]+\/dist\//;

/**
 * @param {string} title A pull request title.
 * @returns {boolean} Whether Release Please makes a release for a commit with this title.
 */
export function isReleasingTitle(title) {
  const match = TITLE_PATTERN.exec(title);
  if (!match?.groups) return false;
  return match.groups.breaking === '!' || RELEASING_TYPES.has(match.groups.type);
}

/**
 * @param {string[]} files Changed file paths, relative to the repository root.
 * @returns {string[]} The ones in a package's dist/.
 */
export function distFiles(files) {
  return files.filter((file) => DIST_PATTERN.test(file));
}

function main() {
  const { values } = parseArgs({ options: { title: { type: 'string' } } });
  if (values.title === undefined) {
    console.error('Usage: node scripts/check-dist-release-type.mjs --title <title> < changed-files');
    process.exit(2);
  }

  const changed = distFiles(readFileSync(0, 'utf8').split('\n').filter(Boolean));
  if (changed.length === 0 || isReleasingTitle(values.title)) {
    console.log(changed.length === 0 ? 'No dist/ changes.' : 'dist/ changes, with a releasing title.');
    return;
  }

  const packages = [...new Set(changed.map((file) => file.split('/')[1]))].map((name) => `\`${name}\``).join(', ');
  console.log(
    `::error title=dist/ changed under a non-releasing title::This pull request changes dist/ in ${packages}, ` +
      'which ships with the next release, but its title makes no release. Use a title that releases, such as ' +
      '`fix:` or `feat:`, so the change is released and in the changelog.',
  );
  process.exit(1);
}

if (import.meta.main) {
  main();
}
