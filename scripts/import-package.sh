#!/usr/bin/env bash
#
# Imports an Action's old repository into imported/<package>, with its full
# history, and opens the import pull request. Step 7 of the per-Action
# procedure in MAINTAINING.md.
#
# History is rewritten with git filter-repo so every commit's paths sit under
# imported/<package>. That keeps `git log --follow` and `git blame` working back
# to the first commit. Commit SHAs change. Authors, dates and messages don't.
#
# Only release tags (vX.Y.Z) are imported, renamed <package>-vX.Y.Z to match the
# tags Release Please creates in this repository. Release Please uses them to
# find where the package's released history ends. Floating tags (vX, vX.Y) stay
# in the distribution repository.
#
# The import is built in a temporary worktree, so your checkout is never
# touched. The script stops once the pull request is open. It never merges and
# never changes repository settings: merge the pull request with merge-import,
# which keeps the history by using a merge commit.
#
# Imports run one at a time, because merge-import changes repository settings.
# Claim the import lock in the team Slack channel before a real run, and
# release it once the import is merged.
#
# The monorepo's tag ruleset stops most people creating tags, so that every
# release tag comes from Release Please. The import pushes the old release
# tags, so add yourself as a bypass in the "Restrict tag operations" ruleset
# before a real run, and remove yourself once the import PR is open. The
# script checks you can bypass it before it does any work.

set -euo pipefail

readonly IMPORT_DIR="imported"
readonly PACKAGES_DIR="packages"
readonly SOURCE_OWNER="OctopusDeploy"
readonly MONOREPO_NAME="github-actions"
readonly RELEASE_TAG_PATTERN='^v[0-9]+\.[0-9]+\.[0-9]+$'

