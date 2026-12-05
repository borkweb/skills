#!/usr/bin/env bash
# Launch a builder session seeded with a builder-block file, full-auto and
# launched from the repo dir. The builder HARNESS comes from the borkweb-skills
# config via harness.mjs (ordered failover chain, quota-aware); a candidate that
# cannot be launched falls through to the next. Frontend priority per candidate:
# herdr tab (inside a herdr TUI) -> tmux window -> Terminal.app (macOS) -> headless.
# Inside herdr the chain does NOT continue: a herdr tab is the only correct
# frontend there, so a failed `tab create` exits non-zero rather than quietly
# relocating the builder outside the tab model (set OFFLOAD_ALLOW_NON_HERDR=1 to
# restore the old fall-through).
# Interactive frontends run a generated launch script so no env/prompt has to be
# escaped through the frontend's quoting layers.
# Usage: dispatch.sh <repo_dir> <block_file> <handoff_path> <session_id> [<profile-spec>]
#   profile-spec (optional): harness[:model[:effort]] — bypasses config resolution.
# Sidecars beside the handoff: "$HANDOFF.builder" (live builder pid),
#   "$HANDOFF.activity" (paths whose writes prove the builder is alive) and
#   "$HANDOFF.pane" (frontend=, pane=, tab=, harness= of the launched builder, so
#   dispatch-slice.sh can send a corrective into the warm pane without parsing
#   the human-facing launch line).
# Builder environment: the builder is the user's own agent, so it keeps the user's environment
#   (an auth key still reaches it) minus two things. CLAUDE_CODE_SESSION_ID, CODEX_SESSION_ID and ANTIGRAVITY_CONVERSATION_ID
#   are always dropped, and OFFLOAD_HANDOFF / OFFLOAD_SESSION_ID are always this dispatch's own
#   values. WAYSTONE_READONLY=1 is always set, so waystone (a separate tool) only reads. BORK_RUN_DIR
#   and BORK_RUN_ID travel together and survive only while the run is live (run-env.sh
#   env_run_dir_live: the directory exists and run.json is not done or failed); a dead run's
#   pointers are dropped. Headless subshells and the generated launch script both do
#   this. Under herdr or tmux the harness runs in the new tab's shell, whose own environment
#   comes from the herdr or tmux server, so the launch script sets or unsets the pair itself.
# OFFLOAD_BUILDER_MCP (claude builders): "none" (default) launches with no MCP
#   servers (--strict-mcp-config and an empty --mcp-config), so the builder does
#   not boot the machine's MCP fleet or carry its tool schemas on every turn;
#   "inherit" keeps the user's MCP configuration; a path loads exactly that
#   --mcp-config file.
set -euo pipefail

usage() {
  printf '%s\n' \
    'Usage: dispatch.sh <repo_dir> <block_file> <handoff_path> <session_id> [<profile-spec>]' \
    '  profile-spec (optional): harness[:model[:effort]] — bypasses config resolution.' >&2
}

validation_error() {
  echo "$1" >&2
  usage
  exit 2
}

resolve_existing_path() {
  local path="$1" dir base link
  while [ -L "$path" ]; do
    link=$(readlink "$path")
    if [[ "$link" = /* ]]; then
      path="$link"
    else
      case "$path" in
        */*) path="${path%/*}/$link" ;;
        *) path="$link" ;;
      esac
    fi
  done
  case "$path" in
    */*)
      dir="${path%/*}"
      base="${path##*/}"
      [ -n "$dir" ] || dir="/"
      ;;
    *)
      dir="."
      base="$path"
      ;;
  esac
  dir=$(cd -P -- "$dir" 2>/dev/null && pwd) || return 1
  printf '%s/%s\n' "${dir%/}" "$base"
}

