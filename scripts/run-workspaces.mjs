// Runs an npm script in every workspace that defines it:
//
//   node scripts/run-workspaces.mjs <script>
//
// This is `npm run <script> --workspaces --if-present`, except that it succeeds
// when there are no workspaces yet. npm fails with "No workspaces found!" then.

import { spawnSync } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const script = process.argv[2];
if (!script) {
  console.error('Usage: node scripts/run-workspaces.mjs <script>');
  process.exit(2);
}

const root = join(import.meta.dirname, '..');
/** @type {{ workspaces: string[] }} */
const { workspaces } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const hasWorkspaces = workspaces.some((pattern) => globSync(`${pattern}/package.json`, { cwd: root }).length > 0);

if (!hasWorkspaces) {
  console.log(`No workspaces found, skipping "${script}".`);
  process.exit(0);
}

const result = spawnSync('npm', ['run', script, '--workspaces', '--if-present'], {
  cwd: root,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
process.exit(result.status ?? 1);
