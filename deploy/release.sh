#!/usr/bin/env bash
# Releases without GitHub Actions: this server tests a new commit of GitHub's main branch itself, and only when every
# test passed gives it to agent-runner-deploy (deploy/auto-deploy.sh). Run as root on the server:
#   deploy/release.sh [commit]    tests and releases the newest commit of main, or this one (also one that failed before)
#   deploy/release.sh install     from now on by itself: every 10 minutes a look for a new commit, and every 6 hours for
#                                 new versions of the agent programs (Codex, Kimi, Antigravity, Claude Agent SDK)
#   deploy/release.sh status      what runs, what waits and what failed
#   deploy/release.sh uninstall   nothing is released by itself any more
# The tests run in a throwaway container with limits, without access to the app's data. What failed is not tried again
# by itself. A new agent program becomes a commit on this server only, on top of main: the server cannot write to
# GitHub (deploy/HANDOVER.md, section 7, says how to bring such commits there).
# Settings of the timer, in /etc/agent-runner/release.env: AGENT_UPDATES=off, AGENT_UPDATES_HOLD=kimi,codex and
# AGENT_UPDATES_MIN_AGE_HOURS=6.
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/agent-runner}"
STATE="${STATE:-/var/lib/agent-runner-release}"
DEPLOYED_FILE="${DEPLOYED_FILE:-/var/lib/agent-runner-deploy/deployed}"
WORK="$STATE/work" # a copy of the code while a release is tested
PINS="$STATE/updates" # the files with the versions of the agent programs while they are updated
FAILED="$STATE/failed" # one log for each commit or agent program that failed
LOG="$STATE/run.log" # what the last run did (last-release.log: the last run that released something)
UNIT=agent-runner-release
IMAGE=agent-runner-release:testing
BOX=agent-runner-release-test
BOT_EMAIL=agent-updates@subcrew.server
# The server runs other sites: at most 4 of its cores and 3 GB, and the lowest share of the CPU when others need it
# (between containers that is what "nice" does between programs).
LIMITS=(--cpus 4 --memory 3g --memory-swap 3g --cpu-shares 64 --pids-limit 2048 --cap-drop ALL
  --security-opt no-new-privileges)
MIN_FREE_GB="${MIN_FREE_GB:-6}"
# shellcheck source=deploy/config.sh
. "$(dirname "$0")/config.sh"

fail() {
  echo "ERROR: $*" >&2
  exit 1
}
say() { echo "$*" | tee -a "$LOG"; }
# The last line of a release, also kept for "status".
finish() {
  say "$*"
  printf '%s %s\n' "$(date '+%F %H:%M')" "$*" >>"$STATE/results.log"
}

[ "$(id -u)" -eq 0 ] || fail "Run this as root."

# The commit that runs now.
deployed() { cat "$DEPLOYED_FILE" 2>/dev/null || git -C "$APP_DIR" rev-parse HEAD; }
# Is commit $2 part of commit $3, in the copy of the code $1?
contains() { git -C "$1" merge-base --is-ancestor "$2" "$3" 2>/dev/null; }

describe() { git -C "$WORK" log -1 --format='%h "%s"' "$1"; }

clean_up() {
  docker rm -f "$BOX" >/dev/null 2>&1 || true
  docker image rm "$IMAGE" >/dev/null 2>&1 || true
  rm -rf "$WORK" "$PINS/node_modules"
}

# Save only the kind and a stable identifier. The CLI queues it in SQLite and
# accepts repeats. Never hold the release lock or wait for Docker to report it.
send_alerts() {
  local file name
  for file in "$STATE"/alert-{release,update}-*; do
    [ -f "$file" ] || continue
    name="${file##*/alert-}"
    timeout -k 2s 15s docker exec agent-runner node src/cli.js alert-failure "${name%%-*}" "${name#*-}" || return 0
    rm -f "$file" || true
  done
}

# A oneshot service stops its children on exit. Give the sender its own
# short-lived unit under the timer. A failed launch leaves the files in place.
retry_alerts() {
  local file
  for file in "$STATE"/alert-*; do
    [ -f "$file" ] || continue
    if [ -n "${INVOCATION_ID:-}" ]; then
      timeout 3s systemd-run --quiet --collect --no-block --setenv="STATE=$STATE" "$APP_DIR/deploy/release.sh" send-alerts && return 0
    fi
    send_alerts
    return 0
  done
}

