# 러너 구조 상세

## 연혁

| 날짜 | 변경 |
|---|---|
| 2026-11-05 | systemd 상시 러너(`1/`~`4/`, CPUAffinity 고정)에서 Docker 1회용 JIT 4슬롯으로 전환. 옛 unit 은 `_backup/legacy-units-*.tgz` |
| 2026-11-06 | s3000abr QG·Build 를 Z840C(`ubuntu-z840c-litbig`)로 이전. Z840B 러너 4대 org 에서 삭제 |
| 2026-11-10 | 슬롯 시작 때 고아 job 컨테이너·네트워크 정리 추가 (`f950102`) |
| 2026-11-10 | 러너 본체를 공용본 하드링크로 전환 (`956ce29`) |
| 2026-11-10 | 러너 이미지 apt 를 국내 미러(`mirror.kakao.com`)로, `qemu-user-static` 미리 설치 |
| 2026-11-11 | `wrap/docker` 가 job 네트워크에 `10.250.x.0/24` 를 직접 지정(사무실 대역 충돌로 SSH·삼바 끊김 해소) |

## 왜 Docker 1회용인가

- 요구: job 마다 hosted runner 처럼 깨끗한 환경, 러너당 코어 고정 없이 16코어 분량 제한.
- sudo 없음 + cgroup v1/systemd 237 이라 user unit 의 CPUQuota 가 안 먹는다 → Docker `--cpus` 로 해결.
- 오토스케일은 하지 않는다(최대 4 슬롯 고정, 사용자 결정).

## slot.sh 루프

```
docker rm -f gh-runner-N            # 이전 잔여 러너 컨테이너
loop:
  docker·이미지 준비 대기
  cleanup_offline                   # gh api: 이 슬롯 접두사의 offline 등록만 DELETE
  cleanup_orphans                   # 6h 넘은 <32hex>_* 컨테이너, github_network_* 삭제
  update_pkg                        # 1시간 1회 actions/runner 최신 릴리스 확인 → _pkg/runner.tar.gz
  docker run --rm -u 0 ... rm -rf /jit/N   # job 컨테이너가 root 로 남긴 파일까지 삭제
  link_tree                         # _pkg/tree-<ver> → jit/N 하드링크
  generate-jitconfig (env 로 전달, ps 노출 방지)
  docker run --rm --name gh-runner-N ... $SLOT/run.sh   # job 1건
  20초 미만 종료면 30초 쉼(등록 폭주 방지)
```

SIGTERM 은 slot.sh 만 받고(`KillMode=process`), `docker stop -t 300`(SIGINT)으로 진행 중 job 정리를 기다린다.

## 러너 컨테이너 옵션과 이유

| 옵션 | 이유 |
|---|---|
| `--cpus=16 --cpu-shares=256 --memory=24g` | 코어 고정 없이 16코어 분량, 경합 시 사용자 프로세스에 양보 |
| `--cgroup-parent=/gh-runners` | 러너가 `/proc/1/cgroup` 의 `:/docker/` 를 보면 컨테이너 안이라 판단해 `container:` job 을 거부 |
| `-v /var/run/docker.sock` + `--group-add docker` | `container:` job·services 를 형제 컨테이너로 띄움 |
| 슬롯·ccache·wrap·toolcache·mesoncache 를 **같은 절대경로**로 마운트 | 형제 컨테이너가 받는 `_work`·externals 경로가 호스트에서도 유효해야 함 |
| `_sdk` → `/opt/sdk` | 공용 SDK 저장소(처음 쓰는 job 이 채움) |
| `PATH` 앞에 `wrap/` | `docker create/run` 에 같은 제한·마운트를 자동으로 붙임 |
| `OMP_NUM_THREADS=16 NPROCS=16` | 빌드 병렬도를 16으로 |

`wrap/docker` 는 job 컨테이너(`container:`/`services:`)와 step 안의 `docker run` 에 같은 제한을 붙인다.

`docker network create`(러너의 `github_network_*`, step 의 것)에는 `--subnet 10.250.<n>.0/24` 를 붙인다(2026-11-11).
Docker 기본 풀은 172.17~31/16 다음 192.168.0.0/16 을 /20 씩 순서대로 내주는데, job 네트워크가 192.168.0.0/20 을
받자 사무실 PC(192.168.10.x·11.x)로 가는 서버 응답이 docker bridge 로 빠져 SSH·삼바가 job 이 끝날 때까지 끊기고
재접속도 안 됐다(서버 안 tmux 는 멀쩡). 래퍼는 안 쓰는 /24 를 고르고, 다른 슬롯과 동시에 같은 대역을 잡아 겹치면 다음 후보로 넘어간다.
`--subnet` 등 IPAM 옵션을 직접 줬거나 bridge 가 아닌 드라이버면 손대지 않는다. 래퍼를 거치지 않는 `docker compose`
네트워크와 다른 사용자의 네트워크는 여전히 기본 풀을 따르므로, 근본 해결은 관리자가 `/etc/docker/daemon.json` 에
`default-address-pools` 를 지정하는 것이다.
`_mesoncache` 는 job 컨테이너에 붙이지 않는다 — root 로 도는 job 컨테이너가 0600 으로 저장한 파일을
uid 1004 러너 빌드가 못 읽는다(2026-11-05 실측).

