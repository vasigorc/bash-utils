# Shared named-team policy. Sourced by agent-role (Bash).
# tab keys encode every byte, rather than lossy agent-name normalization.
tab_hex() {
  printf '%s' "$1" | od -An -tx1 | tr -d ' \n'
}
tab_prefix() {
  printf '%s' "${1//:/-}" | tr '[:upper:]' '[:lower:]'
}
team_path() {
  printf '%s/tabs/%s.json\n' "$state_root" "$(tab_hex "$tab")"
}
launch_guard_dir() {
  printf '%s/launching/%s\n' "$state_root" "$(tab_hex "$1")"
}
switch_eligible() {
  [[ ${role:-} == orchestrator && ${saved_team:-0} == 0 && -n ${team_opt:-} ]]
}
select_team() {
  local bound="" path
  switch_from=""
  if [[ ${saved_team:-0} == 0 && -n $tab ]]; then
    path=$(team_path)
    if [[ -e $path ]]; then
      bound=$(jq -er '.team | select(type == "string" and length > 0)' "$path") || die "invalid tab team context: $path"
      if [[ -z $team_opt || $team_opt == "$bound" ]]; then
        echo "agent-role: note: inheriting team '$bound' by tab id; cannot verify tab incarnation. Tabs created outside hw/ht may have stale context after id reuse." >&2
      elif switch_eligible; then
        switch_from=$bound
      else
        die "tab $tab is bound to team '$bound', not '$team_opt'"
      fi
    fi
  fi
  team=${team_opt:-$bound}
  [[ -n $team ]] || return 0
  jq -e --arg t "$team" '(.teams | type) == "object" and (.teams | has($t))' "$config" >/dev/null || die "unknown team '$team'"
  jq -e --arg t "$team" '.teams[$t] | type == "object" and all(to_entries[];
    (.key | test("^[A-Za-z0-9_-]+$")) and (.value | type == "string" and length > 0))' "$config" >/dev/null || die "malformed assignment in team '$team'"
  local r p
  while IFS=$'\t' read -r r p; do
    [[ $r == orchestrator || -f $roles_dir/$r.md ]] || die "no role file for team assignment '$r'"
    resolve_model "$p" >/dev/null
  done < <(jq -r --arg t "$team" '.teams[$t] | to_entries[] | [.key, .value] | @tsv' "$config")
}
team_baseline() { # role fallback
  local p=""
  [[ -z $team ]] || p=$(jq -r --arg t "$team" --arg r "$1" '.teams[$t][$r] // empty' "$config")
  if [[ $1 == orchestrator && -n $team && -z $p ]]; then
    die "team '$team' has no orchestrator assignment"
  fi
  printf '%s\n' "${p:-$2}"
}
# Called ONLY by hw/ht immediately after a successful tab/workspace create.
# This is not a way to change the binding of a live tab.
init_fresh_tab() {
  [[ -n $tab ]] || die "fresh tab initialization needs HERDR_TAB_ID"
  rm -f "$(team_path)"
}

# Saved empty team is explicit none, not a request for ambient inheritance.
restore_team() {
  local st=$1 target
  target=$(jq -r '.tab // empty' "$st")
  [[ -n $target && $tab == "$target" ]] || die "agent belongs to tab '$target'; run this operation in that tab"
  team_opt=$(jq -r '.team // empty' "$st")
  saved_team=1
  select_team
}

# Read herdr agent list with strict tab_id validation (fail closed on missing
# or malformed tab_id so tab-idle checks never misread a busy tab as free).
read_tab_agent_list() {
  tab_agent_list_out=$(herdr agent list 2>&1) || { tab_agent_list_error=$tab_agent_list_out; return 2; }
  printf '%s' "$tab_agent_list_out" | jq -e '
    def ok($k): (.[$k] | type) as $t | $t == "string" or $t == "null";
    (.result | type == "object") and (.result.agents | type == "array") and
    all(.result.agents[]; type == "object"
      and (.pane_id | type == "string" and length > 0)
      and (.tab_id | type == "string" and length > 0)
      and ok("agent") and ok("name"))' >/dev/null 2>&1 ||
    { tab_agent_list_error="unexpected agent list: $tab_agent_list_out"; return 2; }
  tab_agent_list_error=""
  return 0
}

