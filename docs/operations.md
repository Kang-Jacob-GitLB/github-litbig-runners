# 운영 명령

## 상태

org 러너 API 는 개인 토큰이 아니라 **러너 전용 토큰**으로 부른다(개인 토큰에는 org 관리 권한을 두지 않는다).

```bash
R="env -u GITHUB_TOKEN -u GH_TOKEN GH_CONFIG_DIR=$HOME/.config/gh-runner"   # 러너 전용 토큰
systemctl --user status 'github-litbig-jit@*' --no-pager
for i in 1 2 3 4; do echo "$i $(systemctl --user is-active github-litbig-jit@$i)"; done
$R gh api orgs/litbig-git/actions/runners -q '.runners[] | select(.name|startswith("ubuntu-z840c-litbig-")) | "\(.name) \(.status) busy=\(.busy)"'
docker ps --format '{{.Names}}\t{{.Status}}' | grep -E '^gh-runner|^[0-9a-f]{32}_'
journalctl --user -u 'github-litbig-jit@*' --since -1h -o cat | grep -E 'Running job|completed with'
stat -c %h jit/1/bin/Runner.Listener      # 러너 본체 링크 수(정상 5)
gh api rate_limit -q .resources.core
```

## 슬롯 재시작 (busy 슬롯 제외)

```bash
for i in 1 2 3 4; do
  b=$($R gh api orgs/litbig-git/actions/runners -q ".runners[] | select(.name|startswith(\"ubuntu-z840c-litbig-$i-\")) | select(.status==\"online\") | .busy")
  [ "$b" = true ] && { echo "slot $i busy — 건너뜀"; continue; }
  systemctl --user restart github-litbig-jit@$i; sleep 15
done
```

## 러너 토큰 확인·교체

러너 등록은 러너 전용 토큰(`~/.config/gh-runner`, 2027-03-02 만료)을 쓴다. 개인 gh 와 섞지 않는다.

```bash
R="env -u GITHUB_TOKEN -u GH_TOKEN GH_CONFIG_DIR=$HOME/.config/gh-runner"
$R gh auth status                                   # 러너 토큰 상태
$R gh api -i orgs/litbig-git/actions/runners | grep -i token-expiration   # 만료일
# 교체: 새 세분화 토큰(org litbig-git, Self-hosted runners R/W 만)을 만든 뒤 — 셸의 GITHUB_TOKEN 이 있으면 저장이 거부되므로 env -u 필수
read -rs t; printf '%s\n' "$t" | $R gh auth login --with-token && echo 저장됨; unset t
# → 위「슬롯 재시작」으로 반영(drop-in 은 그대로)
```

drop-in 설치(새 머신·계정): `mkdir -p ~/.config/systemd/user/github-litbig-jit@.service.d && cp _container/github-litbig-jit@.service.d/token.conf ~/.config/systemd/user/github-litbig-jit@.service.d/ && systemctl --user daemon-reload`

## slot.sh 안전하게 바꾸기

```bash
cp _container/slot.sh _container/slot.sh.new   # 편집은 .new 에
bash -n _container/slot.sh.new && mv _container/slot.sh.new _container/slot.sh
# → 위 재시작으로 반영. 한 슬롯 먼저 → 실제 job 성공 확인 → 나머지
```

함수만 시험하려면 `sed -n '/^func() {/,/^}/p' slot.sh > /tmp/f.sh` 로 떼어 `docker rm`·`rm` 을 `echo` 로 바꿔 돌린다.

## 러너 이미지 다시 빌드

```bash
docker tag litbig/gh-runner:latest litbig/gh-runner:prev   # 되돌릴 수 있게 먼저
docker build -t litbig/gh-runner:latest _container/
# 다음 교체부터 새 이미지 사용. 진행 중 job 에는 영향 없음. 바로 쓰려면 busy=false 슬롯 재시작
# 되돌리기: docker tag litbig/gh-runner:prev litbig/gh-runner:latest → 슬롯 재시작
```

## 로거

```bash
systemctl --user status iolog iolat --no-pager
tail -f /var/tmp/iolog-jacob/lat-$(date +%F).log
python3 /home3/jacob/iolog/ioevents.py $(date +%F) --from 13:00 --to 14:00
python3 /home3/jacob/iolog/ioevents.py $(date +%F) --net     # docker 경로 충돌 구간·끊긴 SSH·삼바
python3 /home3/jacob/iolog/netstate.py | python3 -m json.tool   # 지금 접속 PC·docker 대역·충돌
```

## 디스크 부하 원인 찾기

```bash
iostat -dxy sdd sde 1 5
for i in $(seq 10); do ps -eo stat,user,pid,comm,wchan:20 --no-headers | awk '$1~/^D/'; sleep 1; done | sort | uniq -c | sort -rn
docker stats --no-stream --format '{{.Name}}\t{{.BlockIO}}'     # 두 번 떠서 차이 비교
ps -eo user,pid,etime,stat,args --sort=start_time --no-headers | awk '$1!="root"' | tail -20
```

판단 기준과 지난 측정은 [disk-contention.md](disk-contention.md).

## 비상

| 상황 | 조치 |
|---|---|
| 러너 본체 공용본 손상 의심 | `chmod -R u+w _pkg/tree-<ver> && rm -rf _pkg/tree-<ver>` → 다음 교체 때 재생성 |
| 고아 job 컨테이너가 남음 | 6시간 뒤 다음 교체 때 자동 삭제. 급하면 이름이 `<32hex>_` 인 것만 `docker rm -f` |
| 슬롯이 등록 실패 반복 | `journalctl --user -u github-litbig-jit@N` 에서 `JIT 발급 실패` 확인 → `GH_CONFIG_DIR=~/.config/gh-runner gh auth status`(러너 토큰 만료·승인), rate limit |
| offline 등록이 쌓임 | 다음 교체 때 이 슬롯 접두사 것만 자동 삭제 |
| SSH·삼바가 끊기고 재접속 불가인데 서버 안 tmux 는 멀쩡 | 디스크가 아니라 네트워크. `ip route` 에 사무실 PC 대역(192.168.0.0/20 등)을 덮는 `br-*` 경로가 있는지, `last -i` 의 끊긴 시각이 job 시작과 맞는지 본다. job 네트워크는 래퍼가 `10.250.x` 로 잡으므로, 남은 원인은 다른 사용자 네트워크 → 관리자에게 `default-address-pools` 요청 |