validate_args() {
  local arg handoff_parent

  for arg in "$@"; do
    case "$arg" in
      -*)
        validation_error "dispatch: '$arg' looks like a flag; dispatch.sh takes positional args only"
        ;;
    esac
  done

  if [ "$#" -lt 4 ] || [ "$#" -gt 5 ]; then
    validation_error "dispatch: expected 4 or 5 positional arguments; got $#"
  fi

  REPO="$1"
  BLOCK="$2"
  HANDOFF="$3"
  SID="$4"
  OVERRIDE="${5:-}"

  [ -d "$REPO" ] ||
    validation_error "dispatch: repo directory not found: $REPO"
  [ -f "$BLOCK" ] ||
    validation_error "dispatch: block file not found or not a regular file: $BLOCK"
  [ -r "$BLOCK" ] ||
    validation_error "dispatch: block file not readable: $BLOCK"
  [ -s "$BLOCK" ] ||
    validation_error "dispatch: block file is empty: $BLOCK"
  [ -f "$HANDOFF" ] ||
    validation_error "dispatch: handoff file not found or not a regular file: $HANDOFF"

  case "$HANDOFF" in
    */*)
      handoff_parent="${HANDOFF%/*}"
      [ -n "$handoff_parent" ] || handoff_parent="/"
      ;;
    *) handoff_parent="." ;;
  esac
  [ -d "$handoff_parent" ] && [ -w "$handoff_parent" ] ||
    validation_error "dispatch: handoff parent directory not writable: $handoff_parent"

  RESOLVED_REPO=$(cd -P -- "$REPO" 2>/dev/null && pwd) ||
    validation_error "dispatch: could not resolve repo directory: $REPO"
  RESOLVED_BLOCK=$(resolve_existing_path "$BLOCK") ||
    validation_error "dispatch: could not resolve block file: $BLOCK"
  RESOLVED_HANDOFF=$(resolve_existing_path "$HANDOFF") ||
    validation_error "dispatch: could not resolve handoff file: $HANDOFF"

  [ "$RESOLVED_BLOCK" != "$RESOLVED_HANDOFF" ] ||
    validation_error "dispatch: block file and handoff file must be different paths"
  [ -n "$SID" ] ||
    validation_error "dispatch: session id must not be empty"
  case "$SID" in
    */*) validation_error "dispatch: session id must not contain '/': $SID" ;;
  esac
}

validate_args "$@"

if [ "${OFFLOAD_DRY_RUN:-}" = "1" ]; then
  printf 'REPO=%s\nBLOCK=%s\nHANDOFF=%s\nSID=%s\n' \
    "$RESOLVED_REPO" "$RESOLVED_BLOCK" "$RESOLVED_HANDOFF" "$SID"
  exit 0
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=run-env.sh
. "$SCRIPT_DIR/run-env.sh"

# Candidate lines: harness<TAB>model<TAB>effort<TAB>permissionMode<TAB>command
# ('-' = unset), best-first — the harness.mjs `select --plain` contract.
if [ -n "$OVERRIDE" ]; then
  IFS=: read -r o_h o_m o_e <<< "$OVERRIDE"
  CANDIDATES=$(printf '%s\t%s\t%s\t-\t-\n' "$o_h" "${o_m:--}" "${o_e:--}")
else
  CANDIDATES=$(node "$SCRIPT_DIR"/harness.mjs select --plain)
fi

# --- deterministic turn-end wiring ------------------------------------------
# The builder harness itself reports the moment it stops and waits for input, so
# a blocked builder wakes the architect in seconds instead of relying on anyone
# noticing. Codex: its `notify` hook fires on agent-turn-complete; we install a
# wrapper that touches "$HANDOFF.turn-ended" (watched by wait-for-ready.sh) and
# chains to whatever notify the user already configured. Claude: Stop and
# Notification hooks via --settings do the same. Other harnesses (agy included: it reads hooks only
# from ~/.gemini/config/hooks.json or the workspace's .agents/hooks.json) fall back to the bridge's
# idle/timeout backstops.

# The user's own codex notify argv (config.toml `notify = [...]`), one element
# per line, so installing our hook chains rather than replaces it.
codex_user_notify() {
  local cfg="${CODEX_HOME:-$HOME/.codex}/config.toml" line
  [ -f "$cfg" ] || return 0
  line=$(grep -m1 -E '^[[:space:]]*notify[[:space:]]*=' "$cfg" 2>/dev/null) || return 0
  printf '%s\n' "$line" | grep -oE '"[^"]*"' | sed 's/^"//;s/"$//'
}

# TOML override value for `codex -c`: our wrapper first, then the user's argv.
codex_notify_toml() {
  local arr el
  arr=$(printf '"%s","%s","%s"' bash "$SCRIPT_DIR/notify-turn-ended.sh" "$HANDOFF")
  while IFS= read -r el; do
    [ -n "$el" ] || continue
    arr="$arr,\"$el\""
  done < <(codex_user_notify)
  printf 'notify=[%s]' "$arr"
}

