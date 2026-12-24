#!/bin/sh
# Code-Server SSH Bridge — POSIX shell remote agent (fallback when Node is absent).
# Bundled inside the VSIX and uploaded over SFTP; never downloads from the internet.
VERSION="__VERSION__"
PID="$$"

b64enc() {
  base64 -w0 2>/dev/null || base64 | tr -d '\n'
}

b64dec() {
  base64 -d 2>/dev/null || base64 -D 2>/dev/null
}

json_escape() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'
}

probe_json() {
  os_name=$(uname -s 2>/dev/null || printf unknown)
  arch_name=$(uname -m 2>/dev/null || printf unknown)
  cwd_name=$(pwd)
  home_name=${HOME:-}
  path_name=${PATH:-}
  node_v=$(command -v node >/dev/null 2>&1 && node -v 2>&1 | head -1 || printf none)
  py_v=$(command -v python3 >/dev/null 2>&1 && python3 --version 2>&1 | head -1 || printf none)
  gcc_v=$(command -v gcc >/dev/null 2>&1 && gcc --version 2>&1 | head -1 || printf none)
  git_v=$(command -v git >/dev/null 2>&1 && git --version 2>&1 | head -1 || printf none)
  printf '{"agent":"shell","version":"%s","platform":"%s","arch":"%s","cwd":"%s","home":"%s","path":"%s","tools":{"node":"%s","python3":"%s","gcc":"%s","git":"%s"}}' \
    "$(json_escape "$VERSION")" \
    "$(json_escape "$(printf '%s' "$os_name" | tr '[:upper:]' '[:lower:]')")" \
    "$(json_escape "$arch_name")" \
    "$(json_escape "$cwd_name")" \
    "$(json_escape "$home_name")" \
    "$(json_escape "$path_name")" \
    "$(json_escape "$node_v")" \
    "$(json_escape "$py_v")" \
    "$(json_escape "$gcc_v")" \
    "$(json_escape "$git_v")"
}

printf 'READY shell %s %s\n' "$VERSION" "$PID"

while IFS= read -r line; do
  case "$line" in
    PING*)
      printf 'PONG %s %s\n' "$VERSION" "$PID"
      ;;
    PROBE*)
      printf 'PROBE_JSON %s\n' "$(probe_json)"
      ;;
    RUN\ *)
      payload=${line#RUN }
      b64cmd=${payload%% *}
      b64cwd=${payload#* }
      cmd=$(printf '%s' "$b64cmd" | b64dec)
      cwd=$(printf '%s' "$b64cwd" | b64dec)
      [ -z "$cwd" ] && cwd=$HOME
      tmp=$(mktemp -d 2>/dev/null || printf '/tmp/ssb-agent-%s' "$$")
      mkdir -p "$tmp"
      ( cd "$cwd" && /bin/sh -lc "$cmd" ) >"$tmp/out" 2>"$tmp/err"
      code=$?
      out=$(b64enc < "$tmp/out")
      err=$(b64enc < "$tmp/err")
      printf 'RESULT %s %s %s\n' "$code" "$out" "$err"
      rm -rf "$tmp"
      ;;
    QUIT*)
      exit 0
      ;;
  esac
done
