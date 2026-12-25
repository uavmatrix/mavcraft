#!/bin/bash
# Runs the simulator test (ios_smoke.mjs) and keeps it from freezing the Mac:
# GitHub's have 7 GB, and once one swaps too much not even a step's own time
# limit ends it. Says every half minute what uses the memory, and stops the test
# when it takes too long or the memory runs out.
#   ios_drive.sh <minutes> <arguments of ios_smoke.mjs ...>
limit=$1
shift
out=$3
mkdir -p "$out"
node "$(dirname "$0")/ios_smoke.mjs" "$@" &
test=$!
for ((i = 0; ; i++)); do
  sleep 5
  kill -0 $test 2>/dev/null || break
  swap=$(sysctl -n vm.swapusage | sed -E 's/.*used = ([0-9]+).*/\1/')
  if ((i % 6 == 0)); then
    echo "  [$((i / 12)) min] swap ${swap} MB, load $(sysctl -n vm.loadavg); $(ps -Ao rss=,%cpu=,comm= | sort -rn 2>/dev/null | head -6 | awk '{n = split($0, p, "/"); if (n == 1) p[n] = $3; printf "%s %d MB %s%%  ", p[n], $1 / 1024, $2}')"
    echo "    most of the processor: $(ps -Ao %cpu=,comm= | sort -rn 2>/dev/null | head -5 | awk '{n = split($0, p, "/"); if (n == 1) p[n] = $2; printf "%s %s%%  ", p[n], $1}')"
  fi
  if ((swap > 6000 || i > limit * 12)); then
    why="stopped after $((i / 12)) min with ${swap} MB of swap"
    echo "$why"
    ps -Ao rss=,%cpu=,comm= | sort -rn | head -15
    kill -9 $test
    break
  fi
done
pkill -9 ffmpeg
pkill -9 -f '[.]app/MavCraft'
pkill -9 -f 'Simulator|simruntime'
echo "end ${why:-}" >> "$out/marks"
