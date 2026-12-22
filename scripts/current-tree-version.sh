#!/bin/sh
# Use the UTC committer date and the first six digits of the commit ID.
set -eu
cd "$(dirname "$0")/.."
commit=${1:-HEAD}
label=$(TZ=UTC git log -1 --format='v%cd-%H' --date=format-local:%Y.%m.%d "$commit" --)
printf '%.18s\n' "$label"