# Claude settings JSON for the builder. Notification (a permission prompt) means "builder stopped and
# needs input": it touches "$HANDOFF.turn-ended" and nothing else. Stop (turn over) is ONE hook entry
# that first runs the local-gate check (stop-gates.mjs: the frozen `L<n>: local:` gates of $OFFLOAD_HANDOFF,
# the check `ready` runs) and then, only when the stop is allowed, touches the same marker. Exit 2
# stays 2 (a red gate sends the builder back), so a blocked stop never wakes the architect, and the
# touch cannot run before the gates finish: sibling Stop entries would run in parallel. Any other exit of
# the check (a crash, a missing script) still touches and lets the stop through. The timeout is
# in seconds and has to outlast the check's own deadline (LOCAL_GATES_DEADLINE_S in handoff.mjs, 840).
# The JSON is built by node so a handoff path with a quote or a space stays valid, and each path is
# single-quoted for /bin/sh. Interactive and headless claude builders both pass it as --settings.
read -r -d '' SETTINGS_JS <<'JS' || true
const [nodeBin, hook, doc] = process.argv.slice(1);
const q = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
const touch = `touch ${q(`${doc}.turn-ended`)}`;
const stop = `${q(nodeBin)} ${q(hook)}; rc=$?; [ "$rc" -eq 2 ] && exit 2; ${touch}`;
process.stdout.write(JSON.stringify({ hooks: {
  Stop: [{ hooks: [{ type: 'command', command: stop, timeout: 900 }] }],
  Notification: [{ hooks: [{ type: 'command', command: touch }] }],
} }));
JS
claude_hook_settings() {
  node -e "$SETTINGS_JS" "$(command -v node || echo node)" "$SCRIPT_DIR/stop-gates.mjs" "$HANDOFF"
}

# Fresh session id for a claude builder, so its transcript path is known before
# launch. Empty when no generator exists (the sidecar then falls back).
new_uuid() {
  if command -v uuidgen >/dev/null 2>&1; then
    uuidgen | tr '[:upper:]' '[:lower:]'
  elif [ -r /proc/sys/kernel/random/uuid ]; then
    cat /proc/sys/kernel/random/uuid
  fi
}

# Claude Code's transcript dir for a cwd: every non-alphanumeric byte becomes
# '-' (/Users/me/.hermes -> -Users-me--hermes). Names past 200 chars are
# truncated and hashed by Claude, which we cannot reproduce — fail instead.
claude_project_dir() {
  local enc
  enc=$(printf '%s' "$1" | sed 's/[^A-Za-z0-9]/-/g')
  [ "${#enc}" -le 200 ] || return 1
  printf '%s/.claude/projects/%s\n' "$HOME" "$enc"
}

# Activity sidecar for the wait bridge's idle detector: a session log that grows
# whenever the builder streams model output distinguishes "working but
# CPU-quiet" from "stopped". It must name logs ONLY the builder writes — the
# whole harness log root also takes every other open session's writes
# (including the architect's own), so a stopped builder never read as idle and
# only surfaced at the 7200s timeout. Nothing discriminating -> no sidecar (the
# bridge falls back to its CPU heuristic).
#   claude: the transcript for the pinned --session-id (plus its subagents dir);
#           without an id, the cwd's transcript dir unless the architect shares it.
#   codex:  a `codex-rollouts` rule — rollouts started after now whose
#           session_meta cwd is the builder's repo (resolved by the bridge).
write_activity_sidecar() {
  local h="$1" pdir="" here root since
  rm -f "$HANDOFF.activity"
  case "$h" in
    claude)
      pdir=$(claude_project_dir "$RESOLVED_REPO") || return 0
      if [ -n "$BUILDER_SID" ]; then
        printf '%s\n' "$pdir/$BUILDER_SID.jsonl" "$pdir/$BUILDER_SID" > "$HANDOFF.activity"
        return 0
      fi
      here=$(pwd -P 2>/dev/null || true)
      [ "$RESOLVED_REPO" != "$here" ] || return 0
      [ "$RESOLVED_REPO" != "${CLAUDE_PROJECT_DIR:-}" ] || return 0
      printf '%s\n' "$pdir" > "$HANDOFF.activity"
      ;;
    codex)
      root="${CODEX_HOME:-$HOME/.codex}/sessions"
      [ -d "$root" ] || return 0
      # The bridge matches the cwd as a literal JSON string; skip paths JSON
      # would escape rather than risk a rule that never matches.
      case "$RESOLVED_REPO$REPO" in *'"'*|*\\*|*$'\t'*) return 0 ;; esac
      since=$(date +%Y-%m-%dT%H-%M-%S)
      {
        printf 'codex-rollouts\t%s\t%s\t%s\n' "$root" "$since" "$RESOLVED_REPO"
        # `codex exec -C "$REPO"` may record the path as given, not resolved.
        [ "$REPO" = "$RESOLVED_REPO" ] ||
          printf 'codex-rollouts\t%s\t%s\t%s\n' "$root" "$since" "$REPO"
      } > "$HANDOFF.activity"
      ;;
  esac
}

# The verified interactive launch command per harness (prompt = block contents).
# MCP flags for a claude builder, escaped once for the generated launch script.
claude_mcp_flags() {
  case "${OFFLOAD_BUILDER_MCP:-none}" in
    inherit) printf '' ;;
    none) printf -- '--strict-mcp-config --mcp-config %s ' "$(printf %q '{"mcpServers":{}}')" ;;
    *) printf -- '--strict-mcp-config --mcp-config %s ' "$(printf %q "$OFFLOAD_BUILDER_MCP")" ;;
  esac
}

