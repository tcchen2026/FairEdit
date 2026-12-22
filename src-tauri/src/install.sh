# Arguments are the bundled digest, pinned previous digest or missing, and build label.
set -eu
export LC_ALL=C PATH=/usr/bin:/bin:/usr/sbin:/sbin
umask 077
case "$HOME" in /*) ;; *) exit 1 ;; esac
dir="$HOME/.fairedit"
bin="$dir/faird"
if test ! -e "$dir"; then mkdir -m 700 "$dir"; fi
test ! -L "$dir" && test -d "$dir" || exit 1
test "$(stat -c %u "$dir")" = "$(id -u)" || exit 1
test "$(stat -c %a "$dir")" = 700 || exit 1
digest() {
    sum=$(sha256sum < "$1")
    printf '%s' "${sum%% *}"
}
tmp=$(mktemp "$dir/.upload.XXXXXXXX")
lock=
stamp=
cleanup() {
    rm -f "$tmp"
    if test -n "$stamp"; then rm -f "$stamp"; fi
    if test -n "$lock"; then rmdir "$lock"; fi
}
trap cleanup EXIT
trap 'exit 1' INT HUP TERM
gzip -dc > "$tmp"
test "$(digest "$tmp")" = "$1" || exit 1
chmod 700 "$tmp"
test "$("$tmp" --version </dev/null)" = "faird $3" || exit 1
# Hold the lock only for the final recheck and atomic publication. Small
# BusyBox systems commonly lack flock, so use an exclusive directory there.
if command -v flock >/dev/null 2>&1; then
    exec 9<"$dir"
    flock -w 5 9
else
    mkdir "$dir/.install-lock"
    lock="$dir/.install-lock"
fi
if test "$2" = missing; then
    ln -T "$tmp" "$bin"
else
    test -f "$bin" && test ! -L "$bin" && test "$(digest "$bin")" = "$2" || exit 1
    test -f "$dir/.managed" && test ! -L "$dir/.managed" || exit 1
    test "$(cat "$dir/.managed")" = "$2" || exit 1
    mv -fT "$tmp" "$bin"
fi
stamp=$(mktemp "$dir/.stamp.XXXXXXXX")
printf '%s\n' "$1" > "$stamp"
mv -fT "$stamp" "$dir/.managed"
printf 'FE1 installed\n'
