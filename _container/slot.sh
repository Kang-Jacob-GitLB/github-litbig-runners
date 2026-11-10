#!/bin/bash
# Z840C 1회용(JIT) 러너 슬롯 — 사용: slot.sh <번호>
# 반복: 오프라인 잔여 등록 정리 → 슬롯 초기화(공용 러너 본체 하드링크) → JIT 등록 → 컨테이너에서 job 1건 → 폐기
set -uo pipefail
N=${1:?슬롯 번호}
BASE=/home3/jacob/github-litbig-runners
ORG=litbig-git
LABEL=ubuntu-z840c-litbig
IMAGE=litbig/gh-runner:latest
SLOT=$BASE/jit/$N
PREFIX=ubuntu-z840c-litbig-$N-
CTR=gh-runner-$N
PKG=$BASE/_pkg/runner.tar.gz
CC=$BASE/_ccache
WRAP=$BASE/_container/wrap
SDK=$BASE/_sdk   # 공용 SDK 저장소 → 컨테이너 /opt/sdk (쓰기 가능, 처음 쓰는 job 이 채운다). 프로젝트 sdk_dir 로 /opt/sdk 자체는 쓰지 않는다
MPC=$BASE/_mesoncache   # meson wrap 다운로드 캐시(MESON_PACKAGE_CACHE_DIR) — 외부 WrapDB 장애·재다운로드 회피
TOOLS=$BASE/_toolcache   # setup-* 도구 캐시(RUNNER_TOOL_CACHE) — 같은 경로로 붙여 container: job 에도 그대로 매핑된다
DOCKER_GID=$(getent group docker | cut -d: -f3)

log() { echo "[slot $N] $*"; }

# 이 슬롯 이름으로 남은 offline 등록(비정상 종료 잔여물)만 지운다. online·busy 는 건드리지 않는다.
cleanup_offline() {
  gh api --paginate "orgs/$ORG/actions/runners" \
    -q ".runners[] | select(.name|startswith(\"$PREFIX\")) | select(.status==\"offline\") | .id" 2>/dev/null |
  while read -r id; do
    gh api -X DELETE "orgs/$ORG/actions/runners/$id" >/dev/null 2>&1 && log "offline 등록 삭제: $id"
  done
}

# 고아 job 컨테이너 정리 — job 이 취소되면 러너가 job 컨테이너(이름 <32자리hex>_<이미지>_<6자리>)와
# github_network_* 를 못 지우고 끝날 때가 있다. 러너는 1회용이라 그 뒤로 챙길 주인이 없다.
# GitHub job 최대 시간이 6시간이므로 그보다 오래된 것만 지운다(지금 도는 다른 슬롯의 job 은 안 건드린다).
# 사람이 이름 붙인 컨테이너(…_qgimg 등)는 이름 형식이 달라 대상이 아니다. 네트워크는 비어 있을 때만 지워진다.
ORPHAN_SEC=$((6*3600))
cleanup_orphans() {
  local now id name created net
  now=$(date +%s)
  docker ps -a --format '{{.ID}} {{.Names}}' | grep -E ' [0-9a-f]{32}_' |
  while read -r id name; do
    created=$(date -d "$(docker inspect -f '{{.Created}}' "$id" 2>/dev/null)" +%s 2>/dev/null) || continue
    (( now - created > ORPHAN_SEC )) && docker rm -f "$id" >/dev/null 2>&1 && log "고아 job 컨테이너 삭제: $name"
  done
  docker network ls --filter name=github_network_ --format '{{.Name}}' |
  while read -r net; do
    created=$(docker network inspect -f "{{.Created.Unix}}" "$net" 2>/dev/null) || continue
    (( now - created > ORPHAN_SEC )) && docker network rm "$net" >/dev/null 2>&1 && log "고아 job 네트워크 삭제: $net"
  done
  return 0
}

