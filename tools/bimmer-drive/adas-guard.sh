#!/bin/sh
# Boot guard for the HBAdasMgu LD_PRELOAD hook (libbimmer-sli.so).
#
# Each boot counts as "unconfirmed" until bimmer-drive has seen the hooked process itself run
# with the hook loaded for a while (it then writes 0 to the state file). After 2 unconfirmed
# boots the hook is switched off and STAYS off for this build of the library: the .disabled
# file holds the library's checksum, so only a new build (or deleting that file) arms it again.
# adas-dropin.conf also drops the env file when HBAdasMgu exits with a failure, so a restart
# within the same boot comes up without the hook.

LIB="${BD_GUARD_LIB:-/var/opt/bimmer-drive/current/libbimmer-sli.so}"
DIR="${BD_GUARD_DIR:-/var/opt/bimmer-drive}"
ENVF="${BD_GUARD_ENV:-/run/bimmer-drive-adas.env}"
MARK="${BD_GUARD_MARK:-/tmp/bimmer-sli.hook}"
STATE="$DIR/adas-guard.state"
OFF="$DIR/adas-guard.disabled"

if [ -z "${BD_GUARD_DIR:-}" ]; then
    rm -f "$MARK" "$MARK.tmp" 2>/dev/null
fi

if [ ! -r "$LIB" ]; then
    rm -f "$ENVF"
    exit 0
fi

if command -v sha256sum >/dev/null 2>&1; then
    id=$(sha256sum "$LIB" 2>/dev/null | cut -d' ' -f1)
elif command -v md5sum >/dev/null 2>&1; then
    id=$(md5sum "$LIB" 2>/dev/null | cut -d' ' -f1)
elif command -v shasum >/dev/null 2>&1; then
    id=$(shasum -a 256 "$LIB" 2>/dev/null | cut -d' ' -f1)
else
    id=$(cksum < "$LIB" 2>/dev/null | tr -cd '0-9 ')
fi
[ -n "$id" ] || id=unknown

if [ -r "$OFF" ]; then
    if [ "$(cat "$OFF" 2>/dev/null)" = "$id" ]; then
        rm -f "$ENVF"
        exit 0
    fi
    rm -f "$OFF" "$STATE"
fi

count=0
if [ -r "$STATE" ]; then
    raw=$(tr -cd '0-9' < "$STATE" 2>/dev/null)
    if [ -n "$raw" ]; then
        count=$raw
    fi
fi

mkdir -p "$DIR" 2>/dev/null

if [ "$count" -ge 2 ] 2>/dev/null; then
    if printf '%s\n' "$id" > "$OFF.tmp" 2>/dev/null && mv -f "$OFF.tmp" "$OFF" 2>/dev/null; then
        rm -f "$STATE"
    fi
    rm -f "$ENVF"
    exit 0
fi

next=$((count + 1))
printf '%s\n' "$next" > "$STATE.tmp" 2>/dev/null && mv -f "$STATE.tmp" "$STATE" 2>/dev/null

printf 'LD_PRELOAD=/usr/lib/libschedconfig.so.1:%s\n' "$LIB" > "$ENVF.tmp" 2>/dev/null && chmod 0644 "$ENVF.tmp" 2>/dev/null && mv -f "$ENVF.tmp" "$ENVF" 2>/dev/null
exit 0
