#!/usr/bin/env bash
#
# Locks an Action's old repository, so that from now on only the Actions
# Distribution GitHub App can change it. It is the distribution repository
# from then on. Part of the per-Action procedure in MAINTAINING.md.
#
# It creates two rulesets, one over every branch and one over every tag, that
# block creating, updating, force-pushing and deleting, with the App as the
# only bypass actor. Then it disables GitHub Actions for the repository. Then
# it reads all of that back and fails on any difference from what it set, and
# tries to create a branch and a tag itself, which must be rejected.
#
# These rulesets are the only thing between a distribution repository and
# everyone with write access to it, and nothing re-applies them afterwards:
# GithubBranchProtections only applies classic branch protection, and skips
# the repository once it's ignored. Run this again at any time to put the
# rulesets back as they should be and check them. It updates its own rulesets
# in place, by name, and changes nothing else.
#
# It never deletes classic branch protection and never changes the
# GithubBranchProtections config, because the order matters: until the
# repository is in ignored_repositories, the hourly run puts the protection
# back, and that protection would stop the App pushing. It checks both are done
# instead, and that .github/workflows/ is gone from the default branch, which
# the App can't delete and, once the lock is on, nobody else can either.
#
# Needs admin on the repository.

set -euo pipefail

readonly OWNER="OctopusDeploy"
readonly MONOREPO_NAME="github-actions"
readonly APP_SLUG="actions-distribution"
readonly APP_NAME="Actions Distribution"
readonly BRANCH_RULESET="Distribution lock: branches"
readonly TAG_RULESET="Distribution lock: tags"
readonly PROTECTIONS_REPO="$OWNER/GithubBranchProtections"
readonly PROTECTIONS_CONFIG="team-big-mouth-billy-bass/config.json"
# The names of the refs the final check tries to create. They must be rejected.
readonly CHECK_REF_NAME="distribution-lock-check"

# Every distribution repository, as listed in README.md.
readonly DISTRIBUTION_REPOS=(
  login
  install-octopus-cli-action
  create-release-action
  deploy-release-action
  deploy-release-tenanted-action
  run-runbook-action
  await-task-action
  push-package-action
  push-build-information-action
  create-zip-package-action
  create-nuget-package-action
  create-ephemeral-environment
  deprovision-ephemeral-environment
)

usage() {
  cat <<USAGE
Usage: scripts/lock-distribution-repo.sh <package> [--repo <owner/repo>] [--dry-run]

  <package>            package name, which is also the distribution
                       repository's name, e.g. await-task-action
  --repo <owner/repo>  repository to lock instead of $OWNER/<package>, to try
                       the script on a repository of your own. Refuses any
                       other $OWNER repository.
  --dry-run            run every check, but don't change anything. Doesn't
                       need admin, but can't check what only admins can read.

Creates or updates the "$BRANCH_RULESET" and "$TAG_RULESET"
rulesets, with the $APP_NAME App as the only bypass actor, disables
GitHub Actions, then reads it all back and fails on any difference. Safe to
run again: it puts both rulesets back as they should be, and checks them.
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

lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }

dry_run=false
blockers=0

# A problem that stops a real run before it changes anything. A dry run
# reports it and carries on, so one run shows every problem.
blocker() {
  if $dry_run; then
    printf '%s!! %s%s\n' "$RED" "$*" "$RESET" >&2
    blockers=$((blockers + 1))
  else
    die "$*"
  fi
}

# ------------------------------------------------------------- GitHub ------

require_command() {
  command -v "$1" >/dev/null 2>&1 || die "$1 is required but not installed. $2"
}

# gh's error message from the last failed api call. Kept in a file, because
# api often runs in a subshell, as in x=$(api ...).
api_error_file=""

last_error() { cat "$api_error_file" 2>/dev/null || true; }

# Runs gh api with the given arguments and prints the response. Returns 0 on
# success, 2 if GitHub answered 404, and 1 on any other failure. last_error
# prints gh's error message.
api() {
  local status=0
  gh api "$@" 2>"$api_error_file" || status=$?
  [ "$status" -ne 0 ] || return 0
  case "$(last_error)" in
    *"(HTTP 404)"*) return 2 ;;
    *) return 1 ;;
  esac
}

