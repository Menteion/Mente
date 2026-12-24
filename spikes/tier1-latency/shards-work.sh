#!/bin/bash
# <grant> <fail> --shard <i>/<n>: a stand-in shard: twelve sandboxed runs one after another in its own
# work directory, a file made and renamed in the shared one after each, its directory removed at its
# end, as bench.ts does. The shards <fail> names end with 40 and their index.
set -euo pipefail
g="$1" fail="$2" i="${4%/*}"
for r in 1 2 3 4 5 6 7 8 9 10 11 12; do
  mkdir -p "$g/work-$i/$r"
  # shellcheck disable=SC2016
  /usr/bin/sudo -n /usr/local/sbin/mente-sandbox "$g/work-$i/$r" /usr/bin/bash --noprofile --norc -c 'cd "$HOME" && mkdir -p d/e && echo a > d/e/f' > /dev/null
  echo "$r" > "$g/tmp-$i"
  mv "$g/tmp-$i" "$g/results-$i"
done
rm -rf -- "${g:?}/work-$i"
mkdir "$g/kept-$i"
# One run whose root half never gives back, its entries left the run uid's: ended with its sudo.
# shellcheck disable=SC2016
/usr/bin/setsid /usr/bin/sudo -n /usr/local/sbin/mente-sandbox "$g/kept-$i" /usr/bin/bash --noprofile --norc -c 'cd "$HOME" && echo a > f && exec sleep 300' > /dev/null 2>&1 < /dev/null &
for _ in $(seq 200); do [ ! -s "$g/kept-$i/f" ] || break; sleep 0.05; done
[ -s "$g/kept-$i/f" ] || exit 9
case ",$fail," in *",$i,"*) exit "4$i" ;; esac
