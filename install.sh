#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
app=''
if [ "${1:-}" = '--app' ] && [ -n "${2:-}" ]; then
  app=$2
elif [ "$(uname -s)" = Darwin ]; then
  for candidate in /Applications/Antigravity.app "$HOME/Applications/Antigravity.app"; do
    if [ -x "$candidate/Contents/MacOS/Antigravity" ]; then app=$candidate; break; fi
  done
  if [ -z "$app" ] && command -v mdfind >/dev/null 2>&1; then
    app=$(mdfind 'kMDItemCFBundleIdentifier == "com.google.antigravity"' | head -n 1)
  fi
else
  for candidate in /opt/Antigravity/antigravity /opt/antigravity/antigravity /usr/bin/antigravity /usr/local/bin/antigravity; do
    if [ -x "$candidate" ]; then app=$candidate; break; fi
  done
  if [ -z "$app" ]; then app=$(command -v antigravity || true); fi
fi
if [ -n "$app" ]; then
  executable=$app
  case "$app" in *.app) executable="$app/Contents/MacOS/Antigravity";; esac
  if [ "${1:-}" != '--app' ]; then set -- --app "$app" "$@"; fi
  if [ -x "$executable" ]; then
    exec env ELECTRON_RUN_AS_NODE=1 "$executable" "$root/scripts/install.mjs" "$@"
  fi
fi
if command -v node >/dev/null 2>&1; then exec node "$root/scripts/install.mjs" "$@"; fi
printf '%s\n' '未找到 Antigravity。请先安装 App，或使用 --app 指定其位置。' >&2
exit 1