usage() {
  cat <<USAGE
Usage: scripts/import-package.sh <package> [--source <owner/repo>] [--dry-run]

  <package>              package name, which is also the distribution
                         repository's name, e.g. await-task-action
  --source <owner/repo>  repository to import (default: $SOURCE_OWNER/<package>)
  --dry-run              build the import branch and run every check, but don't
                         push anything or open a pull request

Imports the source's default branch into $IMPORT_DIR/<package> on a new branch,
import/<package>, and its vX.Y.Z tags as <package>-vX.Y.Z. Other branches and
tags are listed and left behind.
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

# Prints the number of non-empty lines on stdin.
count_lines() { grep -c . || true; }

indent() { sed 's/^/    /'; }

# ------------------------------------------------------------ preflight -----

require_command() {
  command -v "$1" >/dev/null 2>&1 || die "$1 is required but not installed. $2"
}

check_dependencies() {
  require_command git "Install git."
  require_command gh "Install the GitHub CLI: https://cli.github.com"
  git filter-repo --version >/dev/null 2>&1 \
    || die "git filter-repo is required but not installed. Run 'brew install git-filter-repo' or 'pip install git-filter-repo'."
}

# Prints origin as owner/repo. gh reads every form of remote URL (https,
# git@host:, ssh://, with or without a user or .git) and fails if the
# repository can't be read, so a bad origin stops the run before anything is
# pushed.
monorepo_slug() {
  local url
  url=$(git remote get-url origin 2>/dev/null) || die "This repository has no 'origin' remote."
  gh repo view "$url" --json nameWithOwner --jq .nameWithOwner \
    || die "Can't read origin ($url) as a GitHub repository. Check the remote and your GitHub access."
}

# Prints the names of the active tag rulesets that would stop you creating the
# import's tags: those with a creation rule that GitHub says you can't bypass.
# Every such ruleset counts, whichever tags it covers, so this errs towards
# stopping. It includes rulesets inherited from the organization.
blocking_tag_rulesets() {
  local monorepo="$1" ids id
  ids=$(gh api --paginate "repos/$monorepo/rulesets?targets=tag" \
    --jq '.[] | select(.enforcement == "active") | .id') \
    || die "Can't read $monorepo's tag rulesets. Check your GitHub access."
  for id in $ids; do
    gh api "repos/$monorepo/rulesets/$id" --jq '
      select(any(.rules[]; .type == "creation"))
      | select(.current_user_can_bypass != "always" and .current_user_can_bypass != "exempt")
      | .name' \
      || die "Can't read $monorepo's tag ruleset $id. Check your GitHub access."
  done
}

# Picks the file that `git log --follow` traces. A file that already exists in
# the imported root commit lets the check assert that history reaches the
# root, rather than just reporting how far it got.
select_probe() {
  local package_path="$1" head="$2" root_commit="$3" candidate shared

  for candidate in README.md action.yml package.json src/index.ts; do
    git cat-file -e "$head:$package_path/$candidate" 2>/dev/null || continue
    if [ -z "$root_commit" ] || git cat-file -e "$root_commit:$package_path/$candidate" 2>/dev/null; then
      printf '%s\n' "$candidate"
      return
    fi
  done

  if [ -n "$root_commit" ]; then
    # awk rather than head, here and below: head exits after one line, and with
    # pipefail the writer's SIGPIPE would fail the pipeline.
    shared=$(comm -12 \
      <(git ls-tree -r --name-only "$root_commit" -- "$package_path" | sort) \
      <(git ls-tree -r --name-only "$head" -- "$package_path" | sort) | awk 'NR == 1')
    if [ -n "$shared" ]; then
      printf '%s\n' "${shared#"$package_path/"}"
      return
    fi
  fi

  git ls-tree -r --name-only "$head" -- "$package_path" \
    | awk -v prefix="$package_path/" 'NR == 1 { print substr($0, length(prefix) + 1) }'
}

# ------------------------------------------------------------- cleanup ------

workdir=""
worktree=""
branch=""
branch_created=false
branch_pushed=false
import_refs=""

cleanup() {
  local status=$?
  if [ -n "$worktree" ] && [ -d "$worktree" ]; then
    git worktree remove --force "$worktree" >/dev/null 2>&1 || true
  fi
  # A failed run leaves nothing behind, so it can simply be run again.
  if [ "$status" -ne 0 ] && $branch_created && ! $branch_pushed; then
    git branch -D "$branch" >/dev/null 2>&1 || true
  fi
  # The imported history and tags are only held here until they're pushed.
  if [ -n "$import_refs" ]; then
    git for-each-ref --format='delete %(refname)' "$import_refs/" | git update-ref --stdin >/dev/null 2>&1 || true
  fi
  [ -z "$workdir" ] || rm -rf "$workdir"
}

# ---------------------------------------------------------------- main ------

main() {
  local package="" source_repo="" dry_run=false

  while [ $# -gt 0 ]; do
    case "$1" in
      -h | --help)
        usage
        exit 0
        ;;
      --dry-run) dry_run=true ;;
      --source)
        [ $# -ge 2 ] || die "--source needs a value."
        source_repo="$2"
        shift
        ;;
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
  [ -n "$source_repo" ] || source_repo="$SOURCE_OWNER/$package"
  [[ "$source_repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "--source must be owner/repo, got: $source_repo"

  local package_path="$IMPORT_DIR/$package"
  branch="import/$package"

  step "Checking prerequisites"
  check_dependencies
  git rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "Run this inside the monorepo."
  cd "$(git rev-parse --show-toplevel)"

  local monorepo
  monorepo=$(monorepo_slug)
  # Any owner, so it can be tried on a fork. Run in an Action's own repository,
  # it would import that repository into itself.
  [ "${monorepo#*/}" = "$MONOREPO_NAME" ] \
    || die "origin is $monorepo. Run this in the $MONOREPO_NAME monorepo, or a fork of it."
  info "Monorepo:       $monorepo"
  info "Source:         $source_repo"
  info "Target:         $package_path"
  info "Import branch:  $branch"
  if $dry_run; then
    warn "Dry run: nothing will be pushed and no pull request will be opened."
  fi

  step "Checking the monorepo"
  git fetch --quiet origin main
  if git ls-remote --exit-code --heads origin "$branch" >/dev/null 2>&1; then
    die "Branch '$branch' already exists on origin. Delete it, or close its pull request, first."
  fi
  if git show-ref --quiet --verify "refs/heads/$branch"; then
    die "Local branch '$branch' already exists, perhaps from a dry run. Delete it with: git branch -D $branch"
  fi
  if git cat-file -e "origin/main:$package_path" 2>/dev/null; then
    die "'$package_path' already exists on main. It has been imported and is waiting for conversion."
  fi
  if git cat-file -e "origin/main:$PACKAGES_DIR/$package" 2>/dev/null; then
    die "'$PACKAGES_DIR/$package' already exists on main. It has already been imported and converted."
  fi

  # A second set of tags in the same namespace would mix two histories, with no
  # way to tell afterwards which tag came from which.
  local existing_tags
  existing_tags=$({
    git ls-remote --tags origin "refs/tags/$package-v*" | sed -E 's#.*refs/tags/##; s#\^\{\}$##'
    git tag --list "$package-v*"
  } | sort -u)
  [ -z "$existing_tags" ] || die "Tags in the '$package-v*' namespace already exist (on origin or locally):
$(printf '%s\n' "$existing_tags" | indent)
Delete them first."

  # Checked now, so an import that can't push stops before the slow rewrite.
  local blocking message
  blocking=$(blocking_tag_rulesets "$monorepo")
  if [ -n "$blocking" ]; then
    message="You can't create tags in $monorepo, so the import's release tags can't be pushed. These rulesets block it, and you can't bypass them:
$(printf '%s\n' "$blocking" | indent)
Add yourself as a bypass in each of them, run the import again, and remove yourself once the import PR is open:
    https://github.com/$monorepo/settings/rules"
    if $dry_run; then
      warn "$message"
      warn "A real run would stop here. The dry run carries on."
    else
      die "$message"
    fi
  fi
  ok "Ready to import"

  step "Reading $source_repo"
  local source_url="https://github.com/$source_repo.git" default_branch
  default_branch=$(gh repo view "$source_repo" --json defaultBranchRef --jq '.defaultBranchRef.name') \
    || die "Can't read $source_repo. Check the name and your GitHub access."
  [ -n "$default_branch" ] || die "$source_repo has no default branch."
  info "Importing:      $default_branch (default branch)"

  local remote_heads remote_tags other_branches all_tags release_tags skipped_tags
  remote_heads=$(git ls-remote --heads "$source_url") || die "Can't list $source_repo's branches."
  remote_tags=$(git ls-remote --tags "$source_url") || die "Can't list $source_repo's tags."
  other_branches=$(printf '%s\n' "$remote_heads" | sed -E 's#.*refs/heads/##' | grep -vxF "$default_branch" || true)
  all_tags=$(printf '%s\n' "$remote_tags" | sed -E 's#.*refs/tags/##; s#\^\{\}$##' | sort -u)
  release_tags=$(printf '%s\n' "$all_tags" | grep -E "$RELEASE_TAG_PATTERN" | sort -V || true)
  skipped_tags=$(printf '%s\n' "$all_tags" | grep -vE "$RELEASE_TAG_PATTERN" | sort -V || true)

  if [ -n "$other_branches" ]; then
    warn "Leaving behind $(printf '%s\n' "$other_branches" | count_lines) other branch(es):"
    printf '%s\n' "$other_branches" | indent
  else
    info "Other branches: none"
  fi
  info "Release tags:   $(printf '%s\n' "$release_tags" | count_lines)"
  if [ -n "$skipped_tags" ]; then
    info "Other tags:     $(printf '%s\n' "$skipped_tags" | count_lines), left behind: $(printf '%s\n' "$skipped_tags" | tr '\n' ' ')"
  fi
  [ -n "$release_tags" ] || warn "$source_repo has no vX.Y.Z tags. Release Please will treat its whole history as unreleased."

  workdir=$(mktemp -d)
  trap cleanup EXIT

  step "Cloning $source_repo"
  local clone="$workdir/source"
  # --single-branch fetches only the tags that point into the default branch's
  # history, so a tag missing from the clone isn't reachable from it.
  git clone --quiet --single-branch --branch "$default_branch" "$source_url" "$clone"

  local source_sha source_tree commit_count
  source_sha=$(git -C "$clone" rev-parse HEAD)
  source_tree=$(git -C "$clone" rev-parse 'HEAD^{tree}')
  commit_count=$(git -C "$clone" rev-list --count HEAD)
  info "HEAD:           $source_sha"
  info "Commits:        $commit_count"

  # expected_tags is what the rewrite must produce: every reachable release tag,
  # renamed.
  local tag unreachable_tags="" expected_tags=""
  while IFS= read -r tag; do
    [ -n "$tag" ] || continue
    if git -C "$clone" rev-parse --verify --quiet "refs/tags/$tag" >/dev/null; then
      expected_tags="$expected_tags$package-$tag"$'\n'
    else
      unreachable_tags="$unreachable_tags $tag"
    fi
  done <<<"$release_tags"
  expected_tags=$(printf '%s' "$expected_tags" | sort -V)
  if [ -n "$unreachable_tags" ]; then
    warn "Left behind release tag(s) not reachable from $default_branch:$unreachable_tags"
  fi

  # Drop every tag that isn't a release tag, so filter-repo only rewrites and
  # renames the ones we import.
  while IFS= read -r tag; do
    [[ "$tag" =~ $RELEASE_TAG_PATTERN ]] || git -C "$clone" tag -d "$tag" >/dev/null
  done < <(git -C "$clone" tag --list)

  step "Rewriting history into $package_path"
  local filter_output
  filter_output=$(git -C "$clone" filter-repo --force \
    --to-subdirectory-filter "$package_path" \
    --tag-rename ":$package-" 2>&1) \
    || die "git filter-repo failed:
$(printf '%s\n' "$filter_output" | indent)"

  local imported_tags
  imported_tags=$(git -C "$clone" tag --list | sort -V)
  [ "$imported_tags" = "$expected_tags" ] || die "The rewritten tags don't match the source's release tags.
Expected:
$(printf '%s\n' "$expected_tags" | indent)
Got:
$(printf '%s\n' "$imported_tags" | indent)"

  [ "$(git -C "$clone" rev-parse "HEAD:$package_path")" = "$source_tree" ] \
    || die "The rewritten tree doesn't match the source tree."
  [ "$(git -C "$clone" rev-list --count HEAD)" = "$commit_count" ] \
    || die "The commit count changed during the rewrite."

  step "Building $branch from main"
  worktree="$workdir/worktree"
  # --no-track: the branch is pushed to its own upstream, never pulled from main.
  git worktree add --quiet --no-track -b "$branch" "$worktree" origin/main
  branch_created=true

  # The tags go under the script's own refs, not refs/tags, so they never mix
  # with your tags. cleanup deletes these refs however the run ends.
  import_refs="refs/import-package/$package"
  git -C "$worktree" fetch --quiet --no-tags "$clone" \
    "+refs/heads/$default_branch:$import_refs/head" \
    "+refs/tags/*:$import_refs/tags/*"
  local imported_head
  imported_head=$(git rev-parse "$import_refs/head")

  local message_file="$workdir/merge-message.txt"
  cat >"$message_file" <<MSG
chore: import $source_repo into $package_path

Imported with scripts/import-package.sh.

Source:  https://github.com/$source_repo
Ref:     $default_branch @ $source_sha
Commits: $commit_count

History was rewritten so every commit's paths sit under $package_path.
Commit SHAs differ from the source repository. Authors, dates and messages
don't.
MSG
  git -C "$worktree" merge --quiet --no-ff --no-edit --allow-unrelated-histories -F "$message_file" "$imported_head"

  # ------------------------------------------------------------ checks ----

  step "Checking the import"
  local head merged_tree added_count imported_count
  head=$(git -C "$worktree" rev-parse HEAD)

  merged_tree=$(git rev-parse "$head:$package_path")
  [ "$merged_tree" = "$source_tree" ] || die "Tree hash: $package_path ($merged_tree) doesn't match the source ($source_tree)."
  ok "Tree hash: $package_path matches the source tree ($source_tree)"

  # Counted on the branch that's pushed, not the rewritten clone: the branch must
  # add exactly the source's commits, plus the merge commit.
  added_count=$(git rev-list --count "origin/main..$head")
  imported_count=$((added_count - 1))
  [ "$imported_count" = "$commit_count" ] || die "Commit count: imported $imported_count, source has $commit_count."
  ok "Commit count: $imported_count imported, $commit_count in the source"

  local outside
  outside=$(git diff --name-only "origin/main" "$head" | grep -v "^$package_path/" || true)
  [ -z "$outside" ] || die "The import changes files outside $package_path:
$(printf '%s\n' "$outside" | indent)"
  ok "Only $package_path changes"

  local roots root_commit="" probe follow follow_count follow_oldest oldest oldest_md reachback
  roots=$(git rev-list --max-parents=0 "$imported_head")
  [ "$(printf '%s\n' "$roots" | count_lines)" = "1" ] && root_commit="$roots"

  probe=$(select_probe "$package_path" "$head" "$root_commit")
  [ -n "$probe" ] || die "$package_path contains no files."

  follow=$(git log --follow --format=%H "$head" -- "$package_path/$probe")
  follow_count=$(printf '%s\n' "$follow" | count_lines)
  follow_oldest=$(printf '%s\n' "$follow" | tail -1)
  oldest=$(git log -1 --format='%h %ad %s' --date=short "$follow_oldest")
  # The PR table leaves out the subject: a | or ` in it would break the table.
  # shellcheck disable=SC2016 # The backticks are markdown, for git to print.
  oldest_md=$(git log -1 --format='`%h` (%ad)' --date=short "$follow_oldest")

  if [ -n "$root_commit" ] && git cat-file -e "$root_commit:$package_path/$probe" 2>/dev/null; then
    [ "$follow_oldest" = "$root_commit" ] \
      || die "--follow: git log --follow $package_path/$probe stopped at ${follow_oldest:-no commit}, not the root commit $root_commit."
    reachback="reaches the root commit"
  else
    [ "$follow_count" -gt 1 ] \
      || die "--follow: git log --follow $package_path/$probe reaches only $follow_count commit."
    reachback="reaches $follow_count commits ($probe isn't in the root commit)"
  fi
  ok "--follow: $package_path/$probe $reachback, $follow_count commits, oldest $oldest"

  # Checks the refs that are pushed against the branch that's pushed.
  local tag_count=0 tag_commit
  while IFS= read -r tag; do
    [ -n "$tag" ] || continue
    tag_commit=$(git rev-parse "$import_refs/tags/$tag^{commit}")
    git merge-base --is-ancestor "$tag_commit" "$head" \
      || die "Tag $tag points at $tag_commit, which isn't in $branch's history."
    tag_count=$((tag_count + 1))
  done <<<"$imported_tags"
  ok "Tags: $tag_count release tag(s) renamed $package-vX.Y.Z, every reachable source release tag, all in $branch's history"
  [ -z "$imported_tags" ] || printf '%s\n' "$imported_tags" | tr '\n' ' ' | fold -s -w 76 | indent
  printf '\n'

  # ---------------------------------------------------------- PR body ----

  local body_file="$workdir/pr-body.md"
  cat >"$body_file" <<MSG
Imports [\`$source_repo\`](https://github.com/$source_repo) into \`$package_path\` with its full history. Step 7 of the per-Action procedure in [\`MAINTAINING.md\`](https://github.com/OctopusDeploy/github-actions/blob/main/MAINTAINING.md#moving-an-action-in).

> [!WARNING]
> Merge this with \`merge-import\`, not the merge button. It needs a merge commit: squash merging collapses all $commit_count commits into one, and the history is lost without any visible change to the files.

- **Source:** \`$default_branch\` at \`$source_sha\`
- **Commits:** $commit_count
- **Release tags:** $tag_count, renamed \`$package-vX.Y.Z\` and pushed with this branch

History was rewritten with \`git filter-repo --to-subdirectory-filter\`, so every commit's paths sit under \`$package_path\`. Commit SHAs differ from the source repository. Authors, dates and messages don't. No file was edited.

\`$IMPORT_DIR/\` is ignored by npm workspaces, ESLint, Prettier and CodeQL, so the import can't fail the build. Dependabot may still raise alerts for the imported lockfile until it's converted. Formatting and conversion to \`$PACKAGES_DIR/$package\` follow in their own pull requests.

### Checks

| Check | Result |
| --- | --- |
| Tree hash | \`$package_path\` is \`$merged_tree\`, the same as the source |
| Commit count | $imported_count imported, $commit_count in the source |
| \`--follow\` | \`$package_path/$probe\` $reachback, oldest $oldest_md |
| Tags | $tag_count imported, every release tag reachable from \`$default_branch\`, all in this branch's history |
MSG

  if $dry_run; then
    step "Dry run complete"
    info "Nothing was pushed. The branch $BOLD$branch$RESET is local, for inspection:"
    info "    git log --oneline --graph $branch | head"
    info "Delete it before the real import:"
    info "    git branch -D $branch"
    info ""
    info "The pull request body would be:"
    indent <"$body_file"
    return
  fi

  step "Pushing $branch and $tag_count tag(s)"
  # One atomic push: the branch and every tag land, or none of them do, so a
  # failed push can simply be run again. No --force: a collision should fail,
  # not overwrite.
  local refspecs=("refs/heads/$branch:refs/heads/$branch")
  while IFS= read -r tag; do
    [ -n "$tag" ] || continue
    refspecs+=("$import_refs/tags/$tag:refs/tags/$tag")
  done <<<"$imported_tags"
  git push --quiet --atomic --set-upstream origin "${refspecs[@]}"
  branch_pushed=true
  ok "Pushed"

  step "Opening the pull request"
  local title="chore: import $package" pr_url saved_body
  if ! pr_url=$(gh pr create \
    --repo "$monorepo" \
    --base main \
    --head "$branch" \
    --title "$title" \
    --body-file "$body_file"); then
    # cleanup deletes $workdir, so keep the body, and its check results, where
    # the command below can still find it.
    saved_body=$(mktemp "${TMPDIR:-/tmp}/import-$package-pr-body.XXXXXX")
    cp "$body_file" "$saved_body"
    die "$branch and its tags are pushed, but the pull request couldn't be opened. Open it with:
    gh pr create --repo $monorepo --base main --head $branch --title '$title' --body-file $saved_body"
  fi
  ok "$pr_url"

  info ""
  info "${BOLD}Next:${RESET} remove yourself as a bypass in the tag ruleset: https://github.com/$monorepo/settings/rules"
  info "Then merge it with merge-import, not the merge button, and release the import lock in the team Slack channel."
}

main "$@"
