  # Eight stand-in shards in one step ($1: one), or in a step each, as today (each); $2 names those that fail.
  one() {
    local how="$1" fail="$2" g status=0 s pid left ledgers
    local -a pids=()
    g="$(realpath -e "$(mktemp -d "$RUNNER_TEMP/runs/eight.XXXXXX")")"
    if [ "$how" = one ]; then
      sudo -n "$STEP" --caller "$$" --keep-sudo --write "$g" -- /usr/bin/bash --noprofile --norc -p "$here/shards-fan.sh" 8 /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/bash --noprofile --norc -p "$here/shards-work.sh" "$g" "$fail" < /dev/null 2>&1 | cat > "$here/a.out" || status=$?
    else
      for i in 0 1 2 3 4 5 6 7; do
        { sudo -n "$STEP" --caller "$$" --keep-sudo --write "$g" -- /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/bash --noprofile --norc -p "$here/shards-work.sh" "$g" "$fail" --shard "$i/8" < /dev/null 2>&1 | cat > "$here/a.out.$i"; } &
        pids+=("$!")
      done
      for pid in "${pids[@]}"; do wait "$pid" || { s=$?; [ "$status" != 0 ] || status=$s; }; done
      cat "$here"/a.out.? > "$here/a.out"
    fi
    left="$(find "$g" ! -user "$(id -u)" -printf . | wc -c)"
    ledgers="$(sudo -n ls -A "$STEP_LEDGERS" | wc -l)"
    echo "ONE $how status=$status not-given=$left ledgers=$ledgers kept=$(find "$g" -path '*/kept-*/f' | wc -l); said: $(sort "$here/a.out" | uniq -c | tr -s '\n ' ' ')"
    sudo -n find "$STEP_LEDGERS" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
    sudo -n rm -rf -- "${g:?}"
  }
