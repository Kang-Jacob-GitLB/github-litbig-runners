// 슬롯 하나의 상태 — systemd 유닛·러너 컨테이너·journal 의 마지막 job 줄을 합친 것
export type Slot = {
  n: number
  // systemctl --user is-active 결과(active, activating, failed, inactive …)
  unit: string
  // gh-runner-N 컨테이너가 떠 있는가
  container: boolean
  // 진행 중 job 이름 — 마지막 "Running job" 뒤에 "completed" 가 없을 때만
  job: string | null
  // job 시작 시각(epoch ms)
  since: number | null
  // 마지막으로 끝난 job 과 결과
  lastJob: string | null
  lastResult: string | null
  // 진행 중 job 의 저장소 이름 — jit/N/_work/<저장소>/ 폴더에서(job 시작 직후엔 아직 null 일 수 있다)
  repo: string | null
  // 진행 중 job 의 「워크플로 이름 #실행 번호」 — _diag/Worker_*.log 앞부분에서
  workflow: string | null
  // GitHub 연결 상태 — journal 의 러너 출력으로 판단(online: 대기·실행 중, starting: 교체 중, error, offline: 기록 없음)
  link: 'online' | 'starting' | 'error' | 'offline'
}

export type DiskVal = { util: number; await: number }
export type Share = { ci: number; people: number; system: number; unknown: number }

// iolog/netstate.py 출력 — 붙은 PC, docker 네트워크 대역, docker 경로가 PC 를 덮는 충돌
export type NetClient = { ip: string; users: string[]; proto: string[] }
export type NetNet = { name: string; subnet: string; kind: 'ci' | 'user' | 'system'; label: string; dev: string }
export type NetConflict = { subnet: string; dev: string; name: string; kind: string; label: string; ips: string[]; live: string[] }
export type NetState = { t: number; clients: NetClient[]; nets: NetNet[]; conflicts: NetConflict[] }

export type Snapshot = {
  at: number
  slots: Slot[]
  // 러너 컨테이너가 띄운 job 컨테이너(형제). 오래 남으면 고아다
  jobCtrs: { name: string; status: string }[]
  // lat 로그 마지막 줄 — 몇 초 전 것인지와 디스크별 사용률(%)·평균 응답(ms), /home3 4KB 읽기(ms)
  // lat 로그 마지막 줄 — 몇 초 전 것인지와 디스크별 사용률·평균 응답, /home3 4KB probe(첫 틱 대체값·probe 용)
  disk: { age: number; devs: Record<string, DiskVal>; probe: number | null } | null
  // /proc/diskstats 로 1초 간격 직접 잰 디스크별 값(sda~sdg, 첫 틱엔 null) — 막대·응답은 이것을 우선한다
  live: Record<string, DiskVal> | null
  // 디스크별로 IO 를 누가 냈나(1초 동안의 IO 횟수) — ci·user·system·unknown(커널 writeback). 첫 틱엔 null
  share: Record<string, Share> | null
  // 네트워크(5초마다) — 아직 못 읽었으면 null
  net: NetState | null
  error: string | null
}

declare module 'claude-code' {
  interface PluginState {
    'runner-pane': { snap: Shaped<Snapshot | null> }
  }
}
