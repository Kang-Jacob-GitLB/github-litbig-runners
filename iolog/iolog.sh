#!/bin/bash
# 10초 간격 I/O 부하 기록: PSI, 디스크별 iostat, dirty, load, D-state 프로세스, CPU 상위 5개
# 10초마다 네트워크 충돌 점검(netstate.py --log → net-YYYY-MM-DD.log, 바뀐 것만)
# 60초마다 컨테이너별 CPU·메모리·누적 블록 I/O(docker stats) — 어느 job 컨테이너가 디스크를 썼는지 대조용
DIR=/var/tmp/iolog-jacob   # 로그는 SSD(/, sdc) — 측정 대상 HDD(sdd·sde)가 막혀도 기록이 밀리지 않게
n=0
while true; do
  F=$DIR/io-$(date +%F).log
  {
    echo "=== $(date '+%F %T') load=$(cut -d' ' -f1-3 /proc/loadavg)"
    echo "psi_io  $(head -1 /proc/pressure/io) | $(tail -1 /proc/pressure/io)"
    echo "psi_mem $(tail -1 /proc/pressure/memory)  psi_cpu $(head -1 /proc/pressure/cpu)"
    grep -E '^(Dirty|Writeback):' /proc/meminfo | tr -s ' ' | tr '\n' ' '; echo
    iostat -dxy sda sdb sdc sdd sde sdf sdg 1 1 | awk '/^Device|^sd/'
    ps -eo state,user,pid,etime,wchan:24,comm | awk '$1=="D"' | head -15 | sed 's/^/D: /'
    ps -eo pcpu,rss,user,comm --sort=-pcpu --no-headers | head -5 | tr -s ' ' | tr '\n' ';' | sed 's/^/top: /'; echo
    if [ $((n % 6)) -eq 0 ]; then
      timeout 20 docker stats --no-stream --format 'ctr: {{.Name}} cpu={{.CPUPerc}} mem={{.MemUsage}} blkio={{.BlockIO}}'
    fi
  } >> "$F" 2>&1
  timeout 20 python3 /home3/jacob/iolog/netstate.py --log 2>>"$F"
  find $DIR \( -name 'io-*.log' -o -name 'lat-*.log' -o -name 'net-*.log' \) -mtime +14 -delete
  n=$((n+1))
  sleep 9
done
