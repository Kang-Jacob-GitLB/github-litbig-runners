# github-litbig-runners — Z840C 셀프호스트 러너

litbig-git org 의 GitHub Actions 셀프호스트 러너를 Z840C 서버에서 돌리는 설정·스크립트 저장소.
러너는 **Docker 1회용(JIT) 4슬롯** 구조이고, 같은 서버의 사용자 홈과 HDD 를 나눠 써서 생기는
디스크 경합을 측정·완화하는 도구(iolog)와 상태 패널(runner-pane mod)도 여기 있다.

> **단기 사용을 위한 임시 저장소다.** 러너 운영을 다른 담당자·litbig-git org 쪽으로 넘기기 전까지만 개인 계정에 둔다.
> 장기 운영 저장소로 쓰지 말고, 인계 때 org 저장소로 옮기거나 폐기한다.

원격: `git@github.com:Kang-Jacob-GitLB/github-litbig-runners.git` (개인 계정 public — 2026-12-02 전환, 브랜치 main. 비밀 값·자격증명 경로는 화이트리스트 .gitignore 로 계속 막는다)

## 서버 제약 (먼저 알 것)

- 사용자 jacob(uid 1004)은 **sudo 없음**, docker 그룹만. 시스템 설정(/etc, 디스크 마운트, Docker data-root)은 관리자 몫.
- git **2.17**: `git init -b`, `git rev-parse --path-format`, partial clone 불가.
- glibc **2.27**: 최신 바이너리(gws 등 GLIBC_2.29 요구) 실행 불가.
- cgroup v1 · systemd 237: user unit 의 CPUQuota·IO 제한이 안 먹는다 → 제한은 Docker 옵션으로 건다.
- `pkill -f iolog` 처럼 넓은 패턴 kill 금지(자기 셸까지 죽는다). systemctl 이나 PID 로 다룬다.

## 디스크 배치

| 장치 | 마운트 | 누가 쓰나 |
|---|---|---|
| sdc (SSD) | `/` (`/tmp`, `/var/tmp` 포함) | OS, 로거 로그 `/var/tmp/iolog-jacob/` |
| sdd (HDD) | `/home3` | jacob·david 홈 + **러너 작업폴더(`jit/N/_work`)·ccache·공용 러너 본체** |
| sde (HDD) | `/home4` | oliver 홈·삼바 (2026-11-10 까지 Docker data-root 도 여기) |
| sdg (HDD) | `/home6` | **Docker data-root** `/home6/docker-data`(2026-11-10 관리자 이전) + 쓰지 않는 `lewis` 홈 |

/home1~6 은 각각 별도 물리 HDD(RAID 없음). sda `/home1` = sunny·wyatt, sdb `/home2` = 비어 있음, sdf `/home5` = ispark·leo. 경합 분석은 [docs/disk-contention.md](docs/disk-contention.md).

## 저장소 구성

