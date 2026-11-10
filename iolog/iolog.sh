#!/bin/bash
# 10초 간격 I/O 부하 기록: PSI, 디스크별 iostat, dirty, load, D-state 프로세스
DIR=/var/tmp/iolog-jacob   # 로그는 SSD(/, sdc) — 측정 대상 HDD(sdd·sde)가 막혀도 기록이 밀리지 않게
while true; do
  F=$DIR/io-$(date +%F).log
  {
    echo "=== $(date '+%F %T') load=$(cut -d' ' -f1-3 /proc/loadavg)"
    echo "psi_io  $(head -1 /proc/pressure/io) | $(tail -1 /proc/pressure/io)"
    echo "psi_mem $(tail -1 /proc/pressure/memory)  psi_cpu $(head -1 /proc/pressure/cpu)"
    grep -E '^(Dirty|Writeback):' /proc/meminfo | tr -s ' ' | tr '\n' ' '; echo
    iostat -dxy sda sdb sdc sdd sde sdf sdg 1 1 | awk '/^Device|^sd/'
    ps -eo state,user,pid,etime,wchan:24,comm | awk '$1=="D"' | head -15 | sed 's/^/D: /'
  } >> "$F" 2>&1
  find $DIR \( -name 'io-*.log' -o -name 'lat-*.log' \) -mtime +14 -delete
  sleep 9
done