# Same flags as an argv array, for the headless path that execs claude directly.
claude_mcp_argv() {
  CLAUDE_MCP_ARGV=()
  case "${OFFLOAD_BUILDER_MCP:-none}" in
    inherit) ;;
    none) CLAUDE_MCP_ARGV=(--strict-mcp-config --mcp-config '{"mcpServers":{}}') ;;
    *) CLAUDE_MCP_ARGV=(--strict-mcp-config --mcp-config "$OFFLOAD_BUILDER_MCP") ;;
  esac
}

# Where the builder lives, for dispatch-slice.sh's corrective path and the board.
write_pane_sidecar() {
  [ -n "$HANDOFF" ] || return 0
  printf 'frontend=%s\npane=%s\ntab=%s\nharness=%s\n' "$1" "$2" "$3" "$4" > "$HANDOFF.pane"
}

# Session-only agy settings (--settings is never saved): trust the builder's repo, so a fresh
# worktree does not stop the builder at agy's trust-this-folder prompt. Built by node so a path
# with a quote stays valid JSON.
agy_settings() {
  node -e 'process.stdout.write(JSON.stringify({trustedWorkspaces: [...new Set(process.argv.slice(1))]}))' \
    "$RESOLVED_REPO" "$REPO"
}

# claude defaults to --permission-mode auto: routine work auto-approves, genuinely
# risky commands still gate, and the builder tab is watchable so a rare prompt is
# answerable (the wait bridge's timeout is the backstop). permissionMode in the
# config profile overrides it.
interactive_cmd() {
  # shellcheck disable=SC2016  # single quotes are deliberate: $(cat ...) expands in the builder pane, not here
  local h="$1" model="$2" effort="$3" pmode="$4" m="" e="" pm="auto"
  [ "$model" != "-" ] && m="$model"
  [ "$effort" != "-" ] && e="$effort"
  [ "$pmode" != "-" ] && pm="$pmode"
  case "$h" in
    codex)
      printf 'codex %s%s--config %s --dangerously-bypass-approvals-and-sandbox "$(cat %s)"' \
        "${m:+-m $(printf %q "$m") }" \
        "${e:+--config model_reasoning_effort=$(printf %q "$e") }" \
        "$(printf %q "$(codex_notify_toml)")" \
        "$(printf %q "$BLOCK")" ;;
    claude)
      # The MCP flags sit before --settings on purpose: --mcp-config is variadic
      # and would swallow the prompt if it came last.
      printf 'claude --permission-mode %s %s%s--settings %s %s"$(cat %s)"' \
        "$(printf %q "$pm")" "${m:+--model $(printf %q "$m") }" \
        "$(claude_mcp_flags)" \
        "$(printf %q "$(claude_hook_settings)")" \
        "${BUILDER_SID:+--session-id $BUILDER_SID }" "$(printf %q "$BLOCK")" ;;
    opencode)
      printf 'OPENCODE_CONFIG_CONTENT=%s opencode %s--prompt "$(cat %s)"' \
        "$(printf %q '{"permission":{"*":"allow"}}')" \
        "${m:+--model $(printf %q "$m") }" "$(printf %q "$BLOCK")" ;;
    pi)
      printf 'pi %s"$(cat %s)"' "${m:+--model $(printf %q "$m") }" "$(printf %q "$BLOCK")" ;;
    grok)
      printf 'grok --always-approve %s"$(cat %s)"' \
        "${m:+--model $(printf %q "$m") }" "$(printf %q "$BLOCK")" ;;
    agy)
      # -i starts the session with the prompt and keeps it open, so the tab stays answerable.
      # A profile permissionMode maps to agy's --mode; with none, permission gates are off.
      if [ "$pmode" != "-" ]; then pm="--mode $(printf %q "$pmode")"; else pm="--dangerously-skip-permissions"; fi
      printf 'agy %s --settings %s %s%s-i "$(cat %s)"' \
        "$pm" "$(printf %q "$(agy_settings)")" \
        "${m:+--model $(printf %q "$m") }" "${e:+--effort $(printf %q "$e") }" \
        "$(printf %q "$BLOCK")" ;;
    *) return 1 ;;
  esac
}

# Substitute the block path into a raw `command` template from the config.
build_custom() {
  local template="$1"
  printf '%s' "${template//__PROMPT_FILE__/$(printf %q "$BLOCK")}"
}

# The run pointers a builder may keep: dropped here (in a headless builder's own subshell) unless
# the run they name is live. Session pointers are dropped by the `unset` beside each call.
scrub_run_pointers() { env_run_dir_live || unset BORK_RUN_DIR BORK_RUN_ID; return 0; }

