// Self-hosted Renovate config, read by .github/workflows/renovate.yml. Dependency policy (release age, grouping,
// auto-merge) comes from the shared preset. Only what this repository needs on top of it goes here.
//
// ESM, because the root package.json is "type": "module".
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
  ],
};
