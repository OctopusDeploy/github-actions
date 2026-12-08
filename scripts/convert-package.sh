#!/usr/bin/env bash
#
# Converts imported/<package>, as import-package.sh brought it in, into a
# working packages/<package>. Step 8 of the per-Action procedure in
# MAINTAINING.md, after the import is merged and formatted.
#
# Every tracked file is classified against an allowlist: moved, or deleted
# because the monorepo replaces it. A file no rule covers stops the run before
# anything changes: it means this repository differs from the ones the rules
# came from, and someone should decide what it is.
#
# Then it generates package.json, tsconfig.json and vitest.config.mts, hoists
# devDependencies to the root, keeps runtime dependency versions as they are,
# applies the mechanical test fixes, registers the package with Release Please,
# marks the README's own uses: lines for it, and builds dist/index.js. What it
# can't do goes in packages/<package>/TODO.md. The file-content work is in
# scripts/lib/convert-package.mjs.
#
# It commits, and never pushes. --dry-run does the same conversion in a
# throwaway worktree, without installing or building, prints what it did and
# the TODO file, and leaves this checkout as it was.

set -euo pipefail

readonly MONOREPO_NAME="github-actions"
readonly IMPORT_DIR="imported"
readonly PACKAGES_DIR="packages"
readonly RELEASE_PLEASE_CONFIG="release-please-config.json"
readonly RELEASE_PLEASE_MANIFEST=".release-please-manifest.json"

usage() {
  cat <<USAGE
Usage: scripts/convert-package.sh <package> [--dry-run]

  <package>  the directory under $IMPORT_DIR/ to convert, e.g. await-task-action
  --dry-run  convert in a throwaway worktree, without installing or building,
             and print the result. Changes nothing here.

Run it on a branch, with a clean working tree, after the import is merged and
formatted. Then do what packages/<package>/TODO.md lists and open a pull request
with a feat: title.
USAGE
}

# ---------------------------------------------------------------- output ----

if [ -t 1 ]; then
  readonly BOLD=$'\033[1m' RED=$'\033[31m' YELLOW=$'\033[33m' GREEN=$'\033[32m' RESET=$'\033[0m'
else
  readonly BOLD='' RED='' YELLOW='' GREEN='' RESET=''
fi

info() { printf '%s\n' "$*"; }
step() { printf '\n%s==>%s %s\n' "$BOLD" "$RESET" "$*"; }
ok() { printf '%s✓ %s%s\n' "$GREEN" "$*" "$RESET"; }
warn() { printf '%s!! %s%s\n' "$YELLOW" "$*" "$RESET" >&2; }
die() {
  printf '\n%sERROR: %s%s\n' "$RED" "$*" "$RESET" >&2
  exit 1
}
indent() { sed 's/^/    /'; }

# ------------------------------------------------------------ preflight -----

require_command() {
  command -v "$1" >/dev/null 2>&1 || die "$1 is required but not installed. $2"
}

# The files under a path in HEAD, which is what both a real run and a dry run
# convert. Files, not directories: an ignored leftover such as node_modules
# mustn't count.
head_files() {
  git -c core.quotePath=false ls-tree -r --name-only HEAD -- "$1"
}

# ---------------------------------------------------------------- rules -----

# Deleted: the monorepo supplies these at the root, or they belong to the
# toolchain it replaces (lint, format, Jest, tsc and ncc builds, Renovate).
readonly DELETE_FILES=(
  .eslintrc.json
  .gitattributes
  .gitignore
  .prettierignore
  .prettierrc
  .prettierrc.json
  CODEOWNERS
  CONTRIBUTING.md
  DEVELOPERS_GUIDE.md
  LICENCE
  LICENSE
  LICENSE.md
  eslint.config.mjs
  jest.config.js
  jest.tsconfig.json
  migration-guide.md
  package-lock.json
  package.json
  renovate-config.cjs
  renovate-config.js
  tsconfig.base.json
  tsconfig.eslint.json
  tsconfig.json
  tsconfig.test.json
)

# Deleted with everything in them. dist/ is the old ncc or esbuild output, and
# is rebuilt from source. .github/ holds the old workflows, which the monorepo's
# replace. assets/ holds the README image, which every README loads by URL.
readonly DELETE_DIRS=(
  .github
  .vscode
  assets
  dist
)

