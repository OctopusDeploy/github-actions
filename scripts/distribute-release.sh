#!/usr/bin/env bash
#
# Publishes a package release to its distribution repository, for
# distribute-release.yml:
#
#   scripts/distribute-release.sh <source> <distribution> <package> <version>
#
# <source> is the monorepo checked out at the release tag. <distribution> is
# the distribution repository, checked out on its default branch with every tag
# fetched, and git configured to commit and push as the App.
#
# It replaces the files with exactly action.yml, README.md, CHANGELOG.md,
# LICENSE and dist/, without the README's # x-release-please-major comments,
# and commits them as "Release vX.Y.Z". The latest release goes on the default
# branch. An older one, a backport, follows the release before it and is only
# reachable from its tags. A backport onto a release from before the monorepo
# fails, because that release still has the old workflows. Then it creates vX.Y.Z and moves vX.Y and vX if this
# is the highest release in their line. One atomic push does all of it.
#
# Run it again for the same release and it changes nothing, or finishes what
# an earlier run didn't. It fails if vX.Y.Z already exists with other files.
#
# In GitHub Actions it writes `latest` and `commit` to $GITHUB_OUTPUT.

set -euo pipefail

die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

[ $# -eq 4 ] || die "Usage: scripts/distribute-release.sh <source> <distribution> <package> <version>"
source_dir=$(cd "$1" && pwd)
dist=$2
package=$3
version=$4
package_dir="$source_dir/packages/$package"
tag="v$version"
major="v${version%%.*}"
minor="v${version%.*}"
lib="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/distribute-release.mjs"

git_dist() { git -C "$dist" "$@"; }

branch=$(git_dist symbolic-ref --short -q HEAD) || die "$dist isn't on a branch. Check out its default branch."
branch_head=$(git_dist rev-parse HEAD)

latest="" move_minor="" move_major="" previous=""
while IFS='=' read -r key value; do
  case "$key" in
    latest) latest=$value ;;
    move-minor) move_minor=$value ;;
    move-major) move_major=$value ;;
    previous) previous=$value ;;
  esac
done < <(git_dist tag --list | node "$lib" tags "$version")
[ -n "$latest" ] || die "Couldn't work out which tags to move."

# -------------------------------------------------------------- the commit --

existing=$(git_dist rev-parse -q --verify "refs/tags/$tag^{commit}" || true)
if [ -n "$existing" ]; then
  base=$existing
elif [ "$latest" = true ] || [ -z "$previous" ]; then
  base=$branch_head
else
  base=$(git_dist rev-parse "refs/tags/$previous^{commit}")
fi

# The App can't change workflow files, so its commit can't delete them either.
# They're removed from the default branch with a PR before the first release,
# but tags made before the monorepo still have them, so a backport onto one of
# those can't be distributed. None of the old repositories has ever needed one.
if [ -z "$existing" ] && [ -n "$(git_dist ls-tree --name-only "$base" -- .github/workflows)" ]; then
  [ "$base" != "$branch_head" ] \
    || die "$branch still has .github/workflows/, and the App can't delete workflow files. Remove them from $branch with a PR first."
  die "$tag is a backport onto $previous, which is from before the monorepo and still has .github/workflows/. The App can't delete workflow files, so it can't be distributed."
fi

for file in action.yml README.md CHANGELOG.md dist/index.js; do
  [ -f "$package_dir/$file" ] || die "packages/$package/$file doesn't exist at this release."
done
[ -f "$source_dir/LICENSE" ] || die "LICENSE doesn't exist at this release."

git_dist checkout -q --detach "$base"
git_dist rm -rq --ignore-unmatch -- .
git_dist clean -fdxq
cp "$package_dir/action.yml" "$package_dir/CHANGELOG.md" "$source_dir/LICENSE" "$dist/"
cp -R "$package_dir/dist" "$dist/dist"
sed -E 's/[[:space:]]*#[[:space:]]*x-release-please-major[[:space:]]*$//' "$package_dir/README.md" >"$dist/README.md"
! grep -q 'x-release-please' "$dist/README.md" || die "README.md still has an x-release-please comment that isn't at the end of its line."
git_dist add -A

unexpected=$(git_dist ls-files | grep -v -x -E 'action\.yml|README\.md|CHANGELOG\.md|LICENSE|dist/.+' || true)
[ -z "$unexpected" ] || die "Only the five release paths can be published, but these are staged: $unexpected"

if git_dist diff --cached --quiet "$base"; then
  commit=$base
else
  [ -z "$existing" ] || die "$tag already exists in the distribution repository with different files. Releases are never replaced: release a new version instead."
  git_dist commit -q -m "Release $tag"
  commit=$(git_dist rev-parse HEAD)
fi

# ---------------------------------------------------------------- the push --

refspecs=()
leases=()
[ -n "$existing" ] || {
  refspecs+=("$commit:refs/tags/$tag")
  leases+=("--force-with-lease=refs/tags/$tag:")
}
if [ "$latest" = true ] && [ "$commit" != "$branch_head" ]; then
  git_dist merge-base --is-ancestor "$branch_head" "$commit" \
    || die "$tag is the latest release, but $branch has commits it doesn't have."
  refspecs+=("$commit:refs/heads/$branch")
fi
move() {
  local floating=$1 current
  current=$(git_dist rev-parse -q --verify "refs/tags/$floating" || true)
  [ "$(git_dist rev-parse -q --verify "refs/tags/$floating^{commit}" || true)" != "$commit" ] || return 0
  refspecs+=("$commit:refs/tags/$floating")
  leases+=("--force-with-lease=refs/tags/$floating:$current")
}
[ "$move_minor" != true ] || move "$minor"
[ "$move_major" != true ] || move "$major"

if [ ${#refspecs[@]} -eq 0 ]; then
  echo "Nothing to push: $tag is already distributed."
else
  # The ${a[@]+...} form, because bash 3.2 on macOS treats an empty array as unset.
  git_dist push --quiet --atomic origin ${leases[@]+"${leases[@]}"} "${refspecs[@]}"
  printf 'Pushed %s\n' "${refspecs[@]#*:}"
fi
echo "Latest release: $latest. Previous release: ${previous:-none}."

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  printf 'latest=%s\ncommit=%s\n' "$latest" "$commit" >>"$GITHUB_OUTPUT"
fi
