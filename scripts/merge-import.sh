#!/usr/bin/env bash
#
# Merges the import pull request that import-package.sh opened, with a merge
# commit, so the imported history survives. Step 6 of the per-Action procedure
# in MAINTAINING.md.
#
# The repository only allows squash merging, and squash merging an import
# collapses its whole history into one commit, with no visible change to the
# files. So this script allows merge commits in the repository settings, merges
# the pull request, and disallows them again. It disallows them again however
# the run ends, including on failure or Ctrl-C.
#
# It only ever changes allow_merge_commit. It never touches branch protection,
# whose rules (approval, required checks, up to date) still apply to the merge.
#
# Needs admin on the monorepo, to change the setting. The setting applies to the
# whole repository, so imports run one at a time: run this while holding the
# import lock claimed in the team Slack channel, and release it afterwards.

set -euo pipefail

readonly MONOREPO_NAME="github-actions"
readonly IMPORT_DIR="imported"

usage() {
  cat <<USAGE
Usage: scripts/merge-import.sh <package> [--dry-run]

  <package>  package name, as given to import-package.sh, e.g. await-task-action
  --dry-run  run every check, but don't change any setting or merge anything

Merges the open pull request from import/<package> with a merge commit. Merge
commits are allowed only for the merge, and disallowed again however the run
ends.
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

# ------------------------------------------------------------ preflight -----

require_command() {
  command -v "$1" >/dev/null 2>&1 || die "$1 is required but not installed. $2"
}

# Prints origin as owner/repo. gh reads every form of remote URL (https,
# git@host:, ssh://, with or without a user or .git) and fails if the
# repository can't be read.
monorepo_slug() {
  local url
  url=$(git remote get-url origin 2>/dev/null) || die "This repository has no 'origin' remote."
  gh repo view "$url" --json nameWithOwner --jq .nameWithOwner \
    || die "Can't read origin ($url) as a GitHub repository. Check the remote and your GitHub access."
}

# ------------------------------------------------------------- settings -----

repo=""
merge_commits_allowed=false

# Sets allow_merge_commit, then reads it back: the merge, and the restore, only
# count once the repository reports the new value. Sends that one field only.
set_merge_commits() {
  local value="$1" actual
  gh api --method PATCH "repos/$repo" -F "allow_merge_commit=$value" --silent || return 1
  actual=$(gh api "repos/$repo" --jq .allow_merge_commit) || return 1
  [ "$actual" = "$value" ]
}

# Runs however the script ends. INT, TERM and HUP exit through it too.
restore_settings() {
  local status=$?
  if $merge_commits_allowed; then
    if set_merge_commits false; then
      merge_commits_allowed=false
      ok "Merge commits disallowed again"
    else
      printf '\n%sERROR: Merge commits are still allowed on %s. Disallow them now with:\n    gh api --method PATCH repos/%s -F allow_merge_commit=false%s\n' \
        "$RED" "$repo" "$repo" "$RESET" >&2
      [ "$status" -ne 0 ] || status=1
    fi
  fi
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

  local branch="import/$package" title="chore: import $package"

  step "Checking prerequisites"
  require_command git "Install git."
  require_command gh "Install the GitHub CLI: https://cli.github.com"
  git rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "Run this inside the monorepo."

  repo=$(monorepo_slug)
  # Any owner, so it can be tried on a fork.
  [ "${repo#*/}" = "$MONOREPO_NAME" ] \
    || die "origin is $repo. Run this in the $MONOREPO_NAME monorepo, or a fork of it."
  info "Monorepo:       $repo"
  info "Import branch:  $branch"
  if $dry_run; then
    warn "Dry run: no setting will be changed and nothing will be merged."
  fi

  # Everything below is checked before any setting changes.

  step "Checking $repo's settings"
  local settings is_admin allow_merge
  settings=$(gh api "repos/$repo" --jq '"\(.permissions.admin) \(.allow_merge_commit)"') \
    || die "Can't read $repo's settings."
  read -r is_admin allow_merge <<<"$settings"
  [ "$is_admin" = true ] \
    || die "You need admin on $repo to change its merge settings. Ask someone who has it to run this."
  # Already allowed means another import is merging, or an earlier run was
  # killed before it could restore the setting. Either way, stop.
  [ "$allow_merge" = false ] || die "Merge commits are already allowed on $repo. Another import may be merging, or an earlier run didn't finish. If neither, disallow them with:
    gh api --method PATCH repos/$repo -F allow_merge_commit=false
and run this again."
  ok "Admin on $repo, and merge commits are disallowed"

  step "Checking the import pull request"
  local prs pr_count pr
  prs=$(gh pr list --repo "$repo" --head "$branch" --state open --json number --jq '.[].number') \
    || die "Can't list $repo's pull requests."
  pr_count=$(printf '%s\n' "$prs" | count_lines)
  [ "$pr_count" -gt 0 ] || die "No open pull request from $branch. Open one with scripts/import-package.sh $package."
  [ "$pr_count" -eq 1 ] || die "$pr_count open pull requests from $branch: $(printf '%s\n' "$prs" | tr '\n' ' ')"
  pr="$prs"

  # One call, so every check below sees the same state of the pull request.
  # Fields are joined with \x1f, which can't collapse like a tab when one is
  # empty. The title goes last, in case it contains one anyway.
  local details is_draft base head_sha cross auto_merge url pr_title
  details=$(gh pr view "$pr" --repo "$repo" \
    --json isDraft,baseRefName,headRefOid,isCrossRepository,autoMergeRequest,url,title \
    --jq '[.isDraft, .baseRefName, .headRefOid, .isCrossRepository, (.autoMergeRequest != null), .url, .title] | map(tostring) | join("\u001f")') \
    || die "Can't read pull request #$pr."
  IFS=$'\x1f' read -r is_draft base head_sha cross auto_merge url pr_title <<<"$details"

  info "Pull request:   #$pr $url"
  info "Head:           $head_sha"
  [ "$pr_title" = "$title" ] || die "#$pr is titled '$pr_title', not '$title'. Is it the pull request import-package.sh opened?"
  [ "$base" = main ] || die "#$pr targets $base, not main."
  [ "$cross" = false ] || die "#$pr comes from a fork. An import branch must be in $repo itself."
  [ "$is_draft" = false ] || die "#$pr is a draft. Mark it ready for review first."
  # Auto-merge would merge with the method it was enabled with, which can only
  # be squash here, as soon as checks pass: the import's history would be lost.
  [ "$auto_merge" = false ] || die "Auto-merge is on for #$pr, and would squash it. Turn it off with:
    gh pr merge $pr --repo $repo --disable-auto"

  # GitHub works the merge state out in the background, so it can be UNKNOWN
  # for a few seconds after a push.
  local merge_state="" attempt
  for attempt in 1 2 3 4 5 6; do
    merge_state=$(gh pr view "$pr" --repo "$repo" --json mergeStateStatus --jq .mergeStateStatus) \
      || die "Can't read #$pr's merge state."
    [ "$merge_state" = UNKNOWN ] || break
    [ "$attempt" -eq 6 ] || sleep 5
  done
  case "$merge_state" in
    CLEAN | HAS_HOOKS) ok "#$pr is ready to merge ($merge_state)" ;;
    UNSTABLE) warn "#$pr has failing checks that aren't required. Check them before merging: gh pr checks $pr --repo $repo" ;;
    BEHIND) die "#$pr is behind main. Update it with:
    gh pr update-branch $pr --repo $repo