# Builders run with their permission gates off, so they get no credential they do not need
# (review-criteria class 2). Unset every exported variable whose name has a secret word as a whole
# `_`-separated part (TOKEN, SECRET, PASSWORD, API_KEY, ACCESS_KEY, PRIVATE_KEY, CREDENTIALS...):
# GITHUB_PERSONAL_ACCESS_TOKEN and AWS_SECRET_ACCESS_KEY go, TOKENIZERS_PARALLELISM stays.
# Kept: the model-provider credentials a harness authenticates with (ANTHROPIC_, CLAUDE_, OPENAI_,
# CODEX_, XAI_, GROK_, OPENROUTER_, GEMINI_), OFFLOAD_*, and every name in OFFLOAD_BUILDER_PASS_ENV
# (space-separated) for a gate that needs one. SSH_AUTH_SOCK stays: builders sign their commits.
# OFFLOAD_BUILDER_ENV=inherit turns the scrub off. The interactive launch script carries a copy of
# this function (declare -f), because a herdr or tmux tab starts from the server's environment.
scrub_builder_secrets() {
  [ "${OFFLOAD_BUILDER_ENV:-scrub}" = inherit ] && return 0
  local n re='(^|_)(TOKEN|TOKENS|SECRET|SECRETS|PASSWORD|PASSWD|PASS|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|AUTH_?KEY|CREDENTIAL|CREDENTIALS)(_|$)'
  local keep=" ${OFFLOAD_BUILDER_PASS_ENV:-} "
  for n in $(compgen -e); do
    case "$n" in ANTHROPIC_*|CLAUDE_*|OPENAI_*|CODEX_*|XAI_*|GROK_*|OPENROUTER_*|GEMINI_*|OFFLOAD_*) continue ;; esac
    case "$keep" in *" $n "*) continue ;; esac
    [[ "$n" =~ $re ]] && unset "$n"
  done
  return 0
}

# Headless form per harness; fails for interactive-only harnesses (pi, grok)
# unless the profile carries a raw command. claude -p cannot answer permission
# prompts, so auto mode would strand the run — headless claude keeps full bypass.
run_headless() {
  local h="$1" model="$2" effort="$3" custom="$4" out m="" e=""
  [ "$model" != "-" ] && m="$model"
  [ "$effort" != "-" ] && e="$effort"
  # Register this run as the live builder for the handoff; clear on exit so a
  # later dispatch's guard sees it finish (parity with the interactive path).
  [ -n "$MARKER" ] && { echo $$ > "$MARKER"; trap 'rm -f "$MARKER"' EXIT; }
  out=$(mktemp -t offload-result.XXXXXX) && mv "$out" "$out.md" && out="$out.md"
  case "$h" in
    codex)
      ( cd "$REPO" && unset CLAUDE_CODE_SESSION_ID CODEX_SESSION_ID ANTIGRAVITY_CONVERSATION_ID && scrub_run_pointers && scrub_builder_secrets && OFFLOAD_HANDOFF="$HANDOFF" OFFLOAD_SESSION_ID="$SID" WAYSTONE_READONLY=1 \
          codex exec ${m:+-m "$m"} ${e:+--config "model_reasoning_effort=$e"} \
            --dangerously-bypass-approvals-and-sandbox -C "$REPO" \
            --output-last-message "$out" - < "$BLOCK" ) ;;
    claude)
      claude_mcp_argv
      # --mcp-config is variadic: it swallows every following non-flag token, so
      # it must never sit directly before the prompt. A flag always follows here.
      ( cd "$REPO" && unset CLAUDE_CODE_SESSION_ID CODEX_SESSION_ID ANTIGRAVITY_CONVERSATION_ID && scrub_run_pointers && scrub_builder_secrets && OFFLOAD_HANDOFF="$HANDOFF" OFFLOAD_SESSION_ID="$SID" WAYSTONE_READONLY=1 \
          claude -p --dangerously-skip-permissions ${CLAUDE_MCP_ARGV[@]+"${CLAUDE_MCP_ARGV[@]}"} \
            --settings "$(claude_hook_settings)" --output-format text ${m:+--model "$m"} \
            ${BUILDER_SID:+--session-id "$BUILDER_SID"} "$(cat "$BLOCK")" > "$out" ) ;;
    opencode)
      ( cd "$REPO" && unset CLAUDE_CODE_SESSION_ID CODEX_SESSION_ID ANTIGRAVITY_CONVERSATION_ID && scrub_run_pointers && scrub_builder_secrets && OFFLOAD_HANDOFF="$HANDOFF" OFFLOAD_SESSION_ID="$SID" WAYSTONE_READONLY=1 \
          opencode run ${m:+--model "$m"} "$(cat "$BLOCK")" > "$out" ) ;;
    agy)
      ( cd "$REPO" && unset CLAUDE_CODE_SESSION_ID CODEX_SESSION_ID ANTIGRAVITY_CONVERSATION_ID && scrub_run_pointers && scrub_builder_secrets && OFFLOAD_HANDOFF="$HANDOFF" OFFLOAD_SESSION_ID="$SID" WAYSTONE_READONLY=1 \
          agy -p --dangerously-skip-permissions --settings "$(agy_settings)" --output-format text \
            ${m:+--model "$m"} ${e:+--effort "$e"} "$(cat "$BLOCK")" > "$out" ) ;;
    *)
      [ "$custom" = "-" ] && return 1
      ( cd "$REPO" && unset CLAUDE_CODE_SESSION_ID CODEX_SESSION_ID ANTIGRAVITY_CONVERSATION_ID && scrub_run_pointers && scrub_builder_secrets && OFFLOAD_HANDOFF="$HANDOFF" OFFLOAD_SESSION_ID="$SID" WAYSTONE_READONLY=1 \
          bash -c "$(build_custom "$custom")" > "$out" ) ;;
  esac && { write_pane_sidecar headless "" "" "$h"; echo "dispatch: ran $h headless; builder's final message at $out"; }
}