# The start time of a process, as a locale-independent identity. ps lstart is
# locale-dependent: "Wed Dec  9 10:20:17 2026" under C, but "Wed  9 Dec
# 10:20:17 2026" under an en_US-style locale. A record written in one locale
# and read in another would look like a different process. Pin the C locale for
# the value that is written, and compare records tolerantly (proc_start_matches)
# so a live legacy process is never declared dead.
proc_started() { LC_ALL=C ps -o lstart= -p "$1" 2>/dev/null | sed 's/^ *//;s/ *$//' || true; }

# The ambient-locale form, for a record written by an already-running older
# process that did not pin the locale.
proc_started_ambient() { ps -o lstart= -p "$1" 2>/dev/null | sed 's/^ *//;s/ *$//' || true; }

# Weekday, month, day, time, year, in a fixed order. The C form and a day-first
# form of the same instant map to the same string. An unexpected shape is
# returned unchanged.
proc_start_canon() {
  local -a t=()
  read -ra t <<<"$1" || true
  if (( ${#t[@]} == 5 )) && [[ ${t[1]} =~ ^[A-Za-z] ]]; then
    printf '%s %s %s %s %s' "${t[0]}" "${t[1]}" "${t[2]}" "${t[3]}" "${t[4]}"
  elif (( ${#t[@]} == 5 )); then
    printf '%s %s %s %s %s' "${t[0]}" "${t[2]}" "${t[1]}" "${t[3]}" "${t[4]}"
  else
    printf '%s' "$1"
  fi
}

# 0 when the recorded start time is that of pid: the C form, the ambient locale
# form, or any shape that canonicalizes to the same instant. 1 otherwise,
# including when the process start cannot be read (the caller decides how to
# fail: a guard stays, a readiness check refuses).
proc_start_matches() { # pid recorded
  local now ambient
  [[ -n ${2:-} ]] || return 1
  now=$(proc_started "$1")
  [[ -n $now && $now == "$2" ]] && return 0
  ambient=$(proc_started_ambient "$1")
  [[ -n $ambient && $ambient == "$2" ]] && return 0
  [[ -n $now && $(proc_start_canon "$now") == "$(proc_start_canon "$2")" ]] && return 0
  return 1
}

# 0: process recorded in guard file may still run, or file is unreadable
# (fail closed). 1: process exited or pid was reused; stale file is removed.
guard_pid_live() { # file
  local f=$1 pid started now
  pid=$(jq -er '.pid | select(type == "number" and . > 0 and . == floor)' "$f" 2>/dev/null) || return 0
  kill -0 "$pid" 2>/dev/null || { rm -f "$f" 2>/dev/null || true; return 1; }
  started=$(jq -r '.started // empty' "$f" 2>/dev/null) || return 0
  [[ -n $started ]] || return 0
  now=$(proc_started "$pid")
  if [[ -n $now ]] && ! proc_start_matches "$pid" "$started"; then
    rm -f "$f" 2>/dev/null || true
    return 1
  fi
  return 0
}

# Verify a tab has no active role agents, in-flight launches, pending tasks,
# or unread replies before switching its team binding. Fails closed on any
# unreadable state and reports all blockers found.
check_tab_idle() { # tab from_team to_team
  local t=$1 from=$2 to=$3 pfx list_ok=0 seen_names="|"
  local -a blockers=()
  local f aname apane arole detail mtab mname mpane gname gpane gtab gpid
  local lname lrole ltab lpid lteam ldir pdir sdir rdir cdir pname rname b
  pfx=$(tab_prefix "$t")

  # 1. Named running agents in this tab from Herdr.
  if read_tab_agent_list; then
    list_ok=1
    while IFS=$'\t' read -r aname apane arole; do
      [[ -n $aname ]] || continue
      seen_names="${seen_names}${aname}|"
      detail="pane $apane"
      [[ -z $arole ]] || detail="$arole, $detail"
      blockers+=("running agent: $aname ($detail)")
    done < <(printf '%s' "$tab_agent_list_out" | jq -r --arg t "$t" '
      .result.agents[]
      | select(.tab_id == $t and ((.name // "") | length > 0))
      | [.name, .pane_id, (.agent // "")] | @tsv')
  else
    blockers+=("cannot verify running agents in tab $t: $tab_agent_list_error")
  fi

  # 2. Role metadata files for this tab.
  if [[ -n ${meta:-} && (-e $meta || -L $meta) ]]; then
    if [[ ! -d $meta || ! -r $meta ]]; then
      blockers+=("unreadable agent state directory: $meta")
    else
      for f in "$meta"/*.json; do
        [[ -e $f || -L $f ]] || continue
        if ! mtab=$(jq -er 'if type == "object" and (.name | type == "string" and length > 0) and ((.tab | type) == "string" or .tab == null) then (.tab // "") else error("bad") end' "$f" 2>/dev/null); then
          blockers+=("unreadable agent state file: $f")
          continue
        fi
        [[ $mtab == "$t" ]] || continue
        mname=$(jq -r '.name' "$f")
        if ((list_ok)) && printf '%s' "$tab_agent_list_out" | jq -e --arg n "$mname" 'any(.result.agents[]; .name == $n)' >/dev/null 2>&1; then
          if [[ $seen_names != *"|${mname}|"* ]]; then
            seen_names="${seen_names}${mname}|"
            mpane=$(jq -r '.pane // "unknown"' "$f")
            blockers+=("running agent: $mname (pane $mpane)")
          fi
        fi
      done
    fi
  fi

  # 3. Live --here guards in this tab (covers clients before Herdr names them).
  if [[ -n ${here_dir:-} && (-e $here_dir || -L $here_dir) ]]; then
    if [[ ! -d $here_dir || ! -r $here_dir ]]; then
      blockers+=("unreadable --here guard directory: $here_dir")
    else
      for f in "$here_dir"/*.json; do
        [[ -e $f || -L $f ]] || continue
        if ! IFS=$'\t' read -r gname gpane gtab gpid < <(jq -er '
          select(type == "object"
            and (.name | type == "string" and length > 0)
            and (.pane | type == "string" and length > 0)
            and (.tab | type == "string" and length > 0)
            and (.pid | type == "number" and . > 0 and . == floor))
          | [.name, .pane, .tab, (.pid | tostring)] | @tsv' "$f" 2>/dev/null); then
          blockers+=("unreadable --here guard: $f")
          continue
        fi
        [[ $gtab == "$t" ]] || continue
        guard_pid_live "$f" || continue
        if [[ $seen_names != *"|${gname}|"* ]]; then
          seen_names="${seen_names}${gname}|"
          blockers+=("running --here agent: $gname (pane $gpane, pid $gpid)")
        fi
      done
    fi
  fi

  # 4. In-flight split-pane launches in this tab.
  ldir=$(launch_guard_dir "$t")
  if [[ -e $ldir || -L $ldir ]]; then
    if [[ ! -d $ldir || ! -r $ldir ]]; then
      blockers+=("unreadable launch state directory: $ldir")
    else
      for f in "$ldir"/*.json; do
        [[ -e $f || -L $f ]] || continue
        if ! IFS=$'\t' read -r lname lrole ltab lpid lteam < <(jq -er '
          select(type == "object"
            and (.name | type == "string" and length > 0)
            and (.role | type == "string" and length > 0)
            and (.tab | type == "string" and length > 0)
            and (.team | type == "string")
            and (.pid | type == "number" and . > 0 and . == floor))
          | [.name, .role, .tab, (.pid | tostring), .team] | @tsv' "$f" 2>/dev/null); then
          blockers+=("unreadable launch marker: $f")
          continue
        fi
        [[ $lpid != "$$" ]] || continue
        guard_pid_live "$f" || continue
        blockers+=("launch in progress: $lname ($lrole, team ${lteam:-none}, pid $lpid)")
      done
    fi
  fi

  # 5. Pending async tasks and unread async replies for this tab.
  # orch-wake.ts moves handled reply markers from replies/*.json to handled/*.json
  # while leaving replies/*.md on disk, so only *.json markers are active.
  pdir=$state_root/pending/$pfx
  if [[ -e $pdir || -L $pdir ]]; then
    if [[ ! -d $pdir || ! -r $pdir ]]; then
      blockers+=("unreadable pending tasks directory: $pdir")
    else
      for f in "$pdir"/*.json; do
        [[ -e $f || -L $f ]] || continue
        if pname=$(jq -er '.name | select(type == "string" and length > 0)' "$f" 2>/dev/null); then
          blockers+=("pending task: $pname ($f)")
        else
          pname=${f##*/}; pname=${pname%.json}
          blockers+=("pending task (unreadable): $pname ($f)")
        fi
      done
    fi
  fi

  # A call with --wait holds its agent with a reservation in sync/ (not in
  # pending/, so a worker of an older version never takes it for a task).
  sdir=$state_root/sync/$pfx
  if [[ -e $sdir || -L $sdir ]]; then
    if [[ ! -d $sdir || ! -r $sdir ]]; then
      blockers+=("unreadable waiting tasks directory: $sdir")
    else
      for f in "$sdir"/*.json; do
        [[ -e $f || -L $f ]] || continue
        if pname=$(jq -er '.name | select(type == "string" and length > 0)' "$f" 2>/dev/null); then
          blockers+=("waiting task (--wait): $pname ($f)")
        else
          pname=${f##*/}; pname=${pname%.json}
          blockers+=("waiting task (unreadable): $pname ($f)")
        fi
      done
    fi
  fi

  rdir=$state_root/replies/$pfx
  if [[ -e $rdir || -L $rdir ]]; then
    if [[ ! -d $rdir || ! -r $rdir ]]; then
      blockers+=("unreadable replies directory: $rdir")
    else
      for f in "$rdir"/*.json; do
        [[ -e $f || -L $f ]] || continue
        if rname=$(jq -er '.name | select(type == "string" and length > 0)' "$f" 2>/dev/null); then
          blockers+=("unread reply: $rname ($f)")
        else
          rname=${f##*/}; rname=${rname%.json}
          blockers+=("unread reply (unreadable): $rname ($f)")
        fi
      done
    fi
  fi

  # A reply that a watcher claimed (orch-wake.ts moves it to claiming/ as
  # <name>.<task id>.json.<pid>.<wake id>) and whose wake Pi has not yet written
  # to the transcript: it is still unread, and goes back to replies/ if the wake
  # fails.
  cdir=$state_root/claiming/$pfx
  if [[ -e $cdir || -L $cdir ]]; then
    if [[ ! -d $cdir || ! -r $cdir ]]; then
      blockers+=("unreadable claimed replies directory: $cdir")
    else
      for f in "$cdir"/*.json.*; do
        [[ -e $f || -L $f ]] || continue
        if rname=$(jq -er '.name | select(type == "string" and length > 0)' "$f" 2>/dev/null); then
          blockers+=("reply being delivered: $rname ($f)")
        else
          rname=${f##*/}; rname=${rname%%.*}
          blockers+=("reply being delivered (unreadable): $rname ($f)")
        fi
      done
    fi
  fi

  if (( ${#blockers[@]} )); then
    {
      printf "agent-role: cannot switch tab %s from team '%s' to '%s':\n" "$t" "$from" "$to"
      for b in "${blockers[@]}"; do
        printf '  - %s\n' "$b"
      done
      printf 'Exit any --here client, or stop active agents / clear pending tasks with: agent-role --stop <name>\n'
    } >&2
    return 1
  fi
  return 0
}

# Remove stale role-agent metadata for this tab after an idle switch commits.
prune_tab_meta() { # tab
  [[ -n ${meta:-} && -d $meta ]] || return 0
  local f mtab
  for f in "$meta"/*.json; do
    [[ -e $f ]] || continue
    mtab=$(jq -r '.tab // empty' "$f" 2>/dev/null) || continue
    [[ $mtab == "$1" ]] || continue
    rm -f "$f"
  done
}

bind_team() (
  [[ -n $team && -n $tab ]] || return 0
  local path lock tmp="" guard_tmp="" i bound="" need_write=0 switched=0 started=""
  local guard_dst=""
  path=$(team_path); lock=$path.lock
  mkdir -p "${path%/*}" || exit 1
  for ((i=0; !i || i<100; i++)); do
    mkdir "$lock" 2>/dev/null && break
    sleep 0.05
  done
  [[ $i -lt 100 ]] || die "tab team context is locked: $tab"
  trap '[[ -z $tmp ]] || rm -f "$tmp"; [[ -z $guard_tmp ]] || rm -f "$guard_tmp"; rmdir "$lock"' EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  # Recheck under the lock: concurrent launches cannot mix teams in one tab.
  if [[ -e $path ]]; then
    bound=$(jq -er '.team | select(type == "string" and length > 0)' "$path") || exit 1
    if [[ $bound != "$team" ]]; then
      if switch_eligible; then
        check_tab_idle "$tab" "$bound" "$team" || exit 1
        need_write=1
        switched=1
      else
        die "tab $tab is already bound to team '$bound', not '$team'"
      fi
    fi
  else
    need_write=1
  fi

  # Stage the launch reservation (for --here or split-pane) before committing
  # the tab binding so any I/O failure leaves the tab binding untouched.
  if [[ -n ${here_guard_file:-} ]]; then
    if [[ -e $here_guard_file ]] && guard_pid_live "$here_guard_file"; then
      die "a --here client already runs in this pane (guard: $here_guard_file). Exit it first." \
        "If none runs, remove that file."
    fi
    guard_dst=$here_guard_file
    mkdir -p "${guard_dst%/*}" || exit 1
    started=$(proc_started "$$")
    guard_tmp=$(mktemp "$guard_dst.XXXXXX") || exit 1
    jq -n --arg name "$name" --arg pane "$self" --argjson pid "$$" \
      --arg started "$started" --arg tab "$tab" \
      '{$name, $pane, $pid, $started, $tab}' >"$guard_tmp" || exit 1
  elif [[ -n ${launch_guard_file:-} ]]; then
    guard_dst=$launch_guard_file
    mkdir -p "${guard_dst%/*}" || exit 1
    started=$(proc_started "$$")
    guard_tmp=$(mktemp "$guard_dst.XXXXXX") || exit 1
    jq -n --arg name "$name" --arg role "$role" --arg team "$team" \
      --arg tab "$tab" --argjson pid "$$" --arg started "$started" \
      '{$name, $role, $team, $tab, $pid, $started}' >"$guard_tmp" || exit 1
  fi

  if ((need_write)); then
    tmp=$(mktemp "$path.XXXXXX") || exit 1
    jq -n --arg team "$team" --arg tab "$tab" '{$team, $tab}' >"$tmp" || exit 1
    mv "$tmp" "$path" || exit 1
    tmp=""
  fi
  if [[ -n $guard_tmp ]]; then
    mv "$guard_tmp" "$guard_dst" || exit 1
    guard_tmp=""
  fi
  if ((switched)); then
    prune_tab_meta "$tab"
    echo "agent-role: switched tab $tab from team '$bound' to '$team'." >&2

  fi
)
