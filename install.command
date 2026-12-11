#!/bin/sh
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || exit 1
"$root/install.sh" "$@"
result=$?
if [ "$#" -eq 0 ] && [ -t 0 ]; then printf '\n按回车关闭窗口… '; read -r ignored; fi
exit "$result"
