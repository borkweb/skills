#!/usr/bin/env bash
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DISPATCH="$SCRIPT_DIR/dispatch.sh"
PARENT_TMPDIR="${TMPDIR:-/tmp}"
SUITE_ROOT=$(mktemp -d "$PARENT_TMPDIR/test-dispatch-args.XXXXXX") || exit 1

cleanup() {
  rm -rf "$SUITE_ROOT"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

export TMPDIR="$SUITE_ROOT/tmp"
WORK="$SUITE_ROOT/work"
REPO="$SUITE_ROOT/repo"
BLOCK="$SUITE_ROOT/block.md"
HANDOFF="$SUITE_ROOT/handoff.md"
EMPTY_BLOCK="$SUITE_ROOT/empty-block.md"
BLOCK_DIR="$SUITE_ROOT/block-dir"
UNREADABLE_BLOCK="$SUITE_ROOT/unreadable-block.md"
OUTPUT="$SUITE_ROOT/output"
STUB_BIN="$SUITE_ROOT/bin"
STUB_CALLS="$SUITE_ROOT/stub-calls"
mkdir -p "$TMPDIR" "$WORK" "$REPO" "$BLOCK_DIR" "$STUB_BIN" "$SUITE_ROOT/home"
# Every launcher dispatch.sh could reach is a stub that records its call. With the real PATH,
# a broken dry-run guard would start a real builder in the host's tmux or herdr session.
for tool in codex claude opencode pi grok agy gemini herdr tmux osascript node; do
  printf '#!/bin/sh\nprintf "%%s\\n" "$0 $*" >> "%s"\nexit 0\n' "$STUB_CALLS" > "$STUB_BIN/$tool"
  chmod +x "$STUB_BIN/$tool"
done
printf '{}\n' > "$SUITE_ROOT/config.json"
printf 'builder block\n' > "$BLOCK"
printf 'handoff\n' > "$HANDOFF"
: > "$EMPTY_BLOCK"
printf 'unreadable\n' > "$UNREADABLE_BLOCK"
chmod 000 "$UNREADABLE_BLOCK"
cd "$WORK" || exit 1

passed=0
failed=0
LAST_STATUS=0
LAST_OUTPUT=""
LAST_SIDE_EFFECT=0

count_launches() {
  find "$TMPDIR" -name 'offload-launch.*' -print | wc -l | tr -d '[:space:]'
}

count_markers() {
  find "$SUITE_ROOT" -name '*.builder' -print | wc -l | tr -d '[:space:]'
}

run_dispatch() {
  local before_launches before_markers after_launches after_markers
  before_launches=$(count_launches)
  before_markers=$(count_markers)
  rm -f "$STUB_CALLS"
  # A scrubbed environment: no TMUX or HERDR_ENV from the host, a temp HOME and config, stub launchers.
  env -i PATH="$STUB_BIN:/usr/bin:/bin" HOME="$SUITE_ROOT/home" TMPDIR="$TMPDIR" \
    BORKWEB_SKILLS_CONFIG="$SUITE_ROOT/config.json" OFFLOAD_DRY_RUN=1 \
    bash "$DISPATCH" "$@" > "$OUTPUT" 2>&1
  LAST_STATUS=$?
  LAST_OUTPUT=$(cat "$OUTPUT")
  after_launches=$(count_launches)
  after_markers=$(count_markers)
  LAST_SIDE_EFFECT=0
  if [ "$after_launches" -ne "$before_launches" ] ||
     [ "$after_markers" -ne "$before_markers" ] ||
     [ -s "$STUB_CALLS" ]; then
    LAST_SIDE_EFFECT=1
  fi
}

# A refusal exits 2 with no side effect, names its own reason and prints the usage line.
# Every validation failure exits 2, so the status alone cannot tell one check from another.
refused_with() {
  [ "$LAST_STATUS" -eq 2 ] &&
    [ "$LAST_SIDE_EFFECT" -eq 0 ] &&
    [[ "$LAST_OUTPUT" == *"$1"* ]] &&
    [[ "$LAST_OUTPUT" == *"Usage: dispatch.sh"* ]]
}

record() {
  local name="$1" ok="$2"
  if [ "$ok" -eq 0 ]; then
    echo "ok $name"
    passed=$((passed + 1))
  else
    echo "not ok $name"
    failed=$((failed + 1))
  fi
}

case_flag_shaped_arg() {
  run_dispatch --handoff "$HANDOFF" --block "$BLOCK"
  refused_with "dispatch: '--handoff' looks like a flag; dispatch.sh takes positional args only"
}

case_too_few_args() {
  run_dispatch
  refused_with "dispatch: expected 4 or 5 positional arguments; got 0" || return 1
  run_dispatch "$REPO"
  refused_with "dispatch: expected 4 or 5 positional arguments; got 1"
}

case_too_many_args() {
  run_dispatch "$REPO" "$BLOCK" "$HANDOFF" session extra sixth
  refused_with "dispatch: expected 4 or 5 positional arguments; got 6"
}

case_bad_repo() {
  run_dispatch "$SUITE_ROOT/missing-repo" "$BLOCK" "$HANDOFF" session
  refused_with "dispatch: repo directory not found: $SUITE_ROOT/missing-repo"
}

case_bad_block() {
  run_dispatch "$REPO" "$SUITE_ROOT/missing-block.md" "$HANDOFF" session
  refused_with "dispatch: block file not found or not a regular file: $SUITE_ROOT/missing-block.md" || return 1
  run_dispatch "$REPO" "$BLOCK_DIR" "$HANDOFF" session
  refused_with "dispatch: block file not found or not a regular file: $BLOCK_DIR" || return 1
  run_dispatch "$REPO" "$EMPTY_BLOCK" "$HANDOFF" session
  refused_with "dispatch: block file is empty: $EMPTY_BLOCK" || return 1
  if [ ! -r "$UNREADABLE_BLOCK" ]; then
    run_dispatch "$REPO" "$UNREADABLE_BLOCK" "$HANDOFF" session
    refused_with "dispatch: block file not readable: $UNREADABLE_BLOCK" || return 1
  fi
}

case_block_equals_handoff() {
  run_dispatch "$REPO" "$HANDOFF" "$HANDOFF" session
  refused_with "dispatch: block file and handoff file must be different paths"
}

case_sid_is_a_path() {
  run_dispatch "$REPO" "$BLOCK" "$HANDOFF" path/to/session
  refused_with "dispatch: session id must not contain '/': path/to/session"
}

case_dry_run_happy_path() {
  local expected_repo expected_block expected_handoff
  expected_repo=$(cd -P "$REPO" && pwd)
  expected_block="$(cd -P "${BLOCK%/*}" && pwd)/${BLOCK##*/}"
  expected_handoff="$(cd -P "${HANDOFF%/*}" && pwd)/${HANDOFF##*/}"
  run_dispatch "$REPO" "$BLOCK" "$HANDOFF" session
  [ "$LAST_STATUS" -eq 0 ] &&
    [ "$LAST_SIDE_EFFECT" -eq 0 ] &&
    [[ "$LAST_OUTPUT" == *"REPO=$expected_repo"* ]] &&
    [[ "$LAST_OUTPUT" == *"BLOCK=$expected_block"* ]] &&
    [[ "$LAST_OUTPUT" == *"HANDOFF=$expected_handoff"* ]] &&
    [[ "$LAST_OUTPUT" == *"SID=session"* ]]
}

case_flag_shaped_arg
record flag-shaped-arg "$?"
case_too_few_args
record too-few-args "$?"
case_too_many_args
record too-many-args "$?"
case_bad_repo
record bad-repo "$?"
case_bad_block
record bad-block "$?"
case_block_equals_handoff
record block-equals-handoff "$?"
case_sid_is_a_path
record sid-is-a-path "$?"
case_dry_run_happy_path
record dry-run-happy-path "$?"

echo "TESTS: $passed passed, $failed failed"
[ "$failed" -eq 0 ]
