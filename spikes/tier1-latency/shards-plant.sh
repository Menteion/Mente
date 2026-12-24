  # What B does with its entries while A's find is held ($1: remove, keep), and whether the two
  # share one grant ($2: shared, own).
  one() {
    local what="$1" grants="$2" top sig ga gb bpid hpid a_status=0 b_status=0 left ledger
    top="$(realpath -e "$(mktemp -d "$RUNNER_TEMP/runs/two.XXXXXX")")"
    sig="$(realpath -e "$(mktemp -d "$RUNNER_TEMP/runs/sig.XXXXXX")")"
    if [ "$grants" = shared ]; then ga="$top" gb="$top"; else ga="$top/ga" gb="$top/gb"; mkdir "$ga" "$gb"; fi
    mkdir -p "$ga/a" "$ga/a2"
    # B, a live step of its own, which holds six directories in its grant until told.
    # shellcheck disable=SC2016
    sudo -n "$STEP" --caller "$$" --write "$gb" --write "$sig" -- /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/bash --noprofile --norc -c '
      for i in 1 2 3 4 5 6; do mkdir -p "$1/b$i/sub"; done
      : > "$2/up"
      while ! [ -e "$2/go" ]; do sleep 0.05; done
      if [ "$3" = remove ]; then rm -rf -- "$1"/b?; fi
      : > "$2/gone"
      while ! [ -e "$2/end" ]; do sleep 0.05; done
    ' b "$gb" "$sig" "$what" < /dev/null > /dev/null 2>&1 &
    bpid=$!
    for _ in $(seq 200); do [ ! -e "$sig/up" ] || break; sleep 0.05; done
    [ -e "$sig/up" ] || { echo "B did not start"; return 1; }
    # The holder, root: A's find, stopped at its first open of an entry of its grant, until B is done.
    # shellcheck disable=SC2016
    sudo -n perl "$here/hold.pl" "$ga" "$sig/ready" /bin/bash -c ': > "$1/go"; while ! [ -e "$1/gone" ]; do sleep 0.02; done' go "$sig" > "$here/held" 2>&1 &
    hpid=$!
    for _ in $(seq 200); do [ ! -s "$sig/ready" ] || break; sleep 0.05; done
    [ -s "$sig/ready" ] || { cat "$here/held"; echo "the holder did not start"; return 1; }
    # A: one sandboxed run that writes one file, and then its end.
    sudo -n "$STEP" --caller "$$" --keep-sudo --write "$ga" -- /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/sudo -n "$ENTRY" "$ga/a" /usr/bin/bash --noprofile --norc -c 'cd "$HOME" && echo a > f' < /dev/null 2>&1 | cat > "$here/a.out" || a_status=$?
    ledger="$(sudo -n ls -A "$STEP_LEDGERS" | grep -c '^ended' || true)"
    sudo -n pkill -f "hold.pl $ga " || true
    wait "$hpid" || true
    left="$(find "$ga/a" ! -user "$(id -u)" -printf . | wc -c)"
    : > "$sig/end"
    wait "$bpid" || b_status=$?
    echo "ONE a=$a_status b=$b_status ended-ledgers=$ledger not-given=$left; $(grep -c '^held' "$here/held" || true) held; A said: $(tr '\n' ' ' < "$here/a.out")"
    sudo -n find "$STEP_LEDGERS" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
    sudo -n rm -rf -- "${top:?}" "${sig:?}"
  }
