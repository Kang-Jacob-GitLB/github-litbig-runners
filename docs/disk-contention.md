# Z840C 디스크 경합

## 결론

사용자 SSH·삼바 멈춤의 원인은 CPU·메모리가 아니라 **HDD I/O 경합**이다(2026-11-09: 3시간 대기 비율
CPU 0.2% · 메모리 ≈0% · 디스크 4.8%, 순간 최대 37%). 러너 작업폴더(sdd)와 Docker data-root(sde)가
사용자 홈과 같은 HDD 에 있었다(Docker 는 2026-11-10 sdg 로 이전, 아래).

근본 해결은 **관리자**가 러너 작업폴더·Docker data-root(~96GB)를 사용자 홈이 없는 디스크로 옮기는 것
(다운타임 필요). 단기 완화: s3000abr 검증빌드 `-g1`, 근무시간 슬롯 4→3(미적용).

> **2026-11-11 정정**: SSH·삼바가 **끊기고 재접속이 안 되던** 증상(서버 안 tmux 는 멀쩡)은 디스크가 아니라 job Docker
> 네트워크가 사무실 PC 대역(192.168.0.0/20)과 겹친 네트워크 문제였다(`last -i` 의 끊김 시각 = QG 시작, 복구 = 동적 분석 종료).
> 디스크 경합은 /home3 사용자의 **느려짐**만 설명한다. 조치는 [architecture.md](architecture.md) 의 래퍼 절.

## 무엇이 디스크를 채우나 (2026-11-10 측정)

90% 이상 바빴던 초를 journal 의 job 구간과 대조했다(iolat `E` 줄 기준).

| 디스크 | 90%↑ 초 (하루) | job 실행 중 | job 종료 후 60초(정리) | CI 없음 |
|---|---|---|---|---|
| sdd | 2531 | 58% | 1% | 39% (거의 0시대) |
| sde | 1941 | 9% | 2% | 87% (거의 0~1시대) |

- **밤 0~1시**: root `updatedb.mlocat`(파일 이름 색인 cron). 근무시간과 무관.
- **근무시간 sdd**: job 안의 checkout·빌드 출력·ccache. s3000abr QG 빌드·동적분석이 큼(job 당 최대 17G).
- **근무시간 sde (08시 이후 이틀)**: 942초 중 job 중 235초(25%), 나머지는 사용자 작업.
  job 안에서는 시작 60초(job 컨테이너 이미지 확인·pull·생성)와 중간(컨테이너 쓰기 영역)에 몰림.
  상위 job: 동적 분석 186초 · 정적 분석 149초 · build/build 131초. `image 생산`(16분)은 3초뿐.
- **러너 교체**: sde 최대 16%·5초, 약 4MB(컨테이너 메타데이터). 부하 원인 아님.
- **job 정리(컨테이너 삭제)**: 1~2%. 원인 아님.
- **비 CI 사례**:
  - oliver 커널 빌드 최종 링크(`ld -o vmlinux.o`, `-g`)가 sde 에 초당 165MB 씀(13:23).
  - 다른 사용자의 Claude Code 세션이 띄운 `bfs`/`ugrep` 전체 트리 검색이 sde 를 1분 넘게 100% 로 붙잡음
    (초당 300~900회 4KB 랜덤 읽기).

## 완료된 조치

- **2026-11-10 17시: 관리자가 Docker data-root 를 sde `/home4/docker` → sdg `/home6/docker-data` 로 옮겼다.**
  새 위치는 빈 상태로 시작했다(이미지·컨테이너 0). 러너 이미지는 `docker build` 로 다시 만들었고(301초, 미러 덕),
  job 컨테이너 이미지는 첫 job 때 다시 받는다. 다른 사람의 컨테이너(개발 컨테이너·tailscale·ota-postgres 등) 복구는 관리자 몫.
  러너 작업폴더는 아직 sdd `/home3` — sdd 경합(근무시간 CI 부하의 주력)은 남아 있다.

| 조치 | 효과 |
|---|---|
| EYEL-B4000AMR PR #15: qg-image sparse checkout, 빌드 컨테이너 16코어·24G·RK_JOBS16 | checkout 3m36s→4s (2026-11-09 기준 미머지·리뷰 대기) |
| 러너 본체 하드링크 공유 | 교체마다 sdd 683MB 쓰기 제거 |
| 고아 job 컨테이너 정리 | 취소된 job 잔여물 누적 방지 |

## 로거

| 서비스 | 주기 | 내용 | 로그 |
|---|---|---|---|
| `iolog.service` | 10초 | iostat(sda~g), Dirty/Writeback, D 상태 프로세스, CPU top 5, 60초마다 docker stats | `/var/tmp/iolog-jacob/io-YYYY-MM-DD.log` |
| (iolog.service 안) `netstate.py --log` | 10초 | docker 경로가 PC 를 덮는 충돌 시작·끝(`CONFLICT+`/`CONFLICT-`, 걸린 PC·지속 시간), SSH 세션·삼바 연결 생김·끊김(`SSH±`·`SMB±`). 바뀐 것만 | `/var/tmp/iolog-jacob/net-YYYY-MM-DD.log` |
| `iolat.service` | 1초 diskstats · 2초 probe | 디스크별 util/await/queue, `/home3` 4KB O_DIRECT 읽기 지연. 부하 순간만 `E` 줄, 분마다 `M` 최대값 줄 | `/var/tmp/iolog-jacob/lat-YYYY-MM-DD.log` |

- 스크립트 원본은 이 저장소 `iolog/`, `/home3/jacob/iolog/*` 는 심링크(probe.bin 만 실파일).
- 로그는 SSD `/var/tmp/iolog-jacob/`(700), 14일 보관.
- 분석: `python3 /home3/jacob/iolog/ioevents.py <날짜> --from HH:MM --to HH:MM`. 네트워크 충돌 구간·그 사이 끊긴 SSH·삼바·실행 중 job 은 `--net`.
- 폐기: `rec.sh`/`z840c-diag.service`(2026-11-10). unit 과 옛 로그는 `/var/tmp/iolog-jacob/rec-legacy/`.

## 조사 방법 메모

- 지금 누가 쓰나: `iostat -dxy sdd sde 1`, D 상태 `ps -eo stat,user,pid,comm,wchan | awk '$1~/^D/'`,
  `docker stats --no-stream` 의 BlockIO 차이, 최근 시작 프로세스 `ps --sort=start_time`.
- 실제 쓰기는 `kworker`·`jbd2/sdX` 가 하므로 프로세스명으로 바로 안 보인다 — 더티 페이지를 만든 쪽을 시각으로 맞춘다.
- 다른 사용자 `/proc/<pid>/io`·cwd 는 권한이 없다. CPU 상위·명령줄·시각 대조로 추정하고 추정임을 밝힌다.