# --------------------------------------------------------------- rulesets ---

# Prints the ruleset this script wants, as JSON: every ref of the target kind,
# no creating, updating, force-pushing or deleting, and the App as the only
# bypass actor.
ruleset_spec() {
  local name="$1" target="$2" app_id="$3"
  jq -n --arg name "$name" --arg target "$target" --argjson app "$app_id" '{
    name: $name,
    target: $target,
    enforcement: "active",
    conditions: {ref_name: {include: ["~ALL"], exclude: []}},
    rules: [
      {type: "creation"},
      {type: "update"},
      {type: "deletion"},
      {type: "non_fast_forward"}
    ],
    bypass_actors: [{actor_id: $app, actor_type: "Integration", bypass_mode: "always"}]
  }'
}

# Reduces a ruleset to the fields that decide what it does, in a fixed order,
# so the one GitHub returns compares equal to ruleset_spec. A rule parameter
# that's false is the same as one that's missing. Anything GitHub returns that
# the spec doesn't set, such as an extra condition, rule or bypass actor, is
# kept, so it shows as a difference.
readonly NORMALIZE='{
  name,
  target,
  enforcement,
  conditions: ((.conditions // {})
    | .ref_name.include = ((.ref_name.include // []) | sort)
    | .ref_name.exclude = ((.ref_name.exclude // []) | sort)),
  rules: ([.rules[]? | {type, parameters: ((.parameters // {}) | with_entries(select(.value != false)))}]
    | sort_by(.type)),
  bypass_actors: ([.bypass_actors[]? | {actor_id, actor_type, bypass_mode}]
    | sort_by(.actor_type, .actor_id))
}'

# ---------------------------------------------------------------- cleanup ---

# Prints how to delete a ref. The lock's deletion rule can block that too.
delete_hint() {
  printf '    gh api --method DELETE repos/%s/git/%s\n' "$repo" "$1"
  printf 'If that'"'"'s rejected, the lock'"'"'s deletion rule is blocking you too. Set the ruleset'"'"'s enforcement to Disabled in %s'"'"'s settings, delete the ref, then run this script again, which turns it back on.' "$repo"
}

repo=""
# Refs the final check managed to create, which it must delete again.
created_refs=()

on_exit() {
  local status=$? ref
  trap '' INT TERM HUP
  for ref in "${created_refs[@]+"${created_refs[@]}"}"; do
    if api --method DELETE "repos/$repo/git/$ref" --silent >/dev/null; then
      warn "Deleted $ref, which the check created."
    else
      printf '\n%sERROR: Couldn'"'"'t delete %s from %s. Delete it with:\n%s%s\n' \
        "$RED" "$ref" "$repo" "$(delete_hint "$ref")" "$RESET" >&2
    fi
    [ "$status" -ne 0 ] || status=1
  done
  [ -z "$api_error_file" ] || rm -f "$api_error_file"
  exit "$status"
}

# Tries to create a ref, which the lock must reject. Dies if it doesn't.
expect_rejected() {
  local ref="$1" sha="$2" kind="$3" error
  if api --method POST "repos/$repo/git/refs" -f "ref=$ref" -f "sha=$sha" --silent >/dev/null; then
    created_refs+=("$ref")
    die "Creating $ref in $repo worked. The $kind ruleset doesn't block you. The ref is deleted on exit."
  fi
  error=$(last_error)
  case "$error" in
    *"(HTTP 422)"*[Rr]ule* | *[Rr]ule*"(HTTP 422)"*) ;;
    # The REST API usually doesn't name the rule: it only says the update
    # failed. So check the cause another way before counting it.
    *"Reference update failed (HTTP 422)"*) blocked_by_lock "$ref" "$kind" "$error" ;;
    *) die "Couldn't tell whether the $kind ruleset blocks you. Creating $ref failed with:
$(printf '%s\n' "$error" | indent)" ;;
  esac
  ok "Creating a $kind is rejected: ${ref#refs/*/}"
}

# Dies unless a bare "Reference update failed" for ref came from the lock. The
# ref must still not exist, and for a branch, GitHub must apply this script's
# creation rule to its name. GitHub has no such endpoint for tags, so a tag
# relies on the tag ruleset read back above, which covers every tag.
blocked_by_lock() {
  local ref="$1" kind="$2" error="$3" status=0 rules
  api "repos/$repo/git/${ref/refs/ref}" --silent >/dev/null || status=$?
  [ "$status" -eq 2 ] || die "Couldn't tell whether the $kind ruleset blocks you. Creating $ref failed with:
$(printf '%s\n' "$error" | indent)
and $([ "$status" -eq 0 ] && echo "$ref exists anyway" || echo "checking whether $ref exists failed too")."
  [ "$kind" = branch ] || return 0
  rules=$(api "repos/$repo/rules/branches/${ref#refs/heads/}?per_page=100" --paginate --jq '.[] | "\(.type) \(.ruleset_id)"') \
    || die "Can't read the rules on ${ref#refs/heads/}.
$(last_error)"
  grep -qx "creation $branch_id" <<<"$rules" || die "Creating $ref failed with:
$(printf '%s\n' "$error" | indent)
but GitHub doesn't apply \"$BRANCH_RULESET\"'s creation rule to ${ref#refs/heads/}, so the lock may not be what stopped it."
}

# ------------------------------------------------------------------ main ----

main() {
  local package="" repo_override="" kind spec rule

  while [ $# -gt 0 ]; do
    case "$1" in
      -h | --help)
        usage
        exit 0
        ;;
      --dry-run) dry_run=true ;;
      --repo)
        [ $# -ge 2 ] || {
          usage >&2
          die "--repo needs a value."
        }
        repo_override="$2"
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

  local known=false name
  for name in "${DISTRIBUTION_REPOS[@]}"; do
    [ "$name" != "$package" ] || known=true
  done

  if [ -n "$repo_override" ]; then
    [[ "$repo_override" =~ ^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$ ]] || die "--repo must be owner/repo, got: $repo_override"
    repo="$repo_override"
  else
    $known || die "$package isn't a distribution repository. They are:
$(printf '%s\n' "${DISTRIBUTION_REPOS[@]}" | indent)"
    repo="$OWNER/$package"
  fi
  # GitHub names are case-insensitive, so every comparison below is too.
  local ours=false
  if [ "$(lower "${repo%%/*}")" = "$(lower "$OWNER")" ]; then ours=true; fi
  [ "$(lower "${repo#*/}")" != "$MONOREPO_NAME" ] || die "$repo is the monorepo. Never lock it."
  # Locking a repository of ours that isn't a distribution repository would
  # stop everyone working in it.
  if $ours && { [ "$(lower "${repo#*/}")" != "$package" ] || ! $known; }; then
    die "$repo isn't $OWNER/$package, or isn't a distribution repository. Only use --repo for a repository outside $OWNER."
  fi

  trap on_exit EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  api_error_file=$(mktemp)

  step "Checking prerequisites"
  require_command gh "Install the GitHub CLI: https://cli.github.com"
  require_command jq "Install jq: https://jqlang.org"
  api user --jq .login >/dev/null || die "gh isn't signed in to GitHub. Run gh auth login.
$(last_error)"

  info "Repository:   $repo"
  $dry_run && warn "Dry run: nothing will be changed."

  # Everything below is checked before anything changes.

  step "Checking $repo"
  local details full_name archived default_branch is_admin
  details=$(api "repos/$repo" --jq '[.full_name, .archived, .default_branch, .permissions.admin] | map(tostring) | join(" ")') \
    || die "Can't read $repo.
$(last_error)"
  read -r full_name archived default_branch is_admin <<<"$details"
  # GitHub redirects a renamed repository, so this would otherwise lock
  # whatever it was renamed to. From here on, use the name as GitHub has it.
  [ "$(lower "$full_name")" = "$(lower "$repo")" ] || die "$repo is now $full_name. Check the name."
  repo="$full_name"
  [ "$archived" = false ] || die "$repo is archived. A distribution repository must stay writable for the App."
  info "Default branch: $default_branch"
  if [ "$is_admin" = true ]; then
    ok "Admin on $repo"
  else
    blocker "You need admin on $repo to add rulesets and disable Actions."
  fi

  step "Checking the $APP_NAME App"
  local app app_id app_name app_owner
  app=$(api "apps/$APP_SLUG" --jq '[.id, .owner.login, .name] | map(tostring) | join("\u001f")') \
    || die "Can't read the $APP_SLUG App.
$(last_error)"
  IFS=$'\x1f' read -r app_id app_owner app_name <<<"$app"
  [ "$app_name" = "$APP_NAME" ] && [ "$app_owner" = "$OWNER" ] \
    || die "The $APP_SLUG App is '$app_name', owned by $app_owner, not '$APP_NAME' owned by $OWNER."
  [[ "$app_id" =~ ^[0-9]+$ ]] || die "The $APP_SLUG App's id isn't a number: $app_id"
  ok "$APP_NAME is App $app_id"

  step "Checking it's ready to lock"
  local status=0 workflows
  workflows=$(api "repos/$repo/contents/.github/workflows?ref=$default_branch" --jq '.[].name') || status=$?
  case "$status" in
    0) blocker ".github/workflows/ is still on $default_branch. Remove it with a ci: pull request first: the App can't change workflow files, and once the lock is on, nobody else can either. It holds:
$(printf '%s\n' "$workflows" | indent)" ;;
    2) ok ".github/workflows/ is gone from $default_branch" ;;
    *) die "Can't read .github/workflows/ on $default_branch.
$(last_error)" ;;
  esac

  # Until the repository is ignored, the hourly run puts classic protection
  # back, and that protection would reject the App's pushes.
  local ignored
  status=0
  ignored=$(api -H "Accept: application/vnd.github.raw+json" "repos/$PROTECTIONS_REPO/contents/$PROTECTIONS_CONFIG") || status=$?
  if [ "$status" -ne 0 ]; then
    if $ours; then
      blocker "Can't read $PROTECTIONS_CONFIG in $PROTECTIONS_REPO, so can't check ${repo#*/} is in ignored_repositories. Get read access to $PROTECTIONS_REPO, or ask someone who has it to run this.
$(last_error | indent)"
    else
      warn "Can't read $PROTECTIONS_CONFIG in $PROTECTIONS_REPO. That doesn't matter outside $OWNER."
    fi
  else
    ignored=$(printf '%s' "$ignored" | jq --arg name "${repo#*/}" '(.ignored_repositories // []) | index($name) != null') \
      || die "Can't parse $PROTECTIONS_CONFIG in $PROTECTIONS_REPO."
    if [ "$ignored" = true ]; then
      ok "${repo#*/} is in ignored_repositories in $PROTECTIONS_REPO"
    elif ! $ours; then
      warn "${repo#*/} isn't in ignored_repositories in $PROTECTIONS_REPO. That doesn't matter outside $OWNER."
    else
      blocker "${repo#*/} isn't in ignored_repositories in $PROTECTIONS_REPO's $PROTECTIONS_CONFIG. Merge that change first, or the hourly run puts classic branch protection back, which would stop the App pushing."
    fi
  fi

  # The final check creates these to show creating refs is blocked. One left
  # over from an earlier run, whose clean-up was blocked, would make it fail.
  local check_ref
  for check_ref in "refs/heads/$CHECK_REF_NAME" "refs/tags/$CHECK_REF_NAME"; do
    status=0
    api "repos/$repo/git/${check_ref/refs/ref}" --silent >/dev/null || status=$?
    case "$status" in
      0) blocker "$check_ref already exists in $repo, probably left by an earlier run. The final check needs to try creating it. Delete it with:
$(delete_hint "$check_ref")" ;;
      2) ;;
      *) die "Can't check whether $check_ref exists in $repo.
$(last_error)" ;;
    esac
  done

  if [ "$is_admin" = true ]; then
    status=0
    api "repos/$repo/branches/$default_branch/protection" --silent >/dev/null || status=$?
    case "$status" in
      0) blocker "$default_branch still has classic branch protection, which would stop the App pushing. Once ${repo#*/} is in ignored_repositories, delete it with:
    gh api --method DELETE repos/$repo/branches/$default_branch/protection" ;;
      2) ok "$default_branch has no classic branch protection" ;;
      *) die "Can't read $default_branch's branch protection.