# Prints where a path in imported/<package> goes, relative to packages/<package>:
# "move <path>", "delete", or "unknown". Tests move under src/__tests__/, and
# *.spec.ts becomes *.test.ts, which is what vitest.shared.ts runs.
classify() {
  local path="$1" candidate
  case "$path" in
    action.yml | README.md | CHANGELOG.md)
      printf 'move %s\n' "$path"
      return
      ;;
    src/test-setup.ts)
      printf 'move src/__tests__/test-setup.ts\n'
      return
      ;;
    src/*.spec.ts)
      printf 'move %s.test.ts\n' "${path%.spec.ts}"
      return
      ;;
    src/*)
      printf 'move %s\n' "$path"
      return
      ;;
    __tests__/*.spec.ts)
      printf 'move src/%s.test.ts\n' "${path%.spec.ts}"
      return
      ;;
    __tests__/*)
      printf 'move src/%s\n' "$path"
      return
      ;;
  esac
  for candidate in "${DELETE_FILES[@]}"; do
    if [ "$path" = "$candidate" ]; then
      printf 'delete\n'
      return
    fi
  done
  for candidate in "${DELETE_DIRS[@]}"; do
    case "$path" in "$candidate"/*)
      printf 'delete\n'
      return
      ;;
    esac
  done
  printf 'unknown\n'
}

# ------------------------------------------------------------- cleanup ------

root=""
workdir=""
dry_tree=""
# Set once a real run starts changing the checkout, and cleared once it commits.
undo_target=""

on_exit() {
  local status=$?
  trap '' INT TERM HUP
  if [ "$status" -ne 0 ] && [ -n "$undo_target" ]; then
    warn "Nothing is committed. To undo the conversion, run:
    git reset --hard && git clean -fd -- $undo_target"
  fi
  if [ -n "$dry_tree" ]; then
    git -C "$root" worktree remove --force "$dry_tree" >/dev/null 2>&1 || true
    git -C "$root" worktree prune >/dev/null 2>&1 || true
  fi
  [ -z "$workdir" ] || rm -rf "$workdir"
  exit "$status"
}

# ---------------------------------------------------------------- main ------

main() {
  local package="" dry_run=false

  while [ $# -gt 0 ]; do
    case "$1" in
      -h | --help)
        usage
        exit 0
        ;;
      --dry-run) dry_run=true ;;
      -*)
        usage >&2
        die "Unknown option: $1"
        ;;
      *)
        [ -z "$package" ] || {
          usage >&2
          die "Unexpected argument: $1"
        }
        package="$1"
        ;;
    esac
    shift
  done

  [ -n "$package" ] || {
    usage >&2
    exit 1
  }
  [[ "$package" =~ ^[a-z0-9][a-z0-9-]*$ ]] || die "Package name must be lowercase letters, digits and hyphens, got: $package"

  trap on_exit EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP

  local lib
  lib="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/convert-package.mjs"

  step "Checking prerequisites"
  require_command git "Install git."
  require_command node "Install Node.js 24: see .nvmrc."
  require_command npm "Install Node.js 24: see .nvmrc."
  root=$(git rev-parse --show-toplevel 2>/dev/null) || die "Run this inside the monorepo."
  cd "$root"
  [ "$(node -p "require('./package.json').name" 2>/dev/null)" = "$MONOREPO_NAME" ] \
    || die "$root isn't the $MONOREPO_NAME monorepo."
  [ -f "$lib" ] || die "Can't find $lib."

  local source_dir="$IMPORT_DIR/$package" target_dir="$PACKAGES_DIR/$package"

  if $dry_run; then
    warn "Dry run: the conversion happens in a throwaway worktree. Nothing here changes."
    [ -z "$(git status --porcelain)" ] || warn "The working tree has changes. The dry run converts HEAD, without them."
  else
    [ -z "$(git status --porcelain)" ] || die "The working tree has changes. Commit or stash them first."
    local branch
    branch=$(git symbolic-ref --short -q HEAD) || die "HEAD is detached. Switch to a branch first, for example:
    git switch -c convert/$package"
    [ "$branch" != main ] || die "You're on main. Switch to a branch first, for example:
    git switch -c convert/$package"
    info "Branch:         $branch"
  fi

  [ -n "$(head_files "$source_dir")" ] || die "$source_dir has no committed files. Import it with import-package.sh, and merge the import, first."
  [ -z "$(head_files "$target_dir")" ] || die "$target_dir already exists. $package has already been converted."
  if [ ! -f "$RELEASE_PLEASE_CONFIG" ] || [ ! -f "$RELEASE_PLEASE_MANIFEST" ]; then
    $dry_run || die "$RELEASE_PLEASE_CONFIG or $RELEASE_PLEASE_MANIFEST doesn't exist, so the package can't be registered with Release Please. Add the Release Please config first."
    warn "$RELEASE_PLEASE_CONFIG or $RELEASE_PLEASE_MANIFEST doesn't exist. A real run stops here. The dry run carries on, and leaves registering the package in the TODO file."
  fi
  info "Package:        $package"
  info "From:           $source_dir"
  info "To:             $target_dir"

  # ------------------------------------------------------------ classify ----

  workdir=$(mktemp -d "${TMPDIR:-/tmp}/convert-$package.XXXXXX")
  local moves="$workdir/moves.tsv" deletes="$workdir/deletes.txt" notes="$workdir/notes.json"
  : >"$moves"
  : >"$deletes"

  local file relative verdict unknown="" move_count=0 delete_count=0
  while IFS= read -r file; do
    relative="${file#"$source_dir/"}"
    verdict=$(classify "$relative")
    case "$verdict" in
      move\ *)
        printf '%s\t%s\n' "$relative" "${verdict#move }" >>"$moves"
        move_count=$((move_count + 1))
        ;;
      delete)
        printf '%s\n' "$relative" >>"$deletes"
        delete_count=$((delete_count + 1))
        ;;
      *) unknown="$unknown$relative"$'\n' ;;
    esac
  done < <(head_files "$source_dir")

  step "Classifying $((move_count + delete_count)) files"
  [ -z "$unknown" ] || die "No rule covers these files:
$(printf '%s' "$unknown" | indent)
This repository differs from the ones the rules came from. Decide what each is, add a rule for it to classify() or DELETE_FILES, and run this again."
  # Every package's entry is src/index.ts, whatever the old build bundled.
  local entry
  entry=$(node "$lib" entry "$package" "$moves") || die "Couldn't find the entry point. See above."
  if [ "$(awk -F'\t' -v entry="$entry" '$1 == entry { print $2 }' "$moves")" != src/index.ts ]; then
    awk -F'\t' -v OFS='\t' -v entry="$entry" '$1 == entry { $2 = "src/index.ts" } 1' "$moves" >"$moves.new"
    mv "$moves.new" "$moves"
    info "The entry, $entry, becomes src/index.ts."
  fi

  local collisions
  collisions=$(cut -f2 "$moves" | sort | uniq -d)
  [ -z "$collisions" ] || die "Two files would move to the same place:
$(printf '%s\n' "$collisions" | indent)"
  awk -F'\t' '$1 == "action.yml" { found = 1 } END { exit !found }' "$moves" \
    || die "$source_dir has no action.yml. Is it an Action?"
  ok "Every file classified: $move_count to move, $delete_count to delete"

  if $dry_run; then
    dry_tree="$workdir/tree"
    git worktree add --quiet --detach "$dry_tree" HEAD
    cd "$dry_tree"
  else
    undo_target="$target_dir"
  fi

  # ---------------------------------------------------------------- move ----

  step "Moving $move_count files to $target_dir"
  local from to
  while IFS=$'\t' read -r from to; do
    mkdir -p "$(dirname "$target_dir/$to")"
    git mv "$source_dir/$from" "$target_dir/$to"
  done <"$moves"
  # Literal, so a file name with * or [ in it doesn't match other files.
  sed "s#^#$source_dir/#" "$deletes" | git --literal-pathspecs rm --quiet --pathspec-from-file=-
  ok "Moved $move_count, deleted $delete_count"

  step "Rewriting files"
  node "$lib" apply "$package" "$moves" "$deletes" "$notes" || die "Couldn't rewrite the files. See above."

  # --------------------------------------------------------------- build ----

  local build_log="$workdir/build.log" build_failed=false
  if $dry_run; then
    step "Skipping npm install and the build: dry run"
  else
    step "Installing"
    npm install --no-audit --no-fund --loglevel=error || die "npm install failed."

    step "Building $target_dir/dist/index.js"
    if npm run build -w "$target_dir" >"$build_log" 2>&1; then
      ok "Built"
    else
      build_failed=true
      warn "The build failed. It's in the TODO file."
    fi
  fi

  step "Writing $target_dir/TODO.md"
  if $build_failed; then
    node "$lib" todo "$package" "$notes" "$target_dir/TODO.md" "$build_log"
  else
    node "$lib" todo "$package" "$notes" "$target_dir/TODO.md"
  fi

  # The generated files only. The imported code was formatted in its own PR.
  if ! $dry_run; then
    local generated=("$target_dir/package.json" "$target_dir/tsconfig.json" "$target_dir/vitest.config.mts" "$target_dir/TODO.md" package.json)
    [ ! -f "$RELEASE_PLEASE_CONFIG" ] || generated+=("$RELEASE_PLEASE_CONFIG")
    npx --no-install prettier --write --log-level warn "${generated[@]}" || warn "Prettier couldn't format the generated files."
  fi

  # ---------------------------------------------------------------- done ----

  if $dry_run; then
    step "Dry run complete"
    info "A real run would commit these changes:"
    git add -A
    git status --short | awk '{ print $1 }' | sort | uniq -c | awk '{ printf "    %s %s\n", $1, $2 }'
    info ""
    info "$target_dir/package.json:"
    indent <"$target_dir/package.json"
    info ""
    info "$target_dir/vitest.config.mts:"
    indent <"$target_dir/vitest.config.mts"
    info ""
    info "$target_dir/TODO.md:"
    indent <"$target_dir/TODO.md"
    return
  fi

  step "Committing"
  git add -A
  # Package names run to 33 characters, so the TODO path gets a line of its own.
  git commit --quiet -F - <<MSG
feat: convert $package to $target_dir

Moves the package from $IMPORT_DIR/ to $PACKAGES_DIR/ and applies what can
be done mechanically, with scripts/convert-package.sh. Runtime
dependency versions are unchanged. What's left is in
$target_dir/TODO.md.
MSG
  undo_target=""
  ok "Committed $(git rev-parse --short HEAD). Not pushed."

  info ""
  info "${BOLD}Next:${RESET} do what $target_dir/TODO.md lists, delete it, and open a pull request with a feat: title."
}

main "$@"
