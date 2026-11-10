#!/bin/bash
# Z840C 먹통 원인 기록기(읽기 전용) — 5초마다 부하·메모리·dirty·PSI·디스크별 처리량/지연·네트워크·D 상태 프로세스,
# 30초마다 컨테이너별 CPU·메모리·누적 디스크 I/O 를 남긴다. 로그는 SSD(/) 에 쓴다 — HDD 가 막혀도 기록이 끊기지 않게.
# 샘플 시각이 5초보다 크게 벌어지면 그 자체가 서버 정지의 증거다.
L=/tmp/claude-1004/-home3-jacob-github-litbig-runners/19bfabea-a8e6-4797-b465-7ab42ad2bb85/scratchpad/diag
mkdir -p "$L"; n=0
while :; do
  f=$L/rec-$(date +%Y%m%d).log
  {
    echo "=== $(date '+%F %T') load=$(cut -d' ' -f1-3 /proc/loadavg)"
    grep -E '^(MemAvailable|Dirty|Writeback):' /proc/meminfo | tr -s ' ' | tr '\n' ' '; echo
    for r in cpu memory io; do echo "psi-$r $(sed -n 1p /proc/pressure/$r) | $(sed -n 2p /proc/pressure/$r)"; done
    iostat -dxy 1 1 sda sdb sdc sdd sde | awk '/^sd/{printf "%s r=%.0fMB/s w=%.0fMB/s r_await=%sms w_await=%sms util=%s%% | ", $1,$4/1024,$5/1024,$10,$11,$NF} END{print ""}'
    awk '/eno1:/{printf "net eno1 rx=%d tx=%d bytes\n", $2, $10}' /proc/net/dev
    s=$(date +%s%N); timeout 30 dd if=/dev/zero of=/home3/jacob/.diag_probe bs=4k count=1 oflag=dsync 2>/dev/null && echo "home3 fsync4k=$(( ($(date +%s%N)-s)/1000000 ))ms" || echo "home3 fsync4k=TIMEOUT(30s)"
    echo "D-state: $(ps -eo pid,user,stat,comm --no-headers | awk '$3 ~ /^D/ {printf "%s/%s ", $4, $2}')"
    ps -eo pid,user,rss,pcpu,comm --sort=-pcpu --no-headers | head -5 | tr -s ' ' | tr '\n' ';'; echo
    if [ $((n % 6)) -eq 0 ]; then echo "--- docker"; timeout 25 docker stats --no-stream --format '{{.Name}} cpu={{.CPUPerc}} mem={{.MemUsage}} blkio={{.BlockIO}}'; fi
  } >> "$f" 2>&1
  n=$((n+1))
  find "$L" -name 'rec-*.log' -mtime +14 -delete
  sleep 4
done