# Write a self-contained launch script (cd + env + harness command). Everything
# is escaped once here; the frontends only ever run `bash <launch>`.
# When a builder MARKER is set, the script records its own pid to the marker and
# clears it on exit (so a later dispatch can tell a live builder from a finished
# one) — which requires NOT exec'ing the harness, so the EXIT trap survives to
# clean up. With no marker it exec's as before.
make_launch() {
  local cmd="$1" f
  f=$(mktemp -t offload-launch.XXXXXX) && mv "$f" "$f.sh" && f="$f.sh"
  {
    echo '#!/usr/bin/env bash'
    echo "cd $(printf %q "$REPO")"
    echo "export OFFLOAD_HANDOFF=$(printf %q "$HANDOFF")"
    # Claude Code replaces CLAUDE_CODE_SESSION_ID with the builder's own id inside
    # its tool calls; handoff.mjs reads the architect's id from here instead.
    echo "export OFFLOAD_SESSION_ID=$(printf %q "$SID")"
    echo "export WAYSTONE_READONLY=1"
    echo "unset CLAUDE_CODE_SESSION_ID CODEX_SESSION_ID ANTIGRAVITY_CONVERSATION_ID"
    # The tab starts from the herdr or tmux server's environment, not this one, so the scrub
    # runs in the tab. This dispatch's settings for it travel with the script.
    [ -n "${OFFLOAD_BUILDER_ENV:-}" ] && echo "export OFFLOAD_BUILDER_ENV=$(printf %q "$OFFLOAD_BUILDER_ENV")"
    [ -n "${OFFLOAD_BUILDER_PASS_ENV:-}" ] && echo "export OFFLOAD_BUILDER_PASS_ENV=$(printf %q "$OFFLOAD_BUILDER_PASS_ENV")"
    declare -f scrub_builder_secrets
    echo "scrub_builder_secrets"
    # The tab shell's own BORK_RUN_DIR/BORK_RUN_ID may be stale (herdr and tmux hand a new tab
    # the server's environment), so this dispatch decides: its live pair, else neither.
    if env_run_dir_live; then
      echo "export BORK_RUN_DIR=$(printf %q "$BORK_RUN_DIR")"
      if [ -n "${BORK_RUN_ID:-}" ]; then echo "export BORK_RUN_ID=$(printf %q "$BORK_RUN_ID")"; else echo "unset BORK_RUN_ID"; fi
    else
      echo "unset BORK_RUN_DIR BORK_RUN_ID"
    fi
    if [ -n "$MARKER" ]; then
      printf 'echo $$ > %s\n' "$(printf %q "$MARKER")"
      printf 'trap %s EXIT\n' "$(printf %q "rm -f $MARKER")"
      echo "$cmd"
    else
      echo "exec $cmd"
    fi
  } > "$f"
  echo "$f"
}

# Pull the new pane's id out of `herdr tab create` JSON. Prefer jq; fall back to a
# sed scrape of the root_pane object so a missing jq doesn't break dispatch.
parse_pane_id() {
  if command -v jq >/dev/null 2>&1; then
    jq -r '.result.root_pane.pane_id // empty'
  else
    sed -n 's/.*"root_pane":{[^}]*"pane_id":"\([^"]*\)".*/\1/p'
  fi
}

# Pull the new TAB's id out of `herdr tab create` JSON. A response carrying a pane
# but no tab id is not a new tab — reporting it as one is how a builder ends up
# somewhere other than where the dispatch line claims.
parse_tab_id() {
  if command -v jq >/dev/null 2>&1; then
    jq -r '.result.tab.tab_id // .result.root_pane.tab_id // empty'
  else
    sed -n 's/.*"tab":{[^}]*"tab_id":"\([^"]*\)".*/\1/p'
  fi
}