That merges main into the branch, which keeps the history. Then wait for the checks and run this again." ;;
    BLOCKED) die "#$pr is blocked by branch protection: it needs an approval or passing required checks. See:
    gh pr checks $pr --repo $repo" ;;
    DIRTY) die "#$pr has merge conflicts with main." ;;
    *) die "#$pr isn't ready to merge (merge state: $merge_state)." ;;
  esac

  # The tags were pushed with the branch. Merging the branch makes them
  # reachable from main, so each must already be in its history. A tag that
  # isn't would be left pointing outside main, for example from an earlier,
  # abandoned import.
  local tags tag tag_count=0 comparison
  tags=$(gh api --paginate "repos/$repo/git/matching-refs/tags/$package-v" --jq '.[].ref | sub("^refs/tags/"; "")') \
    || die "Can't list $repo's $package-v* tags."
  while IFS= read -r tag; do
    [ -n "$tag" ] || continue
    comparison=$(gh api "repos/$repo/compare/$tag...$head_sha" --jq .status) \
      || die "Can't compare tag $tag with #$pr's head."
    case "$comparison" in
      ahead | identical) ;;
      *) die "Tag $tag isn't in #$pr's history ($tag...$head_sha is $comparison). It may be left from an earlier import. Delete it before merging." ;;
    esac
    tag_count=$((tag_count + 1))
  done <<<"$tags"
  if [ "$tag_count" -gt 0 ]; then
    ok "Tags: $tag_count $package-v* tag(s), all in #$pr's history"
  else
    warn "No $package-v* tags. Release Please will treat the whole imported history as unreleased."
  fi

  local subject="$title (#$pr)"
  local body="Merged with scripts/merge-import.sh, as a merge commit, so the history imported into $IMPORT_DIR/$package survives."

  if $dry_run; then
    step "Dry run complete"
    info "Nothing was changed. A real run would:"
    info "    1. allow merge commits on $repo"
    info "    2. merge #$pr at $head_sha as a merge commit: $subject"
    info "    3. disallow merge commits again, however the run ends"
    info "Branch protection is never changed, and its rules still apply to the merge."
    return
  fi

  # ---------------------------------------------------------- merge ------

  step "Merging #$pr"
  trap restore_settings EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP

  # Set before the call: if the call times out after GitHub applied it, the
  # restore still runs.
  merge_commits_allowed=true
  set_merge_commits true || die "Couldn't allow merge commits on $repo."
  ok "Merge commits allowed"

  # --match-head-commit: if anything was pushed since the checks above, GitHub
  # refuses the merge rather than merging something unchecked.
  if ! gh pr merge "$pr" --repo "$repo" --merge --match-head-commit "$head_sha" \
    --subject "$subject" --body "$body"; then
    # gh can fail after GitHub has merged, for example on a dropped connection.
    local pr_state
    pr_state=$(gh pr view "$pr" --repo "$repo" --json state --jq .state) || pr_state="unknown"
    [ "$pr_state" = MERGED ] || die "#$pr wasn't merged (state: $pr_state). Fix the problem above and run this again."
    warn "gh reported an error, but #$pr is merged."
  fi

  # Disallowed straight away, so other pull requests can't be merged with a
  # merge commit while the merge is checked. The EXIT trap retries if this fails.
  set_merge_commits false || die "Couldn't disallow merge commits on $repo."
  merge_commits_allowed=false
  ok "Merge commits disallowed again"

  # ----------------------------------------------------------- checks ----

  step "Checking the merge"
  local merge_sha parents second extra
  merge_sha=$(gh pr view "$pr" --repo "$repo" --json mergeCommit --jq '.mergeCommit.oid // ""') \
    || die "Can't read #$pr's merge commit."
  [ -n "$merge_sha" ] || die "#$pr has no merge commit."
  parents=$(gh api "repos/$repo/commits/$merge_sha" --jq '[.parents[].sha] | join(" ")') \
    || die "Can't read commit $merge_sha."
  read -r _ second extra <<<"$parents"
  [ -n "$second" ] && [ -z "$extra" ] \
    || die "#$pr was merged as $merge_sha, which isn't a two-parent merge commit (parents: ${parents:-none}). The imported history isn't on main."
  [ "$second" = "$head_sha" ] \
    || die "$merge_sha's second parent is $second, not #$pr's head $head_sha."
  ok "Merge commit: $merge_sha, with #$pr's head as its second parent"
  [ "$tag_count" -eq 0 ] || ok "Tags: $tag_count $package-v* tag(s), now reachable from main"

  info ""
  info "${BOLD}Next:${RESET} release the import lock in the team Slack channel. Check that git blame shows the original authors:"
  info "    git fetch origin main && git blame origin/main -- $IMPORT_DIR/$package/README.md | head"
  info "Then lint and format $IMPORT_DIR/$package in its own pull request (step 7)."
}

main "$@"