$(last_error)" ;;
    esac
  else
    warn "Can't check $default_branch's classic branch protection without admin. A real run checks it's gone."
  fi

  step "Checking existing rulesets"
  local rulesets
  rulesets=$(api "repos/$repo/rulesets?includes_parents=true&per_page=100" --paginate --jq '.[] | {id, name, target, source_type, source}' | jq -s .) \
    || die "Can't list $repo's rulesets.
$(last_error)"
  local branch_id tag_id count
  for name in "$BRANCH_RULESET" "$TAG_RULESET"; do
    count=$(printf '%s' "$rulesets" | jq --arg name "$name" '[.[] | select(.source_type == "Repository" and .name == $name)] | length')
    case "$count" in
      0) info "\"$name\" doesn't exist yet" ;;
      1) info "\"$name\" exists, and will be updated" ;;
      *) blocker "$count rulesets are named \"$name\". Delete all but one in $repo's settings, then run this again." ;;
    esac
  done
  branch_id=$(printf '%s' "$rulesets" | jq -r --arg name "$BRANCH_RULESET" '[.[] | select(.source_type == "Repository" and .name == $name)][0].id // ""')
  tag_id=$(printf '%s' "$rulesets" | jq -r --arg name "$TAG_RULESET" '[.[] | select(.source_type == "Repository" and .name == $name)][0].id // ""')
  # Other rulesets, including the organisation's, can only add restrictions, so
  # they can't weaken the lock. But one that blocks the App, such as one
  # requiring pull requests, would stop distribution.
  local others
  others=$(printf '%s' "$rulesets" | jq -r --arg b "$BRANCH_RULESET" --arg t "$TAG_RULESET" \
    '.[] | select(.source_type != "Repository" or (.name != $b and .name != $t)) | "\(.id) \(.target), from \(.source_type) \(.source): \(.name)"')
  if [ -n "$others" ]; then
    warn "Other rulesets apply to $repo. They can't weaken the lock, but check none of them stops the App, for example by requiring pull requests without the App as a bypass actor. Organisation rulesets aren't in the repository's settings:
$(printf '%s\n' "$others" | indent)"
  else
    ok "No other rulesets"
  fi

  if [ "$is_admin" = true ]; then
    local actions_enabled
    actions_enabled=$(api "repos/$repo/actions/permissions" --jq .enabled) \
      || die "Can't read $repo's Actions settings.
$(last_error)"
    info "GitHub Actions: $([ "$actions_enabled" = true ] && echo enabled || echo disabled)"
  fi

  local branch_spec tag_spec
  branch_spec=$(ruleset_spec "$BRANCH_RULESET" branch "$app_id")
  tag_spec=$(ruleset_spec "$TAG_RULESET" tag "$app_id")

  if $dry_run; then
    step "Dry run complete"
    if [ "$blockers" -gt 0 ]; then
      printf '%s%d problem(s) above would stop a real run before it changed anything.%s\n' "$RED" "$blockers" "$RESET" >&2
    fi
    info "Nothing was changed. A real run would:"
    info "    1. $([ -n "$branch_id" ] && echo "update ruleset $branch_id" || echo create) \"$BRANCH_RULESET\": every branch, App $app_id the only bypass"
    info "    2. $([ -n "$tag_id" ] && echo "update ruleset $tag_id" || echo create) \"$TAG_RULESET\": every tag, App $app_id the only bypass"
    info "    3. disable GitHub Actions for $repo"
    info "    4. read all of it back, and try to create a branch and a tag, which must be rejected"
    info "Each ruleset blocks creating, updating, force-pushing and deleting:"
    printf '%s\n' "$branch_spec" | jq -c '{rules: [.rules[].type], bypass_actors}' | indent
    [ "$blockers" -eq 0 ] || exit 1
    return
  fi

  # ------------------------------------------------------------ lock -----

  step "Locking $repo"
  local id
  for kind in branch tag; do
    if [ "$kind" = branch ]; then
      name="$BRANCH_RULESET" id="$branch_id" spec="$branch_spec"
    else
      name="$TAG_RULESET" id="$tag_id" spec="$tag_spec"
    fi
    if [ -n "$id" ]; then
      printf '%s' "$spec" | api --method PUT "repos/$repo/rulesets/$id" --input - --silent >/dev/null \
        || die "Couldn't update ruleset $id, \"$name\".