| 경로 | 내용 | git |
|---|---|---|
| `_container/slot.sh` | 슬롯 1개를 도는 루프(등록→job 1건→폐기) | 추적 |
| `_container/Dockerfile` | 러너 이미지 `litbig/gh-runner:latest`(hosted ubuntu 유사 도구, apt 국내 미러, qemu 미리 설치) | 추적 |
| `_container/wrap/docker` | job 컨테이너에 같은 CPU·메모리 제한·ccache·SDK 마운트를 붙이고, job 네트워크를 `10.250.x.0/24` 로 잡는 docker 래퍼(수정 즉시 모든 슬롯에 반영 — `.new` 로 쓰고 `mv`) | 추적 |
| `_container/github-litbig-jit@.service` | 슬롯 systemd user unit(원본은 `~/.config/systemd/user/`, 내용 동일) | 추적 |
| `_container/github-litbig-jit@.service.d/token.conf` | unit drop-in — 러너 등록에 쓰는 gh 를 러너 전용 토큰(`GH_CONFIG_DIR=~/.config/gh-runner`)으로 돌린다 | 추적 |
| `iolog/` | 디스크 로거 `iolog.sh`·`iolat.py`, 네트워크 충돌 점검 `netstate.py`(로거가 10초마다 `net-*.log`), 분석기 `ioevents.py`(`--net`)·unit 사본 | 추적 |
| `mods/runner-pane/` | Claude Code mod — flightdeck 패널 아래 러너·디스크 카드 | 추적 |
| `.claude-plugin/marketplace.json` | 이 저장소를 로컬 마켓플레이스 `litbig-runners` 로 노출 | 추적 |
| `README.md` | 임시 저장소 안내·문서 링크(GitHub 첫 화면) | 추적 |
| `docs/` | 상세 문서 | 추적 |
| `jit/N/` | 슬롯 작업 디렉터리(러너 본체 하드링크·`.runner`·`.credentials`·`_work`) | **절대 커밋 금지** |
| `_pkg/` | 러너 패키지 `runner.tar.gz`·`VERSION`·공용본 `tree-<버전>/` | 무시 |
| `_ccache*`, `_sdk`, `_toolcache`, `_mesoncache` | 공용 캐시 | 무시 |
| `1/`~`4/`, `_backup/` | 2026-11-05 이전 상시 러너 잔재(`.env` 등 자격증명 포함) | **절대 커밋 금지** |

`.gitignore` 는 **화이트리스트**(`/*` 후 `!/경로`)다. 새 최상위 파일·폴더를 추적하려면 `!/이름` 을 추가한다.
러너 자격증명(`.credentials`, `.credentials_rsaparams`, `.runner`, `.env`)이 들어갈 수 있는 경로는 열지 않는다.

## 러너 구조 요약

- 서비스 `github-litbig-jit@1..4` (user unit, linger). `slot.sh <N>` 이 무한 루프로:
  1. 이 슬롯 이름의 offline 등록 삭제 → 6시간 넘은 고아 job 컨테이너·`github_network_*` 삭제
  2. 러너 패키지 최신화(1시간 1회) → 슬롯 비우기(root 컨테이너로 `rm -rf jit/N`)
  3. 러너 본체를 공용본 `_pkg/tree-<버전>` 에서 **하드링크**(`cp -al`)로 깐다
  4. `generate-jitconfig` 로 JIT 등록(토큰: 러너 전용 세분화 PAT `~/.config/gh-runner`, 개인 gh 와 분리 — 2026-12-02) → `docker run --rm gh-runner-N` 으로 job 1건 → 종료
- 러너 컨테이너: `--cpus=16 --cpu-shares=256 --memory=24g`, `--cgroup-parent=/gh-runners`(필수 — 러너가
  `/proc/1/cgroup` 의 `:/docker/` 를 보면 container: job 을 거부), docker.sock 공유, 슬롯·캐시는 **호스트와 같은 절대경로**로 마운트.
- 라벨 `self-hosted, Linux, X64, ubuntu-z840c-litbig`. 이름 `ubuntu-z840c-litbig-<N>-<epoch36>`.
- 상세·설계 이유: [docs/architecture.md](docs/architecture.md)

## 자주 하는 작업

운영 명령 모음은 [docs/operations.md](docs/operations.md). 핵심만:

```bash
systemctl --user status 'github-litbig-jit@*'                 # 슬롯 상태
journalctl --user -u github-litbig-jit@1 -f                   # 슬롯 로그
env -u GITHUB_TOKEN GH_CONFIG_DIR=~/.config/gh-runner gh api orgs/litbig-git/actions/runners -q '.runners[] | "\(.name) \(.status) \(.busy)"'   # 러너 전용 토큰
python3 /home3/jacob/iolog/ioevents.py 2026-11-10 --from 13:00 --to 14:00   # 멈춤 시각 대조
```

