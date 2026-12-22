# This fixed command receives no paths or commands from the workspace.
set -eu
export LC_ALL=C
case "$HOME" in /*) ;; *) exit 1 ;; esac
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
# The client excludes Windows SSH identifications before starting this shell.
# Also avoid uname in a Windows POSIX environment that exports OS.
case "${OS-}" in Windows_NT) printf 'FEOS Windows unknown\n'; exit 0 ;; esac
mode=${1-}
system=$(uname -s)
machine=$(uname -m)
case "$system" in
    Linux) ;;
    Darwin|FreeBSD) printf 'FEOS %s %s\n' "$system" "$machine"; exit 0 ;;
    CYGWIN*|MINGW*|MSYS*) printf 'FEOS Windows %s\n' "$machine"; exit 0 ;;
    *) printf 'FEOS Other %s\n' "$machine"; exit 0 ;;
esac
# The kernel may be 64-bit while /bin/sh and its userspace are 32-bit.
# MIPS routers also use both byte orders with identical uname output.
elf_bytes() {
    if command -v od >/dev/null 2>&1; then
        od -An -tu1 -j "$1" -N "$2" /bin/sh
    else
        hexdump -v -s "$1" -n "$2" -e '1/1 "%u "' /bin/sh
    fi
}
header=$(elf_bytes 4 2)
read -r class endian <<EOF
$header
EOF
case "$machine-$class-$endian" in
    x86_64-2-1|amd64-2-1) arch=amd64 ;;
    i?86-1-1|x86-1-1|x86_64-1-1) arch=x86 ;;
    aarch64-2-1|arm64-2-1) arch=arm64 ;;
    armv6l-1-1|armv7l-1-1|armv8l-1-1|armhf-1-1|aarch64-1-1|arm64-1-1) arch=arm6 ;;
    mips*-1-1|loongson*-1-1) arch=mipsle ;;
    mips*-1-2) arch=mips ;;
    mips*-2-1|loongson*-2-1) arch=mips64le ;;
    loongarch64-2-1|loong64-2-1) arch=loong64 ;;
    *) arch=unsupported ;;
esac
case "$arch" in
    mips|mipsle)
        flag=36
        if test "$arch" = mips; then flag=39; fi
        abi_flags=$(elf_bytes "$flag" 1)
        # EF_MIPS_ABI2 denotes the N32 ABI. The 32-bit builds target O32.
        if test "$((abi_flags & 32))" != 0; then arch=unsupported; fi
        ;;
esac
if test "$mode" = platform; then
    printf 'FEOS Linux %s\n' "$arch"
    exit 0
fi
dir="$HOME/.fairedit"
bin="$dir/faird"
state=missing
version=-
if test -e "$dir" || test -L "$dir"; then
    test ! -L "$dir" && test -d "$dir" || exit 1
    test "$(stat -c %u "$dir")" = "$(id -u)" || exit 1
    test "$(stat -c %a "$dir")" = 700 || exit 1
    if test -e "$bin" || test -L "$bin"; then
        test -f "$bin" && test ! -L "$bin" && test -x "$bin" || exit 1
        state=$(sha256sum < "$bin")
        state=${state%% *}
        label=$("$bin" --version </dev/null) || exit 1
        case "$label" in
            "faird v"*) version=${label#faird } ;;
            *) exit 1 ;;
        esac
    fi
fi
printf 'FE1 %s %s %s\n' "$arch" "$state" "$version"