# 러너 패키지를 최신 릴리스로 유지한다(1시간에 한 번 확인, 슬롯 간 flock).
update_pkg() {
  local stamp=$BASE/_pkg/.checked latest cur
  [ -n "$(find "$stamp" -mmin -60 2>/dev/null)" ] && return 0
  exec 9>"$BASE/_pkg/.lock"; flock 9
  if [ -z "$(find "$stamp" -mmin -60 2>/dev/null)" ]; then
    touch "$stamp"
    latest=$(gh api repos/actions/runner/releases/latest -q .tag_name 2>/dev/null) && latest=${latest#v}
    cur=$(cat "$BASE/_pkg/VERSION" 2>/dev/null)
    if [ -n "${latest:-}" ] && [ "$latest" != "$cur" ]; then
      log "러너 패키지 갱신 $cur → $latest"
      curl -fsSL -o "$PKG.tmp" "https://github.com/actions/runner/releases/download/v$latest/actions-runner-linux-x64-$latest.tar.gz" \
        && mv "$PKG.tmp" "$PKG" && echo "$latest" > "$BASE/_pkg/VERSION"
    fi
  fi
  exec 9>&-
}

# 러너 본체 공유 — 패키지를 버전마다 한 번만 풀어 두고(_pkg/tree-<버전>) 슬롯에는 하드링크로 깐다.
# 예전엔 교체마다 218MB 압축을 풀어 683MB(9천여 파일)를 sdd 에 새로 썼다(하루 70회면 ~48GB).
# 하드링크는 같은 파일시스템(/home3)이라 데이터 쓰기 없이 디렉터리 항목만 만든다.
# 공용 파일은 쓰기 금지(a-w)로 둔다 — run.sh 의 `cp -f` 처럼 덮어쓰려 들면 제자리 수정 대신
# 링크를 끊고 새 파일을 만들어서, 한 슬롯의 변경이 다른 슬롯·공용본으로 번지지 않는다.
link_tree() {
  local ver tree t
  ver=$(cat "$BASE/_pkg/VERSION" 2>/dev/null) || return 1
  tree=$BASE/_pkg/tree-$ver
  if [ ! -e "$tree/.ok" ]; then
    exec 8>"$BASE/_pkg/.tree.lock"; flock 8
    if [ ! -e "$tree/.ok" ]; then
      rm -rf "$tree.tmp" && mkdir -p "$tree.tmp" && tar -xzf "$PKG" -C "$tree.tmp" || { exec 8>&-; return 1; }
      find "$tree.tmp" -type f -exec chmod a-w {} +
      touch "$tree.tmp/.ok" && rm -rf "$tree" && mv "$tree.tmp" "$tree"
      log "러너 본체 공용본 준비: tree-$ver"
      # 지난 버전 공용본은 지운다. 아직 쓰는 슬롯이 있어도 하드링크라 그 슬롯 파일은 남는다.
      for t in "$BASE"/_pkg/tree-*; do
        [ "$t" = "$tree" ] || [ "$t" = "$tree.tmp" ] || { chmod -R u+w "$t" 2>/dev/null; rm -rf "$t"; }
      done
    fi
    exec 8>&-
  fi
  cp -al "$tree/." "$SLOT/" && rm -f "$SLOT/.ok"
}

stop() { log "중지 요청 — 진행 중 job 정리 대기"; docker stop -t 300 "$CTR" >/dev/null 2>&1; exit 0; }
trap stop TERM INT

docker rm -f "$CTR" >/dev/null 2>&1
while true; do
  # 부팅 직후 dockerd 가 아직이면 기다린다(안 그러면 등록만 하고 즉시 실패를 반복한다).
  until docker info >/dev/null 2>&1 && docker image inspect "$IMAGE" >/dev/null 2>&1; do
    log "docker/이미지 대기"; sleep 10
  done
  cleanup_offline
  cleanup_orphans
  update_pkg
  # 슬롯 초기화 — job 컨테이너가 root 로 남긴 파일까지 지우려고 root 컨테이너로 삭제한다.
  docker run --rm -u 0 -v "$BASE/jit:/jit" --entrypoint rm "$IMAGE" -rf "/jit/$N"
  mkdir -p "$SLOT" && link_tree || { log "러너 본체 준비 실패"; sleep 30; continue; }

  # 이름 = 접두사 + 슬롯 번호 + 등록 시각(epoch 초, 36진수 6자리). 한 슬롯은 순차로 돌아 같은 초에 두 번
  # 등록할 수 없고, 슬롯끼리는 번호로 갈리므로 겹치지 않는다. 시각 복원: python3 -c "print(int('<6자리>',36))"
  name=$PREFIX$(python3 -c 'import time,string;d=string.digits+string.ascii_lowercase;n=int(time.time());s="";
while n: n,r=divmod(n,36); s=d[r]+s
print(s)')
  ACTIONS_RUNNER_INPUT_JITCONFIG=$(gh api -X POST "orgs/$ORG/actions/runners/generate-jitconfig" \
      -f name="$name" -F runner_group_id=1 -f "labels[]=self-hosted" -f "labels[]=Linux" -f "labels[]=X64" -f "labels[]=$LABEL" \
      -f work_folder=_work \
      -q .encoded_jit_config) || { log "JIT 발급 실패"; sleep 30; continue; }
  export ACTIONS_RUNNER_INPUT_JITCONFIG
  log "$name 대기 시작"
  started=$SECONDS

  # JIT 설정은 인자 대신 환경변수로 넘겨 ps 에 노출되지 않게 한다.
  # --cgroup-parent: 러너는 /proc/1/cgroup 에 ":/docker/" 가 있으면 컨테이너 안이라 보고 container: job 을 거부한다.
  #   여기서는 슬롯·ccache·wrap 을 호스트와 같은 절대경로로 마운트해 그 우려(경로 불일치)가 없으므로 경로만 바꾼다.
  # CCACHE_HOST_DIR: 워크플로가 job 컨테이너에 붙일 ccache 호스트 경로(같은 경로로 마운트돼 있음).
  docker run --rm --name "$CTR" --stop-signal SIGINT --stop-timeout 300 --cgroup-parent=/gh-runners \
    --cpus=16 --cpu-shares=256 --memory=24g \
    --group-add "$DOCKER_GID" \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v "$SLOT:$SLOT" -v "$WRAP:$WRAP:ro" -v "$CC:$CC" -v "$SDK:/opt/sdk" -v "$TOOLS:$TOOLS" -v "$MPC:$MPC" \
    -w "$SLOT" \
    -e ACTIONS_RUNNER_INPUT_JITCONFIG \
    -e PATH="$WRAP:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    -e OMP_NUM_THREADS=16 -e NPROCS=16 -e CCACHE_DIR="$CC" -e CCACHE_UMASK=000 -e CCACHE_HOST_DIR="$CC" -e RUNNER_TOOL_CACHE="$TOOLS" -e MESON_PACKAGE_CACHE_DIR="$MPC" \
    -e ACTIONS_RUNNER_PRINT_LOG_TO_STDOUT= \
    --entrypoint "$SLOT/run.sh" "$IMAGE" &
  wait $!
  rc=$?
  log "$name 종료(rc=$rc)"
  unset ACTIONS_RUNNER_INPUT_JITCONFIG
  # 컨테이너가 20초도 못 버텼으면 비정상 — 등록 폭주를 막으려고 쉰다.
  (( SECONDS - started < 20 )) && { log "비정상 조기 종료 — 30초 대기"; sleep 30; }
done
