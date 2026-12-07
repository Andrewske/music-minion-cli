#!/usr/bin/env bash
#
# e2e-process-death.sh — cold start after the app process died while LOCAL
# playback ran in the background (offline plan, index.js headless boot path).
#
# Maestro can't kill a process mid-flow (its killApp is `am kill`, a no-op on
# a process holding a playing foreground service), so this script runs part 1,
# kills the app from adb, then runs part 2:
#
#   crash      `am crash`: the process dies like an OOM/LMK kill or a native
#              crash. Android restarts the sticky playback service in a new
#              process with no Activity (headless index.js). Part 2 then opens
#              the app on top of that process.
#   force-stop `am force-stop` while backgrounded (Settings > Force stop; no
#              service restart). Part 2 cold-starts the app.
#
# Hermetic backend only (part 2 hands playback back to the server). Same
# preconditions as 11_offline_local.yml: Zouth files under /sdcard/Music and
# hermetic/setup_local_music.yml run since the last clearState.
#
# Usage: ./scripts/e2e-process-death.sh [crash|force-stop|all]   (default all)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FLOWS="$SCRIPT_DIR/../.maestro/hermetic/process_death"
APP=com.musicminion.app

export ANDROID_HOME="${ANDROID_HOME:-$HOME/Android/Sdk}"
export PATH="$PATH:$ANDROID_HOME/platform-tools:$HOME/.maestro/bin"
export MAESTRO_CLI_NO_ANALYTICS=1
export MAESTRO_DRIVER_STARTUP_TIMEOUT="${MAESTRO_DRIVER_STARTUP_TIMEOUT:-120000}"
ANDROID_SERIAL="${ANDROID_SERIAL:-$(adb devices | grep -o '^emulator-[0-9]*' | head -1)}"
[ -n "$ANDROID_SERIAL" ] || { echo "error: no emulator attached" >&2; exit 1; }
export ANDROID_SERIAL

die() { echo "error: $*" >&2; exit 1; }
app_pid() { adb shell pidof "$APP" 2>/dev/null | tr -d '\r' || true; }
flow() { maestro --device "$ANDROID_SERIAL" test "$FLOWS/$1"; sleep 3; }

# Waits up to $2 s for the app's pid to differ from $1 (empty = no process).
wait_pid_change() {
  local old="$1" i
  for ((i = 0; i < $2; i++)); do
    [ "$(app_pid)" != "$old" ] && return 0
    sleep 1
  done
  return 1
}

kill_crash() {
  local pid
  pid="$(app_pid)"
  [ -n "$pid" ] || die "app not running after part 1"
  adb shell am kill "$APP"
  [ "$(app_pid)" = "$pid" ] || echo "note: am kill killed pid $pid (expected a no-op with a playing FGS)"
  adb shell am crash "$APP"
  wait_pid_change "$pid" 20 || die "process $pid survived am crash"
  wait_pid_change "" 20 || die "playback service was not restarted after the crash"
  sleep 5
  adb shell dumpsys activity activities | grep -q "$APP/.MainActivity" \
    && die "MainActivity is up: the restart was not headless"
  echo "ok: pid $pid crashed; service restarted headless as pid $(app_pid)"
}

kill_force_stop() {
  adb shell am force-stop "$APP"
  [ -z "$(app_pid)" ] || die "app still running after force-stop"
  echo "ok: force-stopped"
}

run_case() {
  echo "▶ process death: $1"
  flow start_local_background.yml
  "kill_${1//-/_}"
  flow resume_paused.yml
}

case "${1:-all}" in
  crash|force-stop) run_case "$1" ;;
  all) run_case crash; run_case force-stop ;;
  *) die "unknown case: $1 (crash|force-stop|all)" ;;
esac
