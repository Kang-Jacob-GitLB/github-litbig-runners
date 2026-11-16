# runner-pane mod

Claude Code 의 flightdeck 우측 패널 **안**, flightdeck 카드 아래에 Z840C 카드 3장(runners·disk·network)을 그린다.
별도 탭(pane)은 만들지 않는다 — 예전 버전이 연 `runners` pane 이 남아 있으면 시작 시 닫는다.

## 파일

| 파일 | 역할 |
|---|---|
| `.claude-plugin/marketplace.json` (저장소 루트) | 로컬 마켓플레이스 `litbig-runners`, `source: ./mods/runner-pane` |
| `mods/runner-pane/.claude-plugin/plugin.json` | 이름·버전·`types` |
| `mods/runner-pane/hooks/register.tsx` | 수집(`refresh`)·그리기(`cards`)·훅 등록 |
| `mods/runner-pane/types/index.d.ts` | `Slot`·`Snapshot` 타입, `PluginState['runner-pane'].snap` |
| `mods/runner-pane/tests/pane.test.tsx` | 가짜 명령 출력으로 카드 내용·색 검사 |

## 수집 (1초마다, `$.process.run`, GitHub API 안 씀)

| 명령 | 얻는 것 |
|---|---|
| `systemctl --user is-active github-litbig-jit@1..4` | 슬롯 유닛 상태 |
| `docker ps --format` | `gh-runner-N` 생존, job 컨테이너(`<32hex>_…`)·가동 시간 |
| `journalctl --user -u 'github-litbig-jit@*' -o json` (처음 `--since -7d`, 이후 `--after-cursor`) | 진행 중 job·시작 시각·직전 결과·GitHub 연결 상태 |
| `$.fs.read('/proc/diskstats')` (빈 값이면 `cat`) | sda~sdg 사용률·평균 응답 — 1초 전 표본과의 차이로 직접 계산(iolat 와 같은 식) |
| `tail -n 1 /var/tmp/iolog-jacob/lat-<날짜>.log` | /home3 4KB probe 지연(iolat 만 잼). 첫 틱엔 사용률도 여기서 |
| `sh -c 'grep -H Total /sys/fs/cgroup/blkio/…/blkio.throttle.io_serviced'` (root·user.slice·system.slice·gh-runners/*·docker/*) | 그룹별 IO 횟수 — 1초 차이로 디스크 사용률을 CI·사람·시스템·불명으로 나눔(약 6ms) |
| `$.fs.list('jit/N/_work')` (실행 중 슬롯만, 찾을 때까지) | 저장소 이름 — `_` 로 시작하지 않는 폴더 |
| `head -c 65536 jit/N/_diag/Worker_*.log` (실행 중 슬롯만, job 당 1회) | 워크플로 이름·실행 번호(`"k": "workflow"`, `"k": "run_number"`) |
| `python3 iolog/netstate.py` (**5초마다**, 약 0.2초) | 붙은 PC(`who` + `ss` 연결: sshd 포트(10822)·삼바 445·139·RDP 3389, 이름은 `last -i`)·docker bridge 네트워크 대역·`ip route` 의 docker 경로가 아는 PC IP 를 덮는 충돌 |

한 틱 비용은 약 70ms(docker ps 43 · systemctl 12 · journal 증분 9 · tail 5). 앞 틱이 안 끝났으면 건너뛴다.
GitHub online 은 API 대신 journal 의 러너 출력으로 판단한다: `Listening for Jobs`/`Running job` → online,
job 완료·`Exiting runner`·`대기 시작`·`Connected to GitHub` → 교체 중, `JIT 발급 실패` 등 → 오류.
(러너 프로세스는 살았는데 GitHub 연결만 끊긴 경우나 org 에서 등록이 지워진 경우는 잡지 못한다.)

디스크 막대는 항상 지금 값이다. probe 는 iolat 가 부하 순간에만 줄을 남기므로 70초 넘게 새 줄이 없으면 감춘다.
헤더의 `Ns ago` 는 수집이 3초 넘게 밀릴 때만 나온다.

## 카드

- **runners · Z840C**: busy 수, 슬롯 게이지, 슬롯별 행(● running / ○ idle / ✖ down, 경과 시간, ✓/✗ 직전 결과).
  실행 중 행은 `저장소 · job 이름 · 워크플로 #실행번호` (예: `s3000abr · 정적 분석 · Quality Gate #150`).
  - 저장소: `jit/N/_work/` 아래 `_` 로 시작하지 않는 폴더(러너가 job 시작 때 만든다. 슬롯은 job 마다 비워지므로 그 폴더가 곧 지금 job 의 저장소).
  - job 이름: journal 의 `Running job:` 그대로(워크플로 안의 job 이름. `build / build` 는 재사용 워크플로를 부른 job).
  - 워크플로·번호: job 실행 중 러너가 쓰는 `jit/N/_diag/Worker_*.log` 앞부분의 job 정보에서 한 번 읽어 job 동안 기억.
  - 색: 저장소·job 이름은 기본 글자색(`text`), 구분 점 ` · ` 과 워크플로는 흐리게(`inactive`).
  - 폭: 터미널 칸 수(한글 2칸)로 직접 자른다. 우선순위 진행 시간 > 저장소 > job 이름 > 워크플로 — 넘치면 뒤부터 `…`,
    구분 점이 들어갈 자리가 없으면 점도 뺀다. 오른쪽 진행 시간은 늘 보인다.
  - job 시작 직후 1~2초는 폴더·로그가 아직 없어 job 이름만 보이다가 붙는다.
- runners 카드에는 러너에 관한 것만: `slots ▮▮▯▯ 2/4 · 4/4 online · 교체 중 · 오류 · down` 한 줄, 슬롯 행, `jobs N ctr · stale`,
  6시간 넘은 고아 job 컨테이너 목록, 수집 오류. 수집이 3초 넘게 밀리면 헤더에 `Ns ago`.
- **disk · Z840C** 카드에는 디스크만: 맨 위 색 설명 한 줄(`▮ ci  ▮ user  ▮ system  ▮ unknown`), 그 아래 디스크 7개(sda~sdg)를
  한 줄씩 — 장치·마운트(`sda /home1`), 20칸 막대(5%/칸)·사용률·평균 응답, 마지막에 probe. 줄 수·자리는 고정이다.
  - 막대의 켜진 칸을 1초 동안의 그룹별 IO 횟수 비율로 나눠 색칠한다(최대 나머지 방식).
    `ci`(`claude`) = 러너 컨테이너(`gh-runners/*`) + job 컨테이너(`docker/*` 중 이름이 `<32hex>_…`/`gh-runner-N`),
    `user`(`suggestion`) = `user.slice` + 그 밖의 Docker 컨테이너, `system`(`warning`) = `system.slice`,
    `unknown`(`subtle`) = root 자신(커널 writeback). IO 기록이 없으면 흐린 기본색.
  - 사용률 % 는 90% 이상 빨강 굵게, 50% 이상 노랑. 그룹별 숫자는 표시하지 않는다(막대 색으로만).
  - 디스크 목록·마운트는 `register.tsx` 의 `DISKS` 상수(lsblk 기준). 디스크 구성이 바뀌면 여기를 고친다.
  - 한계: cgroup v1 은 페이지 캐시를 내리는 쓰기(writeback)의 주인을 모른다 — CI 빌드의 sdd 쓰기 대부분이 `unknown` 으로 나온다.
    읽기·fsync·직접 쓰기는 주인이 정확하다. `unknown` 을 ci 로 추정해 칠하지 않는다(사람 빌드 쓰기도 섞인다).
    IO 횟수 비율이라 큰 순차 IO 와 작은 랜덤 IO 를 같게 센다(근사). 사람별로는 못 나눈다(user.slice 하위 없음).
- 색은 flightdeck 테마 키(`claude`·`success`·`warning`·`error`·`inactive`·`subtle`·`text`)를 쓴다.

## 훅 순서 (중요)

flightdeck 의 `ui.render`(Pane, requestId `flightdeck`) 훅은 `next` 를 부르지 않는다. 그래서 runner-pane 이
**바깥**(먼저)에 걸려 `await next(e)` 로 flightdeck 그림을 받아 그 아래에 붙여야 한다.

- user 계층 안의 순서는 문서화돼 있지 않지만, 실측으로 `~/.claude/settings.json` 의 `enabledPlugins`
  **키 순서**를 따랐다. `runner-pane@litbig-runners` 를 flightdeck 보다 앞에 둔다.
- 매처는 `{ component: 'Pane', requestId: 'flightdeck', plugin: '*' }` 다. 패널을 연 플러그인이 flightdeck 이라,
  Claude Code 2.1.323 부터는 `plugin: '*'` 가 없으면 엔진이 이 훅을 부르지 않는다(2026-11-16 실측 — runners·disk·network 카드가 모두 사라졌다).
- project scope 설치로는 바깥에 걸리지 않았다 → user scope 로 설치.
- gist `/download` 로 settings 를 덮으면 순서·항목이 바뀔 수 있다. 카드가 사라지면 여기부터 본다.
- 이 저장소 밖에서 연 세션에서는 `session.root()` 검사로 수집·그리기를 하지 않고 flightdeck 을 그대로 통과시킨다.

## 개발

```bash
claude plugin validate mods/runner-pane   # author·icon 경고 2개는 무시 가능
claude plugin test mods/runner-pane       # 6 tests
# 편집 후 Claude Code 에서 /reload-plugins — 폴더 마켓플레이스라 재설치 불필요
```

tsc 검사는 `mods/runner-pane/.claude-plugin/types/`(엔진이 생성, git 무시)의 tsconfig 를 쓴다.
- **network · Z840C** 카드: 헤더 오른쪽 `충돌 없음`(초록) / `⚠ 충돌 N`(빨강, 테두리도 빨강), 색 설명 한 줄(`▮ ci  ▮ user  ▮ system`),
  충돌 줄(`⚠ 대역 네트워크 · 설명 → 걸린 PC IP`), `pc` 목록(사용자·IP·ssh/smb), `docker` 목록(색·대역·이름 · 붙은 컨테이너).
  - 충돌 = docker 경로(docker0·br-*)가 아는 PC IP(지금 접속 + wtmp 기록)를 덮는 것. 서버가 그 PC 로 가는 응답을 bridge 로 보내
    SSH·삼바가 끊긴다(2026-11-11 실측). Docker 가 모르는 잔재 경로(data-root 이전 전 bridge)도 판정에 넣지만 목록에는 충돌일 때만 나온다.
  - SSH 는 `who` 와 sshd 포트(sshd_config, 이 서버는 10822) 연결 둘 다로 잡는다 — tmux·VS Code 원격은 `who` 에 PC IP 가 안 남는다.
  - who·last 에 IP 가 안 남는 notty SSH(감시 계정 `lbmon` 등)는 `sshd: 이름@notty` 세션 중 아직 이름이 안 붙은 계정이 하나이고,
    1분 넘게 이어진 이름 없는 SSH PC 도 하나일 때만 짝지어 `이름?`(추정)으로 표시한다. 1분 기준은 SSH 포트(외부 공개)에 잠깐 붙는
    인터넷 스캐너를 빼려는 것이고, 처음 본 시각은 로거가 `net-state.json` 의 `seen` 에 남긴다.
  - 삼바·RDP·tmux 로만 보이는 PC 는 같은 IP 의 SSH 기록이 없으면 이름을 `?` 로 둔다(smbstatus 는 root 필요). ci 네트워크는 job 컨테이너 마운트에서 슬롯 번호를 찾는다.
  - 판정 코드는 로거와 같은 `iolog/netstate.py` — 로거가 10초마다 바뀐 것만 `net-<날짜>.log` 에 남긴다([disk-contention.md](disk-contention.md) 로거 표).
