# herdr helpers for zsh. This file is safe to load on a machine without herdr:
# hw and ht check for herdr when you run them.

# The agents directory of this repo, found from this file's real location.
typeset -g _HW_AGENTS=${${(%):-%x}:A:h:h:h}/agents

# hw [-o pi|claude] [-m MODEL] [-r ROLE] [dir] [label]: make a herdr workspace
# for agent work.
# ht [-o pi|claude] [-m MODEL] [-r ROLE] [dir] [label]: make a tab in the
# current herdr workspace for agent work. Run it inside herdr.
#
# Both make the same layout:
#
#   +----------------+          +----------------+------+
#   | nvim           |          | nvim           | side |
#   +--------+-------+   --->   +--------+-------+      |
#   | orch   | dev   |          | orch   | dev   |      |
#   +--------+-------+          +--------+-------+------+
#
# agent-role opens dev right of the orchestrator. The side column appears when
# the first of pm, qa, reviewer, mutant, or clerk starts, and goes away when
# the last stops.
#
# An option wins over its environment variable, which wins over the default:
#   -o, --orchestrator  HW_ORCHESTRATOR  default: pi    (pi or claude)
#   -m, --model         HW_MODEL         default: the orchestrator's own
#
# With -r ROLE the lower pane is not an orchestrator. It runs that one role
# agent in chat mode (agent-role ROLE --chat), named <prefix>-ROLE, with the
# focus. Role agents are always Pi, so -o claude is refused. -m is then the
# preset of the role.
hw() { _herdr_agent_layout hw "$@" }
ht() { _herdr_agent_layout ht "$@" }

