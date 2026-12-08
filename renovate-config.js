// Self-hosted Renovate config, read by .github/workflows/renovate.yml. Dependency policy (release age, grouping,
// auto-merge) comes from the shared preset. Only what this repository needs on top of it goes here.
//
// ESM, because the root package.json is "type": "module", so Node, ESLint and TypeScript read it as ESM here. In CI the
// Renovate action mounts it at /github-action/renovate-config.js, outside this package, and Renovate's import() loads it
// as ESM there because Node detects the `export` syntax.
export default {
  extends: ['github>OctopusDeploy/team-bmbb-renovate-config:github-action.json5'],

  // The preset rebuilds dist/ after each npm update with `npm ci --ignore-scripts && npm run build`. The root build
  // script runs every workspace's build, so one Renovate PR rebuilds every package's dist/index.js, which the preset's
  // `**/index.js` file filter commits. Presets can't allow commands, so allow exactly that one here.
  allowShellExecutorForPostUpgradeCommands: true,
  allowedCommands: ['^npm ci --ignore-scripts && npm run build$'],

  packageRules: [
    {
      // `engines.node` is the minimum Node.js version for working here, not a dependency. The preset pins every
      // version, which would turn `>=24` into the latest Node.js release. Only update it when the range stops
      // matching new releases.
      matchDepTypes: ['engines'],
      rangeStrategy: 'replace',
    },
    {
      // Renovate doesn't track the Node.js version here: .nvmrc, `--target=node24` and `runs: using:` aren't
      // dependencies it updates. So the preset's Node.js major group would only move @types/node, to types for a
      // runtime the actions don't use. Move Node.js majors by hand, @types/node with them.
      matchPackageNames: ['@types/node'],
      matchUpdateTypes: ['major'],
      enabled: false,
    },
  ],
};