docker.sock 공유 때문에 job 이 `docker run` 을 래퍼 없이 절대경로로 부르면 제한을 우회할 수 있다
(B4000 RunContainer.sh 사례: `--cpus=20`·메모리 무제한·privileged·`-j37`).

## 러너 이미지 (`_container/Dockerfile`)

- Docker data-root 는 sdg `/home6/docker-data`(2026-11-10 이전). data-root 가 바뀌어 비면 `docker build -t litbig/gh-runner:latest _container/`
  로 다시 만든다(처음부터 약 5분). 그 전까지 슬롯은 「docker/이미지 대기」로 기다리다 이미지가 생기면 저절로 등록한다.

- 바탕 `ghcr.io/actions/actions-runner:latest`(Ubuntu 24.04) + hosted 러너 유사 apt 도구·nodejs·gh·git-lfs.
- **apt 서버는 국내 미러** `mirror.kakao.com`(Dockerfile 맨 앞 층 — 처음부터 빌드할 때도 미러로 받는다) — 기본값(archive·security.ubuntu.com)은 2026-11-10 응답 없음/초당 80KB 로
  job 의 `apt-get update` 가 37초~7분 걸렸다(미러 3초). 러너 컨테이너에서 바로 도는 job 의 apt 는 이 설정을 따르고,
  별도 job 컨테이너(`container:`) 안의 apt 는 그 이미지 설정을 따른다(영향 없음).
- **자주 쓰는 패키지 미리 설치**: `qemu-user-static`(s3000abr Build 가 매번 설치). job 마다 받아 풀고 지우던
  sde 쓰기(~150MB)를 없앤다. 추가할 때는 Dockerfile **맨 끝** 층에 넣어 앞 층 캐시를 살린다(빌드 ~11초).
- 바꾸기 전 이미지는 `litbig/gh-runner:prev` 로 태그해 둔다. 되돌리기: `docker tag litbig/gh-runner:prev litbig/gh-runner:latest` 후 슬롯 재시작.

## 러너 본체 공유 (하드링크)

- 버전마다 `_pkg/tree-<ver>/` 에 한 번 풀고 파일을 `a-w` 로 둔다. 슬롯에는 `cp -al` 로 깐다.
- 이전: 교체마다 218MB 압축 → 683MB·9,400 파일을 sdd 에 씀(하루 70회 ≈ 48GB). 이후: 0.2초, 데이터 쓰기 없음.
- 같은 파일시스템(/home3)이어야 하드링크가 된다 — 공용본을 다른 디스크로 옮기면 깨진다.
- 쓰기 금지라 `run.sh` 의 `cp -f run-helper.sh.template run-helper.sh` 같은 덮어쓰기는 링크를 끊고 새 파일을 만든다.
- 막지 못하는 것: 권한을 되돌려 고치거나(uid 1004), 러너 컨테이너 `runner` 사용자의 sudo 로 root 쓰기를 하면 공용본이 바뀐다.
  공용본이 의심되면 `_pkg/tree-<ver>` 를 지우면 다음 교체 때 다시 푼다.
- 버전이 바뀌면 새 tree 를 만들고 옛 tree 를 지운다. 아직 옛 버전으로 도는 슬롯은 링크라 파일이 남는다.
- 확인: `stat -c %h jit/1/bin/Runner.Listener` → 슬롯 4개 + 공용본 = 5.

## 고아 job 컨테이너 정리

job 이 취소되면 러너가 job 컨테이너(`<32hex>_<이미지>_<6자리>`)와 `github_network_*` 를 못 지우고 끝날 때가 있다
(2026-11-09 s3000abr「정적 분석」Canceled → 26시간 잔존). 1회용 러너라 챙길 주인이 없으므로 slot.sh 가
**6시간**(GitHub job 최대 시간) 넘은 것만 지운다. 사람이 이름 붙인 컨테이너(`eyel-b4000amr-pr01-image_qgimg` 등)는
이름 형식이 달라 대상이 아니고, 네트워크는 비어 있을 때만 지워진다.

## GitHub API 사용량

등록 API(`generate-jitconfig`·runner 목록·삭제)는 **러너 전용 세분화 토큰**으로 부른다(2026-12-02 개인 classic PAT 에서 교체).
- 토큰「litbig-runners」: Resource owner `litbig-git`, Organization permissions **Self-hosted runners: Read and write** 만,
  Repository access 는 Public repositories(사내 private 저장소 접근 없음), 만료 **2027-03-02**. 여러 머신 공용 이름이다.
- 보관: `~/.config/gh-runner/hosts.yml`(0600, 폴더 0700). unit drop-in `github-litbig-jit@.service.d/token.conf` 의
  `Environment=GH_CONFIG_DIR=%h/.config/gh-runner` 로 slot.sh 의 gh 만 이 토큰을 본다. 개인 gh(`~/.config/gh`, `~/.bashrc` 의 `GITHUB_TOKEN`)는 그대로.
- job 컨테이너에는 들어가지 않는다(러너에는 1회용 JIT 설정만 넘긴다). 인수 때 조직 GitHub App 으로 바꿀 예정.

토큰 한도 5,000/시간. slot.sh 교체 1회당 2~3회(offline 정리·JIT 발급), 패키지 확인 1회/시간,
runner-pane 은 GitHub API 를 쓰지 않는다(journal 로 판단). 한도 초과 시 JIT 발급이 실패해 슬롯이 30초씩 쉬므로
다른 도구에서 같은 토큰으로 API 를 짧은 주기로 부르지 않는다.
