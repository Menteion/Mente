# Throwaway, never for main: which names of the environment make a process start slowly on Windows.
# Each set starts from the least one and adds one group of the runner's own names.
set -uo pipefail
least=(
  "PATH=/c/hostedtoolcache/windows/node/24.22.1/x64:/c/Users/runneradmin/.cargo/bin:/ucrt64/bin:/usr/bin:/c/Program Files/PowerShell/7:/c/Windows/System32:/c/Windows"
  "HOME=/c/Users/runneradmin" "SYSTEMDRIVE=C:" 'TEMP=C:\Users\runneradmin\AppData\Local\Temp' 'TMP=C:\Users\runneradmin\AppData\Local\Temp'
  "NODEFAULTCURRENTDIRECTORYINEXEPATH=1" 'COMSPEC=C:\Windows\System32\cmd.exe' "PATHEXT=.COM;.EXE;.BAT;.CMD" "CI=true"
)
# The runner's own value of each name given, as NAME=value.
own() { local n; for n in "$@"; do env -0 | grep -zi "^$n=" | tr '\0' '\n'; done; }
ms() { local a b; a=$(date +%s%N); "$@" > /dev/null 2>&1; b=$(date +%s%N); echo $(((b - a) / 1000000)); }
ten() { local i; for i in 1 2 3 4 5 6 7 8 9 10; do "$@"; done; }
measure() {
  local name=$1
  shift
  local sh git node cmd t
  sh=$(ms ten env -i "$@" /usr/bin/sh -c true)
  git=$(ms ten env -i "$@" /ucrt64/bin/git --version)
  node=$(ms ten env -i "$@" /c/hostedtoolcache/windows/node/24.22.1/x64/node -e 0)
  cmd=$(ms ten env -i "$@" /ucrt64/bin/git -c alias.x='!true' x)
  t=$(ms env -i "$@" timeout 150 /c/hostedtoolcache/windows/node/24.22.1/x64/node --test --test-name-pattern="a merge in progress refuses" tools/push.test.mjs)
  printf '%-14s sh %6s  git %6s  node %6s  git-sh %6s  test %7s ms\n' "$name" "$sh" "$git" "$node" "$cmd" "$t"
}
group() {
  local name=$1
  shift
  local -a extra
  mapfile -t extra < <(own "$@")
  measure "$name" "${least[@]}" "${extra[@]}"
}
mapfile -d '' -t all < <(env -0 | grep -zv '^!')
measure whole "${all[@]}"
measure least "${least[@]}"
group logon LOGONSERVER USERDOMAIN USERDOMAIN_ROAMINGPROFILE USERNAME COMPUTERNAME
group processor NUMBER_OF_PROCESSORS PROCESSOR_ARCHITECTURE PROCESSOR_IDENTIFIER PROCESSOR_LEVEL PROCESSOR_REVISION OS
group profile USERPROFILE LOCALAPPDATA APPDATA HOMEDRIVE HOMEPATH PUBLIC ALLUSERSPROFILE ProgramData
group programs PROGRAMFILES 'ProgramFiles(x86)' ProgramW6432 COMMONPROGRAMFILES
group powershell PSModuleAnalysisCachePath PSModulePath
measure whole-path "${least[@]}" "PATH=$PATH"
measure whole-but-path "${all[@]}" "${least[0]}"
measure whole-again "${all[@]}"
measure least-again "${least[@]}"
exit 0