# Scrape the workspace_id out of `herdr pane current` JSON (socket fallback used only
# when the injected env var is absent). Same jq-then-sed shape as parse_pane_id.
parse_workspace_id() {
  if command -v jq >/dev/null 2>&1; then
    jq -r '.result.pane.workspace_id // empty'
  else
    sed -n 's/.*"workspace_id":"\([^"]*\)".*/\1/p'
  fi
}

# Try the interactive frontends for one candidate's launch script.
# Returns 0 when a frontend accepted the launch, 1 when none is available.
launch_interactive() {
  local launch="$1" h="$2"
  # herdr TUI: create a dedicated tab and run the launch script in its pane. Only
  # taken when actually inside a herdr session (HERDR_ENV) with the CLI available.
  if [ -n "${HERDR_ENV:-}" ] && command -v herdr >/dev/null 2>&1; then
    # Land the builder tab in THIS session's workspace, not herdr's active/default
    # one. herdr injects HERDR_WORKSPACE_ID into every pane; fall back to the
    # current pane's workspace over the socket if it is somehow unset.
    local workspace="${HERDR_WORKSPACE_ID:-}" pane tab out err rc
    [ -z "$workspace" ] && workspace=$(herdr pane current --current 2>/dev/null | parse_workspace_id)
    err=$(mktemp -t herdr-tab-err 2>/dev/null) || err=""
    out=$(herdr tab create ${workspace:+--workspace "$workspace"} --cwd "$REPO" \
      --label builder --no-focus 2>"${err:-/dev/null}")
    rc=$?
    pane=$(printf '%s' "$out" | parse_pane_id)
    tab=$(printf '%s' "$out" | parse_tab_id)
    # Require a tab id, not just a pane: a pane without a new tab means the
    # builder did NOT get its own tab, however the call exited.
    if [ "$rc" -eq 0 ] && [ -n "$pane" ] && [ -n "$tab" ]; then
      if herdr pane run "$pane" "bash $(printf %q "$launch")" >/dev/null 2>>"${err:-/dev/null}"; then
        [ -n "$err" ] && rm -f "$err"
        write_pane_sidecar herdr "$pane" "$tab" "$h"
        echo "dispatch: launched $h in new herdr tab $tab (workspace ${workspace:-?}, root pane $pane) — switch with your herdr tab navigation."
        return 0
      fi
      # Nothing is running in that tab and nothing ever will be. Leaving it open
      # accumulates empty "builder" tabs across retries, and an empty tab labeled
      # builder is exactly what the ledger's pane check trusts — clean it up.
      if herdr tab close "$tab" >/dev/null 2>&1; then
        echo "dispatch: herdr tab $tab was created but 'pane run' failed — closed the empty tab." >&2
      else
        echo "dispatch: herdr tab $tab was created but 'pane run' failed, and closing the empty tab failed too — close it by hand." >&2
      fi
    fi
    # Inside a herdr session a herdr tab is the ONLY correct frontend. The old
    # code fell through to `tmux new-window` here, which puts the builder outside
    # herdr's tab model entirely — it surfaces as a stray pane in the active
    # workspace view — while still printing a cheerful launch line. Silent
    # relocation is worse than a failed dispatch: the architect then watches the
    # wrong place and the bridge reports never-started. Fail loudly instead.
    echo "dispatch: FAILED to open a herdr tab in workspace ${workspace:-<unresolved>} (herdr exit $rc, tab='${tab:-none}', pane='${pane:-none}')." >&2
    [ -n "$err" ] && [ -s "$err" ] && sed 's/^/dispatch:   herdr: /' "$err" >&2
    [ -n "$err" ] && rm -f "$err"
    if [ -z "${OFFLOAD_ALLOW_NON_HERDR:-}" ]; then
      echo "dispatch:   refusing to fall back to tmux/Terminal/headless from inside herdr — the builder would land outside your tabs." >&2
      echo "dispatch:   fix the herdr error above and re-dispatch, or set OFFLOAD_ALLOW_NON_HERDR=1 to allow the old fallback chain." >&2
      exit 1
    fi
    echo "dispatch:   OFFLOAD_ALLOW_NON_HERDR set — falling back to tmux/Terminal/headless." >&2
  fi
  if [ -n "${TMUX:-}" ] && command -v tmux >/dev/null 2>&1; then
    # -P -F prints the new window's target so a corrective can be sent into it.
    local target
    target=$(tmux new-window -c "$REPO" -n builder -P -F '#{session_name}:#{window_index}' "bash $(printf %q "$launch")") || return 1
    write_pane_sidecar tmux "$target" "" "$h"
    echo "dispatch: launched $h in new tmux window 'builder' — switch with your tmux prefix + window number."
    return 0
  fi
  if [ "$(uname)" = "Darwin" ] && command -v osascript >/dev/null 2>&1; then
    # launch is an mktemp path (no spaces/quotes), safe to embed in the AppleScript string.
    osascript -e "tell application \"Terminal\" to do script \"bash ${launch}\""
    write_pane_sidecar terminal "" "" "$h"
    echo "dispatch: launched $h in a new Terminal.app window."
    return 0
  fi
  return 1
}

