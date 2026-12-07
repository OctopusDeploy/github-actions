# github-actions

Source monorepo for Octopus Deploy's GitHub Actions

## Development

Requires Node.js 24 (`.nvmrc`). Run `npm install` at the root. It installs every package's dependencies, and the shared devDependencies are hoisted to the root.

| Script                               | Does                                                                     |
| ------------------------------------ | ------------------------------------------------------------------------ |
| `npm run all`                        | Format check, typecheck, lint, test and build, for the root and packages |
| `npm run all:fix`                    | Formats and fixes lint issues                                            |
| `npm run build`                      | Bundles each package's `dist/index.js`                                   |
| `npm run typecheck`                  | Typechecks with `tsc --noEmit`                                           |
| `npm run lint:check`, `lint:fix`     | Runs ESLint                                                              |
| `npm run format:check`, `format:fix` | Runs Prettier                                                            |
| `npm run test`                       | Runs Vitest                                                              |

Each root script runs the same script in every package that defines it (`--workspaces --if-present`). The lint and format scripts also check the files at the root. To run a script in one package, use `npm run <script> -w <package>`.

### Package scripts

Shared config lives at the root: `tsconfig.base.json`, `eslint.config.mjs`, `.prettierrc` and `vitest.shared.ts`. A package extends it and defines these scripts:

```json
{
  "type": "commonjs",
  "scripts": {
    "build": "esbuild src/index.ts --bundle --platform=node --target=node24 --format=cjs --outfile=dist/index.js",
    "typecheck": "tsc --noEmit",
    "lint:check": "eslint .",
    "lint:fix": "eslint . --fix",
    "format:check": "prettier --check . --ignore-path ../../.prettierignore --ignore-path ../../.gitignore",
    "format:fix": "prettier --write . --ignore-path ../../.prettierignore --ignore-path ../../.gitignore",
    "test": "vitest run"
  }
}
```

- `tsconfig.json` extends `../../tsconfig.base.json`.
- `vitest.config.mts` merges `../../vitest.shared.ts`. It is `.mts` because the package is CommonJS.
- Prettier only reads ignore files from the current directory, so the format scripts pass the root ones.
- Code bundled into `dist/` may only import the package's own `dependencies`. ESLint reports an import of a package that is only installed at the root, a phantom dependency. Tests and config files may use the root devDependencies.
