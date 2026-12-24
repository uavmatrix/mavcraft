#!/bin/bash
# Waits for one check of ios_smoke.mjs, says what it did meanwhile, and fails if
# the check did.
#   ios_wait.sh <out dir> <check>
marks=$1/marks
for ((;;)); do
  line=$(grep -E "^(ok|failed) $2(:|\$)|^end" "$marks" 2>/dev/null | head -1)
  [ -n "$line" ] && break
  sleep 2
done
from=$(cat "$1/shown" 2>/dev/null || echo 1)
tail -n "+$from" "$1/test.log"
echo $(($(wc -l < "$1/test.log") + 1)) > "$1/shown"
[ "$line" = "ok $2" ] && exit 0
echo "::error title=$2::$line"
exit 1
