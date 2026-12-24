#!/bin/bash
# Runs one part of the simulator test (ios_smoke.mjs) and keeps it from
# freezing the Mac: GitHub's have 7 GB, and once one swaps too much not even
# the step's own time limit ends it. Says every half minute what uses the
# memory, and stops the part when it takes too long or the memory runs out.
#   ios_drive.sh <minutes> <arguments of ios_smoke.mjs ...>
limit=$1
shift
node "$(dirname "$0")/ios_smoke.mjs" "$@" &
test=$!
(
  for ((i = 0; ; i++)); do
    sleep 5
    swap=$(sysctl -n vm.swapusage | sed -E 's/.*used = ([0-9]+).*/\1/')
    if ((i % 6 == 0)); then
      echo "  [$((i / 12)) min] swap ${swap} MB, load $(sysctl -n vm.loadavg); $(ps -Ao rss=,%cpu=,comm= -r | sort -rn | head -5 | awk '{n = split($0, p, "/"); if (n == 1) p[n] = $3; printf "%s %d MB %s%%  ", p[n], $1 / 1024, $2}')"
    fi
    if ((swap > 6000 || i > limit * 12)); then
      echo "::error::stopped: $((i / 12)) min, swap ${swap} MB"
      ps -Ao rss=,%cpu=,comm= | sort -rn | head -15
      kill -9 $test
      pkill -9 ffmpeg
      pkill -9 -f '[.]app/MavCraft'
      break
    fi
  done
) &
guard=$!
wait $test
result=$?
kill $guard 2>/dev/null
exit $result