# The agent name prefix for a tab: its id in lower case, with ":" as "-".
# Agent names allow only letters, digits, "_" and "-". Example: wT:t2 -> wt-t2.
_herdr_agent_prefix() { print -r -- ${(L)1//:/-} }

_herdr_agent_layout() {
  emulate -L zsh
  local cmd=$1 what
  shift
  case $cmd in
    hw) what="a herdr workspace" ;;
    ht) what="a tab in the current herdr workspace" ;;
  esac
  local -a o_orch o_model o_role o_help o_team
  zparseopts -D -E -F -- o:=o_orch -orchestrator:=o_orch m:=o_model -model:=o_model \
    r:=o_role -role:=o_role -team:=o_team h=o_help -help=o_help || return 1
  if (( $#o_help )); then
    cat <<EOF
usage: $cmd [--team TEAM] [-o pi|claude] [-m MODEL] [-r ROLE] [dir] [label]

Make $what for agent work: nvim at the top, the
orchestrator below it. Role agents open with agent-role.
hw makes a new workspace. ht makes a new tab in the current workspace, and
works only inside herdr.

  -o, --orchestrator  pi or claude.
                      Default: \$HW_ORCHESTRATOR (now: ${HW_ORCHESTRATOR:-not set}), else pi.
  --team TEAM         Named model lineup; workers inherit it in this new tab.
                      List: agent-role --list-teams
  -m, --model         The orchestrator's model.
                      Precedence: explicit -m > HW_MODEL > team assignment >
                      orchestrator's own default.
                      HW_MODEL is now: ${HW_MODEL:-not set}.
                      pi:     provider/id, with an optional :thinking level,
                              or a preset name of the agent-roles config.
                              Examples: anthropic/claude-opus-5-5,
                              openrouter/z-ai/glm-5.3:high, strong.
                              List: pi --list-models
                      claude: an alias or a model id, with no provider.
                              Examples: sonnet, opus, claude-sonnet-5-5.
  -r, --role          Chat with one role agent (dev, reviewer, qa, pm, mutant,
                      clerk) in the lower pane. There is no orchestrator. -m
                      is then the preset of the role, and -o claude is
                      refused.
  dir                 The working directory. Default: the current directory.
  label               The label. Default: the directory name.
  -h, --help          Show this help.

Examples:
  $cmd
  $cmd ~/src/my-project my-project
  $cmd -o claude -m sonnet
  $cmd -m anthropic/claude-sonnet-5-5:high
  $cmd -r pm
EOF
    return 0
  fi

  local kind=${${o_orch[-1]:-${HW_ORCHESTRATOR:-pi}}#=}
  local model=${${o_model[-1]:-${HW_MODEL:-}}#=}
  local dir=${${1:-$PWD}:A}
  local label=${2:-${dir:t}}
  local role=${${o_role[-1]:-}#=}
  local team=${${o_team[-1]:-}#=}
  local -a team_args
  [[ -z $team ]] || team_args=(--team "$team")
  local reply tab top orch out i prompt
  local -a args

  case $kind in
    pi | claude) ;;
    *) print -u2 "$cmd: unknown orchestrator: $kind (use pi or claude)"; return 1 ;;
  esac
  if [[ -n $role ]]; then
    [[ $role =~ '^[A-Za-z0-9_-]+$' ]] || { print -u2 "$cmd: bad role name: $role"; return 1 }
    # Only an explicit -o claude is an error: HW_ORCHESTRATOR names the
    # orchestrator, and there is none here.
    [[ ${${o_orch[-1]:-}#=} != claude ]] ||
      { print -u2 "$cmd: role agents are always Pi, so -o claude does not work with -r"; return 1 }
    (( $+commands[agent-role] )) || { print -u2 "$cmd: agent-role is not on your PATH"; return 1 }
  fi
  (( $+commands[herdr] )) || { print -u2 "$cmd: herdr is not installed"; return 1 }
  (( $+commands[jq] )) || { print -u2 "$cmd: jq is not installed"; return 1 }
  herdr status server 2>/dev/null | grep -q '^status: running' ||
    { print -u2 "$cmd: the herdr server is not running. Start herdr first, outside tmux."; return 1 }
  [[ -d $dir ]] || { print -u2 "$cmd: no such directory: $dir"; return 1 }
  if [[ $cmd == ht ]]; then
    [[ ${HERDR_ENV:-} == 1 && -n ${HERDR_WORKSPACE_ID:-} ]] ||
      { print -u2 "ht: run ht inside a herdr pane, or use hw"; return 1 }
  fi

  # New tabs never inherit a caller's tab context. Validate the selected
  # member through the launcher before workspace/tab creation.
  if [[ -n $team ]]; then
    (( $+commands[agent-role] )) || { print -u2 "$cmd: agent-role is not on your PATH"; return 1 }
    local selected=${role:-orchestrator}
    local -a preflight
    preflight=("$selected" --validate --cwd "$dir" "${team_args[@]}")
    [[ -z $model ]] || preflight+=(--preset "$model")
    [[ -z $role ]] && preflight+=(--client "$kind")
    [[ -z $role ]] || preflight+=(--chat)
    HERDR_TAB_ID= HERDR_PANE_ID= agent-role "${preflight[@]}" >/dev/null || return 1
  fi

  if [[ -z $role && -z $team ]]; then
    # The orchestrator's extra prompt: its role, the writing style, then the
    # commit message rules. Only the orchestrator gets the role and the style.
    # Role agents get the commit rules from agent-role.
    prompt=${XDG_CACHE_HOME:-$HOME/.cache}/agent-roles/orchestrator.md
    local commits=$_HW_AGENTS/shared/COMMITS.md
    mkdir -p ${prompt:h}
    [[ -f $commits ]] ||
      print -u2 "$cmd: note: $commits is missing, so the orchestrator gets no commit message rules."
    { cat $_HW_AGENTS/shared/ORCHESTRATOR.md && print && cat $_HW_AGENTS/shared/STYLE.md &&
      { [[ ! -f $commits ]] || { print && cat $commits } } } >| $prompt 2>/dev/null
    # For pi, a preset name of the agent-roles config gives its model. Any
    # other value goes to pi as it is.
    if [[ $kind == pi && -n $model && $model != */* ]]; then
      local config=${AGENT_ROLES_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/agent-roles/config.json}
      model=$(jq -r --arg p "$model" '.presets[$p] // $p' "$config" 2>/dev/null || print -r -- "$model")
    fi
    [[ -n $model ]] && args+=(--model "$model")
    # A Pi orchestrator wakes when a role agent replies (async replies), so it
    # does not wait in the foreground. Claude Code has no such extension.
    [[ $kind == pi && -f $_HW_AGENTS/pi/extensions/orch-wake.ts ]] &&
      args+=(-e $_HW_AGENTS/pi/extensions/orch-wake.ts)
    # A Pi orchestrator checks its commit messages (commit-guard.ts).
    if [[ $kind == pi ]]; then
      if [[ -f $_HW_AGENTS/pi/extensions/commit-guard.ts ]]; then
        args+=(-e $_HW_AGENTS/pi/extensions/commit-guard.ts)
      else
        print -u2 "$cmd: note: $_HW_AGENTS/pi/extensions/commit-guard.ts is missing, so the orchestrator does not check its commit messages."
      fi
    fi
    if [[ -s $prompt ]]; then
      case $kind in
        pi) args+=(--append-system-prompt "$prompt") ;;
        claude) args+=(--append-system-prompt-file "$prompt") ;;
      esac
    fi
  fi

  case $cmd in
    hw) reply=$(herdr workspace create --cwd "$dir" --label "$label" --focus) || return ;;
    ht) reply=$(herdr tab create --workspace "$HERDR_WORKSPACE_ID" --cwd "$dir" \
          --label "$label" --focus) || return ;;
  esac
  tab=$(jq -er '.result.root_pane.tab_id' <<<"$reply") &&
    top=$(jq -er '.result.root_pane.pane_id' <<<"$reply") ||
    { print -u2 "$cmd: unexpected reply: $reply"; return 1 }

  # Only this creation boundary may discard a previous incarnation's binding.
  if (( $+commands[agent-role] )); then
    HERDR_TAB_ID=$tab agent-role --init-fresh-tab || return 1
  else
    print -u2 "$cmd: agent-role unavailable; cannot clear any stale tab team context"
  fi

  # herdr names the first tab of a new workspace "1". Auto-namers treat a
  # numeric name as unnamed and overwrite it, so name the tab before any agent
  # starts. ht already passes --label to herdr tab create. A failed rename only
  # warns, like pane run and pane rename.
  if [[ $cmd == hw ]]; then
    herdr tab rename "$tab" main >/dev/null ||
      print -u2 "$cmd: warning: could not rename tab $tab"
  fi

  orch=$(herdr pane split "$top" --direction down --cwd "$dir" --no-focus |
    jq -er '.result.pane.pane_id') || { print -u2 "$cmd: orchestrator split failed"; return 1 }
  herdr pane run "$top" nvim >/dev/null

  if [[ -n $team && -z $role ]]; then
    local -a launch
    launch=(orchestrator --client "$kind" "${team_args[@]}" --pane "$orch" --cwd "$dir")
    [[ -z $model ]] || launch+=(--preset "$model")
    HERDR_ENV=1 HERDR_TAB_ID=$tab HERDR_PANE_ID=$orch agent-role "${launch[@]}" >/dev/null || return 1
    [[ ${HERDR_ENV:-} == 1 ]] || print "$cmd: $label ($tab) is ready. Open herdr to see it."
    return 0
  fi

  if [[ -n $role ]]; then
    # agent-role takes the tab and the calling pane from the environment, and
    # needs HERDR_ENV=1. Without them it would use the caller's tab: the name
    # prefix, the side column and --models would point at the wrong tab. hw can
    # also run outside herdr, where HERDR_ENV is not set.
    # --cwd records DIR, where the pane runs. Without it agent-role records the
    # directory that you run hw from, and --restart opens the agent there.
    HERDR_ENV=1 HERDR_TAB_ID=$tab HERDR_PANE_ID=$orch agent-role $role --chat --focus \
      --pane $orch --cwd "$dir" ${model:+--preset $model} "${team_args[@]}" >/dev/null ||
      { print -u2 "$cmd: could not start $role in $tab (see above)"; return 1 }
    [[ ${HERDR_ENV:-} == 1 ]] ||
      print "$cmd: $label ($tab) is ready. Open herdr to see it."
    return 0
  fi

  # A new pane needs a moment before its shell is ready.
  for i in {1..30}; do
    out=$(herdr agent start "$(_herdr_agent_prefix $tab)-orch" --kind "$kind" \
      --pane "$orch" -- $args 2>&1) && break
    [[ $out == *agent_pane_busy* ]] || { print -u2 "$cmd: $out"; return 1 }
    sleep 0.5
  done
  [[ $out != *'"error"'* ]] || { print -u2 "$cmd: $out"; return 1 }
  herdr pane rename "$orch" "$orch · $(_herdr_agent_prefix $tab)-orch" >/dev/null

  [[ ${HERDR_ENV:-} == 1 ]] ||
    print "$cmd: $label ($tab) is ready. Open herdr to see it."
}