$(last_error)"
      ok "Updated \"$name\" ($id)"
    else
      id=$(printf '%s' "$spec" | api --method POST "repos/$repo/rulesets" --input - --jq .id) \
        || die "Couldn't create ruleset \"$name\".
$(last_error)"
      ok "Created \"$name\" ($id)"
    fi
    if [ "$kind" = branch ]; then branch_id="$id"; else tag_id="$id"; fi
  done

  api --method PUT "repos/$repo/actions/permissions" -F enabled=false --silent >/dev/null \
    || die "Couldn't disable GitHub Actions for $repo.
$(last_error)"
  ok "Disabled GitHub Actions"

  # ----------------------------------------------------------- checks ----

  step "Checking the lock"
  local actual expected diff_out attempt can_bypass raw
  for kind in branch tag; do
    if [ "$kind" = branch ]; then
      name="$BRANCH_RULESET" id="$branch_id" spec="$branch_spec"
    else
      name="$TAG_RULESET" id="$tag_id" spec="$tag_spec"
    fi
    expected=$(printf '%s' "$spec" | jq -S "$NORMALIZE")
    # A read straight after the write can still return the old value, so a
    # difference is retried before it counts.
    # A failed read is retried too.
    for attempt in 1 2 3 4 5; do
      actual="" can_bypass=""
      if raw=$(api "repos/$repo/rulesets/$id"); then
        can_bypass=$(printf '%s' "$raw" | jq -r '.current_user_can_bypass // "unknown"')
        actual=$(printf '%s' "$raw" | jq -S "$NORMALIZE")
        [ "$actual" != "$expected" ] || break
      fi
      [ "$attempt" -eq 5 ] || sleep 2
    done
    [ -n "$actual" ] || die "Can't read back ruleset $id, \"$name\".