failure_kind=release
failure_id=preparation
finish_run() {
  local status=$? marker
  if [ "$status" -ne 0 ] && [ "$status" -ne 143 ] && [ -n "$failure_id" ]; then
    # Leave a durable marker before systemd stops the unit. No helper process
    # runs in the foreground or inherits the lock. Never use free-form text.
    [[ "$failure_id" =~ ^[a-zA-Z0-9._-]{1,128}$ ]] || failure_id=preparation
    marker="$STATE/alert-$failure_kind-$failure_id"
    [ -e "$marker" ] || : >"$marker" || true
    retry_alerts </dev/null >/dev/null 2>&1 8>&- &
  fi
  clean_up
  return "$status"
}

# One release at a time. "$1" = wait: after the one that runs now, else leave.
start() {
  local free docker_root
  install -d -m 700 "$STATE" "$FAILED" "$PINS"
  exec 8>"$STATE/lock"
  if ! flock -n 8; then
    if [ "$1" != wait ]; then
      echo "Another release is running now: nothing to do."
      exit 0
    fi
    echo "Waiting for the release that is running now."
    flock 8
  fi
  retry_alerts </dev/null >/dev/null 2>&1 8>&- &
  : >"$LOG"
  # A stop (for example a restart of the server) is no failure of the commit: it leaves before that is written down.
  trap 'exit 143' TERM INT HUP
  trap finish_run EXIT
  clean_up
  docker_root="$(docker info -f '{{.DockerRootDir}}')" || fail "Docker does not answer. Nothing was released."
  free="$(df -Pk "$docker_root" | awk 'NR == 2 { print int($4 / 1048576) }')"
  [ "$free" -ge "$MIN_FREE_GB" ] || fail "Only $free GB of disk space are free, and a release needs $MIN_FREE_GB GB. Nothing was released."
  git clone --quiet --no-checkout "$APP_DIR" "$WORK"
  git -C "$WORK" fetch --quiet "$(git -C "$APP_DIR" remote get-url origin)" +refs/heads/main:refs/remotes/origin/main ||
    fail "GitHub does not answer. Nothing was released."
}

# deploy/run.sh builds the same files again, which then takes seconds (Docker's build cache).
build() {
  docker_pull_with_retries "$(base_image "$WORK")" || echo "WARNING: using the local copy of the base image."
  timeout 60m docker build -t "$IMAGE" "$WORK"
}

# Run the Linux suite as a normal user in a separate folder with none of the image's settings.
# The image has no browser, so the optional Chromium tests run in CI.
# Some tests wait for programs and fail now and then on a busy computer, so files that failed get one second try, one
# at a time. The result names them.
run_tests() {
  # shellcheck disable=SC2016 # expanded inside the container
  git -C "$WORK" archive HEAD | timeout 60m docker run -i --rm --name "$BOX" "${LIMITS[@]}" --no-healthcheck \
    --user 10001:10001 "$IMAGE" env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp/home bash -euo pipefail -c '
      mkdir /tmp/home /tmp/app
      cd /tmp/app
      tar x
      cp -r /app/node_modules .
      npm ci --prefix flow-helper --ignore-scripts --no-audit --no-fund
      npm test 2>&1 | tee /tmp/first-try && exit 0
      files="$(sed -n "s/^test at \(test\/[^:]*\):.*/\1/p" /tmp/first-try | sort -u)"
      [ -n "$files" ]
      echo "Second try:" $files
      node --import ./test/fixtures/test-env.mjs --test --test-concurrency=1 $files'
}

check_agents() {
  timeout 10m docker run --rm --name "$BOX" "${LIMITS[@]}" --network none \
    --tmpfs /data:uid=10001,gid=10001,mode=700 "$IMAGE" node .github/agent-cli-checks.mjs
}

deploy() {
  local commit="$1"
  if contains "$WORK" "$commit" origin/main; then
    agent-runner-deploy "$commit"
  else
    git -C "$APP_DIR" fetch --quiet "$WORK" HEAD && agent-runner-deploy local "$commit"
  fi
}

# Tests and releases what is checked out in $WORK. $1 is the name a failure is remembered by, $2 says what it is.
release() {
  local key="$1" what="$2" commit why="" again
  commit="$(git -C "$WORK" rev-parse HEAD)"
  say "== Building $what" && why="the image could not be built" && build >>"$LOG" 2>&1 &&
    say "== Running all tests" && why="not all tests passed" && run_tests >>"$LOG" 2>&1 &&
    say "== Checking the agent programs" && why="an agent program does not work with the app" && check_agents >>"$LOG" 2>&1 &&
    say "== All passed: releasing" && why="agent-runner-deploy refused it or put the version before back" && deploy "$commit" >>"$LOG" 2>&1 &&
    why=""
  if [ -z "$why" ]; then
    rm -f "$FAILED/$key.log"
    again="$(sed -n 's/^Second try: \(.*\)/ (on the second try: \1)/p' "$LOG")"
    finish "OK: $what passed all tests$again and is live."
    cp "$LOG" "$STATE/last-release.log"
    return 0
  fi
  tail -n 60 "$LOG"
  finish "FAILED: $what was not released: $why. Log: $FAILED/$key.log"
  cp "$LOG" "$FAILED/$key.log"
  return 1
}