- **slot.sh 수정 반영**: 실행 중인 bash 가 파일을 읽고 있으므로 제자리 편집 대신 `slot.sh.new` 로 쓰고
  `bash -n` 검사 후 `mv` 로 교체(새 inode). 적용은 슬롯 재시작 시점 — **busy=false 인 슬롯만** 하나씩
  `systemctl --user restart github-litbig-jit@N`. busy 슬롯을 재시작하면 진행 중 job 이 끊긴다.
- **검증**: 실제 job 으로 확인한다. 완료된 워크플로 재실행(`gh run rerun <id> -R litbig-git/<repo>`)은
  PR 댓글 등 외부 부작용이 있으니 대상 run 을 사용자에게 확인받는다. job 이 어느 슬롯에 갈지는 보장되지 않는다.

## runner-pane mod

flightdeck 패널 카드 **아래**에 runners 카드(슬롯·online·`저장소 · job · 워크플로 #번호`·진행 시간·job 컨테이너)와
disk 카드(디스크 7개 sda~sdg 를 한 줄씩, 20칸 막대를 ci·user·system·unknown 색으로 나눔·probe), network 카드(접속 PC·docker 대역·경로 충돌, 5초)를 그린다.
이 저장소에서 연 세션에서만 동작. **1초마다 로컬만** 읽는다(systemctl·docker·journal 증분·`/proc/diskstats`·blkio cgroup·`_work`·`_diag`) —
GitHub API 는 쓰지 않는다(online 은 journal 의 러너 출력으로 판단).
- 설치: user scope `runner-pane@litbig-runners`(폴더 마켓플레이스라 편집 후 `/reload-plugins` 만으로 반영).
- **`~/.claude/settings.json` 의 `enabledPlugins` 에서 runner-pane 이 flightdeck 보다 앞에 있어야** 보인다
  (flightdeck 의 Pane 훅이 next 를 안 불러 runner-pane 이 바깥에 걸려야 함). gist `/download` 후 사라지면 이 순서부터 확인.
- 훅 매처에 **`plugin: '*'`** 가 있어야 한다 — 패널을 연 것은 flightdeck 이라, Claude Code 2.1.323 부터 이게 없으면 훅이 아예 안 불린다(2026-11-16 카드 전부 사라짐).
- 검사: `claude plugin validate mods/runner-pane`, `claude plugin test mods/runner-pane`.
- 상세: [docs/runner-pane.md](docs/runner-pane.md)

## 작업 규칙

- **이 저장소 main 은 커밋하면 바로 push** 한다(사용자 지시, 2026-11-11 — 아래 문서 점검은 그대로). 그 밖의 원격 생성·
  워크플로 재실행·GitHub API 쓰기·litbig-git 저장소 push 는 **사용자 확인 후**.
- **push 전 문서 점검**: push 할 커밋들(`git log origin/main..HEAD`, `git diff origin/main --stat`)의 동작·구조·명령·
  수치 변경이 `CLAUDE.md`·`docs/*.md`·`plugin.json`/`marketplace.json` 설명에 반영됐는지 확인한다. 낡은 서술을
  grep 으로 찾고(예: 바뀐 주기·옛 명령·없앤 기능 이름), 빠졌으면 고쳐 같은 push 에 포함한다. 점검 결과를 한 줄로 보고한다.
- litbig-git 저장소 PR: 본문 첫 줄 `Ticket number : WDSW2D2510-92`(러너/CI 작업), 제목엔 티켓 키 없음. 머지는 항상 squash.
- 다른 사용자(oliver·david·sunny)의 프로세스·컨테이너는 건드리지 않는다. 보고만 한다.
- 디스크 부하 질문에는 추정이 아니라 측정으로 답한다(iostat·lat 로그·journal job 구간 대조). 다른 사용자
  `/proc/<pid>/io` 는 권한이 없어 직접 볼 수 없다는 한계를 밝힌다.