$(last_error)"
    if [ "$actual" != "$expected" ]; then
      diff_out=$(diff <(printf '%s\n' "$expected") <(printf '%s\n' "$actual") || true)
      die "Ruleset $id, \"$name\", isn't what this script set. Lines marked < are expected, > are what GitHub has:
$(printf '%s\n' "$diff_out" | indent)"
    fi
    ok "\"$name\" ($id) matches: every $kind, App $app_id the only bypass"
    [ "$can_bypass" = never ] || die "GitHub says you can bypass \"$name\" ($can_bypass). Only the App should."
  done

  # The rules GitHub applies to the default branch, from every ruleset,
  # including any organisation ruleset. Each must include this script's.
  local applied missing=""
  applied=$(api "repos/$repo/rules/branches/$default_branch?per_page=100" --paginate --jq '.[] | "\(.type) \(.ruleset_id)"') \
    || die "Can't read the rules on $default_branch.
$(last_error)"
  for rule in creation update deletion non_fast_forward; do
    grep -qx "$rule $branch_id" <<<"$applied" || missing="$missing $rule"
  done
  [ -z "$missing" ] || die "GitHub doesn't apply these rules from \"$BRANCH_RULESET\" to $default_branch:$missing"
  ok "GitHub applies every rule to $default_branch"

  local enabled
  for attempt in 1 2 3 4 5; do
    enabled=$(api "repos/$repo/actions/permissions" --jq .enabled) || enabled=""
    [ "$enabled" != false ] || break
    [ "$attempt" -eq 5 ] || sleep 2
  done
  [ "$enabled" = false ] || die "GitHub Actions is still enabled for $repo (got: ${enabled:-no answer})."
  ok "GitHub Actions is disabled"

  # You're an admin and not a bypass actor, so if you can't create a ref,
  # nobody with write access can.
  local head_sha
  head_sha=$(api "repos/$repo/commits/$default_branch" --jq .sha) || die "Can't read $default_branch's head.
$(last_error)"
  expect_rejected "refs/heads/$CHECK_REF_NAME" "$head_sha" branch
  expect_rejected "refs/tags/$CHECK_REF_NAME" "$head_sha" tag

  info ""
  info "${BOLD}$repo is locked.${RESET} Only the $APP_NAME App can change its branches and tags."
}

main "$@"