# Tests and releases commit $1 of main, with the agent updates on top that only this server has. Where main has changed
# the same lines since then, main wins; the next look for agent updates brings anything newer back.
release_main() {
  local main="$1" now="$2" update what log
  failure_id="$main"
  git -C "$WORK" checkout --quiet --detach "$main"
  for update in $(git -C "$WORK" rev-list --reverse --author="$BOT_EMAIL" "$main..$now" 2>/dev/null); do
    commit_as_bot cherry-pick "$update" >>"$LOG" 2>&1 || git -C "$WORK" cherry-pick --skip >>"$LOG" 2>&1
  done
  what="$(describe "$main")"
  if [ "$(git -C "$WORK" rev-parse HEAD)" != "$main" ]; then what="$what with this server's agent updates"; fi
  release "$main" "$what"
  rm -f "$STATE/updates-checked"
  # Earlier commits that failed are part of this one, which passed.
  for log in "$FAILED"/*.log; do
    if contains "$WORK" "$(basename "$log" .log)" "$main"; then rm -f "$log"; fi
  done
}

commit_as_bot() { git -C "$WORK" -c user.name="Subcrew server" -c user.email="$BOT_EMAIL" "$@"; }

# Updates the first agent program that has a newer version, on top of what runs now. The next run takes the next one.
update_agents() {
  local now="$1" key subject
  failure_kind=update
  failure_id="check-$now"
  if [ "$(git -C "$APP_DIR" rev-parse HEAD)" != "$now" ]; then
    echo "The version in $APP_DIR was changed by hand, so agent programs are not updated before the next release."
    return 0
  fi
  git -C "$WORK" checkout --quiet --detach "$now"
  rm -f "$PINS/update"
  # npm works on copies, in a container that sees nothing else.
  cp "$WORK"/{Dockerfile,package.json,package-lock.json,scripts/agent-updates.mjs} "$PINS/"
  if ! timeout 30m docker run --rm --name "$BOX" "${LIMITS[@]}" -v "$PINS:/updates" -w /updates -e HOME=/tmp \
    -e AGENT_UPDATES_STATE=/updates -e AGENT_UPDATES_FAILED="$(ls "$FAILED")" \
    -e AGENT_UPDATES_HOLD="${AGENT_UPDATES_HOLD:-}" -e AGENT_UPDATES_MIN_AGE_HOURS="${AGENT_UPDATES_MIN_AGE_HOURS:-}" \
    "$(base_image "$WORK")" node agent-updates.mjs --apply >>"$LOG" 2>&1; then
    [ -s "$PINS/update" ] || fail "The look for new agent programs did not work. Log: $LOG"
    key="$(head -n 1 "$PINS/update")"
    failure_id="$key"
    finish "FAILED: $key was not released: its files could not be prepared. Log: $FAILED/$key.log"
    cp "$LOG" "$FAILED/$key.log"
    return 1
  fi
  if [ ! -s "$PINS/update" ]; then
    { echo "No newer agent programs." && { grep '^Not checked: ' "$LOG" || true; }; } | tee "$STATE/updates-checked"
    return 0
  fi
  { read -r key && read -r subject; } <"$PINS/update"
  failure_id="$key"
  cp "$PINS"/{Dockerfile,package.json,package-lock.json} "$WORK/"
  commit_as_bot commit --quiet -am "$subject"
  release "$key" "$(describe HEAD)"
}

by_hand() {
  local now main
  if [ -n "$1" ] && ! [[ "$1" =~ ^[0-9a-f]{7,40}$ ]]; then fail "Usage: deploy/release.sh [commit] | install | status | uninstall"; fi
  start wait
  failure_id="" # Invalid manual input is not a failed release.
  now="$(deployed)"
  main="$(git -C "$WORK" rev-parse --verify --quiet "${1:-origin/main}^{commit}")" || fail "There is no commit $1."
  contains "$WORK" "$main" origin/main || fail "$1 is not on GitHub's main branch."
  if contains "$WORK" "$main" "$now"; then
    echo "Up to date: ${main:0:7} is live already."
    return 0
  fi
  release_main "$main" "$now"
}

by_timer() {
  local now main
  start leave
  now="$(deployed)"
  main="$(git -C "$WORK" rev-parse origin/main)"
  if ! contains "$WORK" "$main" "$now" && [ ! -e "$FAILED/$main.log" ]; then
    release_main "$main" "$now"
  elif [ "${AGENT_UPDATES:-on}" != off ] && [ -z "$(find "$STATE/updates-checked" -mmin -360 2>/dev/null)" ]; then
    update_agents "$now"
  else
    echo "Nothing new."
  fi
}

status_it() {
  local now main log
  now="$(deployed)"
  echo "Runs now: $(git -C "$APP_DIR" log -1 --format='%h "%s"' "$now")"
  git -C "$APP_DIR" fetch --quiet origin main || echo "GitHub does not answer now, so this is what was known before:"
  main="$(git -C "$APP_DIR" rev-parse origin/main)"
  if contains "$APP_DIR" "$main" "$now"; then
    echo "GitHub's main: ${main:0:7}, released."
  elif [ -e "$FAILED/$main.log" ]; then
    echo "GitHub's main: ${main:0:7} FAILED and is not released. It is not tried again by itself. Once more: $0 ${main:0:7}"
  else
    echo "GitHub's main: ${main:0:7}, not released yet."
  fi
  if [ -e "$STATE/lock" ] && ! flock -n "$STATE/lock" true; then echo "A release is running now. Its log: $LOG"; fi
  if systemctl is-active --quiet "$UNIT.timer" 2>/dev/null; then
    echo "By itself: on, next look $(systemctl show -p NextElapseUSecRealtime --value "$UNIT.timer")."
  else
    echo "By itself: off (on with: $0 install)."
  fi
  if [ -e "$STATE/updates-checked" ]; then
    echo "Last look for agent programs, $(date -r "$STATE/updates-checked" '+%F %H:%M'):"
    listed <"$STATE/updates-checked"
  fi
  echo "Agent updates that only this server has, not GitHub:"
  git -C "$APP_DIR" log --author="$BOT_EMAIL" --format='%h %s' "origin/main..$now" | listed
  echo "Failed, and not tried again by itself (to allow an agent program again, delete its log):"
  for log in "$FAILED"/*.log; do
    if [ -e "$log" ]; then echo "$(date -r "$log" '+%F %H:%M') $(grep '^FAILED: ' "$log" | tail -n 1)"; fi
  done | listed
  echo "Last results:"
  { tail -n 5 "$STATE/results.log" 2>/dev/null || true; } | listed
}
listed() { sed 's/^/  /' | grep . || echo "  none"; }

install_it() {
  command -v systemctl >/dev/null 2>&1 || fail "This needs systemd."
  command -v agent-runner-deploy >/dev/null 2>&1 || fail "Set up deploy/auto-deploy.sh first (deploy/HANDOVER.md, section 7)."
  # The installed copy may be older and not know "local", which the agent updates need.
  install -m 755 -o root -g root "$APP_DIR/deploy/auto-deploy.sh" "$(command -v agent-runner-deploy)"
  cat >"/etc/systemd/system/$UNIT.service" <<EOF
[Unit]
Description=Subcrew: test and release what is new
Wants=network-online.target
After=network-online.target docker.service

[Service]
Type=oneshot
Environment=HOME=/root
EnvironmentFile=-/etc/agent-runner/release.env
ExecStart=$APP_DIR/deploy/release.sh timer
Nice=10
EOF
  cat >"/etc/systemd/system/$UNIT.timer" <<EOF
[Unit]
Description=Subcrew: look for something new every 10 minutes

[Timer]
OnCalendar=*:0/10
RandomizedDelaySec=60

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  systemctl enable --quiet --now "$UNIT.timer"
  echo "OK: this server tests and releases new commits of main by itself now. See: $0 status"
}

uninstall_it() {
  systemctl disable --quiet --now "$UNIT.timer" 2>/dev/null || true
  rm -f "/etc/systemd/system/$UNIT.service" "/etc/systemd/system/$UNIT.timer"
  systemctl daemon-reload
  echo "OK: nothing is released by itself any more. A release that is running now still ends. The logs stay in $STATE."
}

case "${1:-}" in
  install) install_it ;;
  uninstall) uninstall_it ;;
  status) status_it ;;
  timer) by_timer ;;
  send-alerts) send_alerts ;;
  *) by_hand "${1:-}" ;;
esac
