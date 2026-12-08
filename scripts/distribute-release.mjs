// Works out what distribute-release.yml publishes for a monorepo release:
//
//   node scripts/distribute-release.mjs parse <tag> [<source>]
//   git tag --list | node scripts/distribute-release.mjs tags <version>
//
// `parse` checks that <tag> is <package>-vX.Y.Z, for a package Release Please
// releases, at the version in its package.json. <source> is the monorepo
// checked out at <tag>, by default this checkout. It prints the package,
// version and major, and in GitHub Actions writes them to $GITHUB_OUTPUT.
//
// `tags` reads the distribution repository's tags on stdin and prints whether
// the version is the repository's latest, whether it moves vX.Y and vX, and
// the release it follows. Only vX.Y.Z tags count, so the floating tags never
// decide anything. A version only moves a floating tag if it's the highest in
// that line, so a backport can't pull one backwards.

import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');

/**
 * @typedef {[number, number, number]} Version
 * @typedef {{ latest: boolean, moveMinor: boolean, moveMajor: boolean, previous: string | null }} TagPlan
 */

/**
 * @param {string} text X.Y.Z
 * @returns {Version | null}
 */
export function parseVersion(text) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/**
 * @param {Version} a
 * @param {Version} b
 */
export function compareVersions(a, b) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/**
 * @param {string} tag
 * @returns {{ package: string, version: string, major: number }}
 */
export function parseReleaseTag(tag) {
  const match = /^([a-z0-9][a-z0-9-]*)-v(\d+\.\d+\.\d+)$/.exec(tag);
  const version = match && parseVersion(match[2]);
  if (!match || !version) throw new Error(`${tag} isn't a release tag: expected <package>-vX.Y.Z.`);
  return { package: match[1], version: match[2], major: version[0] };
}

/**
 * @param {string} versionText the version being distributed, X.Y.Z
 * @param {string[]} tags the distribution repository's tags
 * @returns {TagPlan}
 */
export function planTags(versionText, tags) {
  const version = parseVersion(versionText);
  if (!version) throw new Error(`${versionText} isn't a version: expected X.Y.Z.`);

  const others = tags.flatMap((tag) => {
    const other = tag.startsWith('v') ? parseVersion(tag.slice(1)) : null;
    return other && compareVersions(other, version) !== 0 ? [other] : [];
  });
  const below = (/** @type {Version[]} */ versions) => versions.every((other) => compareVersions(other, version) < 0);
  const previous = others
    .filter((other) => compareVersions(other, version) < 0)
    .sort(compareVersions)
    .at(-1);

  return {
    latest: below(others),
    moveMinor: below(others.filter((other) => other[0] === version[0] && other[1] === version[1])),
    moveMajor: below(others.filter((other) => other[0] === version[0])),
    previous: previous ? `v${previous.join('.')}` : null,
  };
}

/**
 * Checks the tag is a release of a package Release Please releases, at the
 * version in that package's package.json.
 * @param {string} tag
 * @param {string} source the monorepo checked out at the tag
 */
function parse(tag, source) {
  const release = parseReleaseTag(tag);
  const path = `packages/${release.package}`;

  // A tag imported from an old repository points into its history, which has no config.
  const configPath = join(source, 'release-please-config.json');
  if (!existsSync(configPath))
    throw new Error(`${tag} has no release-please-config.json, so it isn't a monorepo release.`);
  /** @type {{ packages: Record<string, unknown> }} */
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  if (!Object.hasOwn(config.packages, path)) {
    throw new Error(`${path} isn't in release-please-config.json, so it isn't distributed.`);
  }
  if (!existsSync(join(source, path, 'action.yml'))) throw new Error(`${path} has no action.yml.`);

  /** @type {{ version?: string }} */
  const manifest = JSON.parse(readFileSync(join(source, path, 'package.json'), 'utf8'));
  if (manifest.version !== release.version) {
    throw new Error(`${tag} doesn't match ${path}/package.json, which has version ${manifest.version}.`);
  }

  output({ package: release.package, version: release.version, major: release.major });
}

/**
 * @param {string} version
 */
function tags(version) {
  const plan = planTags(
    version,
    readFileSync(0, 'utf8')
      .split('\n')
      .map((tag) => tag.trim())
      .filter(Boolean),
  );
  // Printed only: distribute-release.sh reads them and writes its own outputs.
  for (const [key, value] of Object.entries({
    latest: plan.latest,
    'move-minor': plan.moveMinor,
    'move-major': plan.moveMajor,
    previous: plan.previous ?? '',
  })) {
    console.log(`${key}=${value}`);
  }
}

/**
 * @param {Record<string, string | number>} values
 */
function output(values) {
  const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`);
  console.log(lines.join('\n'));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
}

if (import.meta.main) {
  const [command, arg, source = root] = process.argv.slice(2);
  try {
    if (command === 'parse' && arg) parse(arg, source);
    else if (command === 'tags' && arg) tags(arg);
    else {
      console.error('Usage: node scripts/distribute-release.mjs parse <tag> [<source>]');
      console.error('       git tag --list | node scripts/distribute-release.mjs tags <version>');
      process.exit(2);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