waiter_handoff_from_command() {
  local command="$1" first second
  local -a argv=()
  read -r -a argv <<< "$command"
  [ "${#argv[@]}" -gt 0 ] || return 1
  first="${argv[0]##*/}"
  second="${argv[1]:-}"
  case "$first" in
    wait-for-ready.sh)
      [ "${#argv[@]}" -gt 1 ] || return 1
      printf '%s\n' "${argv[1]}"
      return 0
      ;;
    bash|sh|zsh)
      [ "${second##*/}" = "wait-for-ready.sh" ] || return 1
      [ "${#argv[@]}" -gt 2 ] || return 1
      printf '%s\n' "${argv[2]}"
      return 0
      ;;
  esac
  return 1
}

stop_existing_bridges() {
  local candidate_pid command bridge_handoff
  [ -n "$HANDOFF" ] || return 0
  while read -r candidate_pid command; do
    [ -n "${candidate_pid:-}" ] || continue
    if ! bridge_handoff=$(waiter_handoff_from_command "$command"); then
      continue
    fi
    [ "$bridge_handoff" = "$HANDOFF" ] || continue
    if kill "$candidate_pid" 2>/dev/null; then
      echo "dispatch: stopped existing wait bridge for this handoff (pid $candidate_pid)"
    fi
  done < <(ps -axo pid=,command= 2>/dev/null)
}

# One handoff owns at most one builder. Refuse to launch a duplicate while a
# prior builder for this handoff is still alive — the failure mode where a
# second builder races the first and corrupts a freeze. The marker holds the
# live builder's pid; a stale marker (dead pid) is cleared and we proceed.
# OFFLOAD_FORCE=1 replaces a running builder instead of refusing.
MARKER=""
if [ -n "$HANDOFF" ]; then
  MARKER="$HANDOFF.builder"
  if [ -f "$MARKER" ]; then
    OLD_PID=$(cat "$MARKER" 2>/dev/null || true)
    if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
      if [ "${OFFLOAD_FORCE:-}" = "1" ]; then
        echo "dispatch: OFFLOAD_FORCE=1 — replacing running builder (pid $OLD_PID)" >&2
        kill "$OLD_PID" 2>/dev/null || true
        sleep 1
        kill -9 "$OLD_PID" 2>/dev/null || true
        rm -f "$MARKER"
      else
        echo "dispatch: a builder is already running for this handoff (pid $OLD_PID)." >&2
        echo "dispatch: stop it first, or set OFFLOAD_FORCE=1 to replace it — refusing to launch a duplicate." >&2
        exit 2
      fi
    else
      rm -f "$MARKER"  # stale marker from a builder that already exited
    fi
  fi
fi

stop_existing_bridges

# A turn-end marker left by the previous slice's builder is stale — the wake it
# signaled was already delivered. Clear it so the new slice starts clean.
[ -n "$HANDOFF" ] && rm -f "$HANDOFF.turn-ended" "$HANDOFF.pane"

LAUNCHED=""
while IFS=$'\t' read -r h m e pm custom; do
  [ -n "$h" ] || continue
  # A fresh id per candidate: a failed attempt must not own the next one's log.
  BUILDER_SID=""
  [ "$h" = "claude" ] && [ "${custom:--}" = "-" ] && BUILDER_SID=$(new_uuid)
  if [ "${custom:--}" != "-" ]; then
    CMD=$(build_custom "$custom")
  elif ! command -v "$h" >/dev/null 2>&1; then
    echo "dispatch: $h not on PATH; trying next candidate" >&2
    continue
  elif ! CMD=$(interactive_cmd "$h" "$m" "$e" "${pm:--}"); then
    echo "dispatch: no launch template for '$h'; trying next candidate" >&2
    continue
  fi
  write_activity_sidecar "$h"
  LAUNCH=$(make_launch "$CMD")
  if launch_interactive "$LAUNCH" "$h"; then LAUNCHED="$h"; break; fi
  if run_headless "$h" "$m" "$e" "${custom:--}"; then LAUNCHED="$h"; break; fi
  echo "dispatch: $h could not be launched headless; trying next candidate" >&2
done <<< "$CANDIDATES"

[ -n "$LAUNCHED" ] || { echo "dispatch: no configured harness could be launched" >&2; exit 1; }
