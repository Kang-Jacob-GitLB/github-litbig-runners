import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Slot, Snapshot } from '../types'

// Z840C JIT 러너 패널 — user scope 로 설치하되(flightdeck 보다 바깥 훅이 되려고) 이 저장소에서 연 세션에서만 수집·표시한다.
// 자기 pane(탭)을 따로 열지 않고 flightdeck pane 안, 그 카드들 아래에 이어 그린다(같은 카드 디자인·테마 색).
// 1초마다 로컬만 읽는다(systemctl·docker·journalctl·lat 로그·/proc/diskstats, 실행 중 슬롯의 _work·_diag). GitHub API 는 부르지 않는다 —
// 러너가 GitHub 에 붙어 있는지는 journal 의 러너 출력(Listening for Jobs·Running job)으로 판단한다.
// journal 은 처음 한 번만 7일을 읽고(주말 내내 대기한 러너의 Listening 줄까지 잡으려고) 이후엔 커서 뒤 새 줄만 읽는다. 모두 읽기 전용이다.

// 0.1.0 이 따로 열던 pane id — 이제는 열지 않고, 남아 있으면 닫는다
const OLD_PANE = 'runners'
// flightdeck 의 pane id(flightdeck hooks/register.tsx 의 PANE)
const FLIGHTDECK_PANE = 'flightdeck'
// user scope 로 켜되(flightdeck 보다 바깥 훅이 되려면 필요) 이 저장소에서 연 세션에서만 수집·표시한다
const REPO = '/home3/jacob/github-litbig-runners'
let here = false
const SLOTS = [1, 2, 3, 4]
const LAT_DIR = '/var/tmp/iolog-jacob'
const TICK_MS = 1_000
const ORPHAN_MS = 6 * 3600_000 // job 컨테이너가 6시간 넘게 떠 있으면 고아로 본다

// flightdeck 의 theme 팔레트와 같은 테마 키 — 테마(라이트·다크·색약)를 따라간다
const C = {
  main: 'claude',
  agent: 'suggestion',
  ok: 'success',
  amber: 'warning',
  warn: 'error',
  dim: 'inactive',
  faint: 'subtle',
  text: 'text',
} as const

const snap = atom({ plugin: 'runner-pane', key: 'snap' } as const, null, { shape: 'snap-4' })

type JobState = Pick<Slot, 'job' | 'since' | 'lastJob' | 'lastResult' | 'link'>
// journal 을 이어 읽기 위한 상태 — 모듈 변수라 reload 하면 처음(7일)부터 다시 읽는다
let cursor: string | null = null
let jobState = new Map<number, JobState>()
// 슬롯·job 시작 시각 → 저장소 이름(진행 중 job 만, 끝난 job 은 지운다)
const repoOf = new Map<string, string>()
// 슬롯·job 시작 시각 → 「워크플로 이름 #실행 번호」
const wfOf = new Map<string, string>()
// 앞 갱신이 아직 안 끝났으면(부하로 명령이 느릴 때) 이번 틱은 건너뛴다
let inFlight = false
const freshState = () => new Map(SLOTS.map(n => [n, { job: null, since: null, lastJob: null, lastResult: null, link: 'offline' } as JobState]))

// anyExit: is-active 처럼 상태를 종료 코드로도 알리는 명령은 0 이 아니어도 출력을 쓴다
const run = async ($: EngineInterface, argv: string[], timeoutMs = 15_000, anyExit = false) => {
  try {
    const r = await $.process.run(argv, { timeoutMs })
    return r.exitCode === 0 || anyExit ? r.stdout : null
  } catch {
    return null
  }
}

// journal 의 slot.sh 줄로 슬롯 상태를 갱신한다 — job 시작·종료, 그리고 GitHub 연결 상태(link).
//   online      : Listening for Jobs / Running job — 러너가 GitHub 에 붙어 job 을 기다리거나 실행 중
//   starting    : job 끝난 뒤 러너 종료·슬롯 초기화·새 JIT 등록·GitHub 연결 중(교체 9초 안팎)
//   error       : JIT 발급 실패·러너 본체 준비 실패·비정상 조기 종료·docker 대기
// 마지막 커서를 돌려준다(없으면 null).
function applyJournal(text: string, state: Map<number, JobState>) {
  let last: string | null = null
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let rec: { MESSAGE?: unknown; _SYSTEMD_USER_UNIT?: unknown; __REALTIME_TIMESTAMP?: unknown; __CURSOR?: unknown }
    try {
      rec = JSON.parse(line)
    } catch {
      continue
    }
    if (typeof rec.__CURSOR === 'string') last = rec.__CURSOR
    const m = /github-litbig-jit@(\d+)\.service/.exec(String(rec._SYSTEMD_USER_UNIT ?? ''))
    const msg = typeof rec.MESSAGE === 'string' ? rec.MESSAGE : ''
    if (!m || !msg) continue
    const s = state.get(Number(m[1]))
    if (!s) continue
    const ts = Math.floor(Number(rec.__REALTIME_TIMESTAMP) / 1000)
    const started = /Running job: (.*)$/.exec(msg)
    const done = /Job (.*) completed with result: (\w+)/.exec(msg)
    if (started) {
      s.job = started[1] ?? null
      s.since = ts
      s.link = 'online'
    } else if (done) {
      s.job = null
      s.since = null
      s.lastJob = done[1] ?? null
      s.lastResult = done[2] ?? null
      s.link = 'starting'
    } else if (/Listening for Jobs/.test(msg)) {
      s.link = 'online'
    } else if (/JIT 발급 실패|러너 본체 준비 실패|러너 압축 해제 실패|비정상 조기 종료|docker\/이미지 대기/.test(msg)) {
      s.link = 'error'
    } else if (/Exiting runner|종료\(rc=|대기 시작|Connected to GitHub|중지 요청/.test(msg)) {
      // 진행 중 job 이 있는데 러너가 끝났으면(취소·강제 종료) job 도 끝난 것으로 본다
      if (/Exiting runner|종료\(rc=|중지 요청/.test(msg)) {
        s.job = null
        s.since = null
      }
      s.link = 'starting'
    }
  }
  return last
}

// "Up 25 hours" 같은 docker 상태 문자열 → 대략의 ms
function upMs(status: string) {
  const m = /^Up (?:About )?(an?|\d+) (second|minute|hour|day|week|month)/.exec(status)
  if (!m) return 0
  const k = m[1] === 'a' || m[1] === 'an' ? 1 : Number(m[1])
  const unit = { second: 1e3, minute: 6e4, hour: 36e5, day: 864e5, week: 6048e5, month: 2592e6 }[m[2] as 'hour']
  return k * unit
}

// /proc/diskstats 로 sdd·sde 의 지금 사용률·평균 응답을 직접 계산한다(iolat 와 같은 식).
// 커널 메모리 값이라 디스크를 건드리지 않는다. 1초 전 표본과의 차이로 계산하므로 첫 틱엔 값이 없다.
type DiskSample = { at: number; ios: number; ticks: number; busy: number }
let prevDisk = new Map<string, DiskSample>()
function liveDisk(text: string, at: number): Snapshot['live'] {
  const now = new Map<string, DiskSample>()
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/)
    const name = f[2]
    if (name !== 'sdd' && name !== 'sde') continue
    // 3 reads · 6 rticks · 7 writes · 10 wticks · 12 io_ticks(ms) — 0부터 센 열 번호
    const n = (i: number) => Number(f[i] ?? 0)
    now.set(name, { at, ios: n(3) + n(7), ticks: n(6) + n(10), busy: n(12) })
  }
  const one = (dev: string) => {
    const a = prevDisk.get(dev)
    const b = now.get(dev)
    if (!a || !b || b.at <= a.at) return null
    const dt = b.at - a.at
    const dio = b.ios - a.ios
    return {
      util: Math.min(100, Math.round(((b.busy - a.busy) / dt) * 100)),
      await: dio > 0 ? Math.round((b.ticks - a.ticks) / dio) : 0,
    }
  }
  const out = { sdd: one('sdd'), sde: one('sde') }
  if (now.size) prevDisk = now
  return out.sdd || out.sde ? out : null
}

// lat 로그 한 줄 → 디스크 값. E 줄은 그 초, M 줄은 그 분의 최댓값이다.
function parseLat(line: string, at: number): Snapshot['disk'] {
  const t = /^[EM] (\d\d):(\d\d):(\d\d)/.exec(line)
  if (!t) return null
  const d = new Date(at)
  d.setHours(Number(t[1]), Number(t[2]), Number(t[3]), 0)
  const one = (dev: string) => {
    const m = new RegExp(`${dev}=(\\d+)%/(\\d+)ms`).exec(line)
    return m ? { util: Number(m[1]), await: Number(m[2]) } : null
  }
  const p = /probe_sdd=(\d+)ms/.exec(line)
  return {
    age: Math.max(0, Math.round((at - d.getTime()) / 1000)),
    sdd: one('sdd'),
    sde: one('sde'),
    probe: p ? Number(p[1]) : null,
  }
}

async function refresh($: EngineInterface) {
  if (inFlight) return
  inFlight = true
  const at = await $.clock.now()
  try {
    const [units, ps, journal, lat] = await Promise.all([
      run($, ['systemctl', '--user', 'is-active', ...SLOTS.map(n => `github-litbig-jit@${n}`)], 15_000, true),
      run($, ['docker', 'ps', '--format', '{{.Names}}\t{{.Status}}']),
      run($, ['journalctl', '--user', '-u', 'github-litbig-jit@*', '-o', 'json',
        '--output-fields=MESSAGE,_SYSTEMD_USER_UNIT', '--no-pager',
        ...(cursor ? [`--after-cursor=${cursor}`] : ['--since', '-7d'])]),
      run($, ['tail', '-n', '1', `${LAT_DIR}/lat-${new Date(at).toLocaleDateString('sv-SE')}.log`]),
    ])
    // /proc 파일은 크기가 0 으로 보여 fs.read 가 빈 값을 줄 수 있다 — 그러면 cat 으로 읽는다
    const fsText = await $.fs.read('/proc/diskstats').catch(() => '')
    const stats = (typeof fsText === 'string' && fsText) || (await run($, ['cat', '/proc/diskstats'])) || ''
    const unitLines = (units ?? '').trim().split('\n')
    const ctrs = (ps ?? '').trim().split('\n').filter(Boolean).map(l => {
      const [name = '', status = ''] = l.split('\t')
      return { name, status }
    })
    if (journal === null) {
      // 커서가 낡았으면(journal 회전) 다음 틱에 7일부터 다시 읽는다
      cursor = null
    } else {
      if (!cursor) jobState = freshState()
      cursor = applyJournal(journal, jobState) ?? cursor
    }
    const slots: Slot[] = SLOTS.map((n, i) => ({
      n,
      unit: unitLines[i] || 'unknown',
      container: ctrs.some(c => c.name === `gh-runner-${n}`),
      ...(jobState.get(n) ?? { job: null, since: null, lastJob: null, lastResult: null, link: 'offline' as const }),
      repo: null,
      workflow: null,
    }))
    // 진행 중 job 의 저장소 이름 — 러너가 job 을 시작하면 jit/N/_work/<저장소>/ 를 만든다.
    // 슬롯은 job 1건마다 비워지므로 _ 로 시작하지 않는 폴더가 곧 지금 job 의 저장소다.
    // job 시작 직후엔 폴더가 아직 없을 수 있어, 찾을 때까지 매 틱 다시 본다(찾으면 그 job 동안 기억).
    for (const x of slots) {
      if (!x.job || !x.since) continue
      const key = `${x.n}:${x.since}`
      if (!repoOf.has(key)) {
        const ents = await $.fs.list(`${REPO}/jit/${x.n}/_work`).catch(() => [])
        const dir = ents.find(e => e.kind === 'dir' && !e.name.startsWith('_'))
        if (dir) repoOf.set(key, dir.name)
      }
      x.repo = repoOf.get(key) ?? null
      // 워크플로 이름·실행 번호 — job 실행 중 러너가 쓰는 _diag/Worker_*.log 앞부분(약 27KB 안)의
      // job 정보에 `"k": "workflow"` / `"k": "run_number"` 로 들어 있다. 찾으면 그 job 동안 기억한다.
      if (!wfOf.has(key)) {
        const diag = `${REPO}/jit/${x.n}/_diag`
        const logs = (await $.fs.list(diag).catch(() => [])).filter(e => e.kind === 'file' && e.name.startsWith('Worker_'))
        const newest = logs.sort((a, b) => b.mtimeMs - a.mtimeMs)[0]
        if (newest) {
          const head = (await run($, ['head', '-c', '65536', `${diag}/${newest.name}`])) ?? ''
          const wf = /"k": "workflow",\s*"v": "([^"]*)"/.exec(head)?.[1]
          const no = /"k": "run_number",\s*"v": "(\d+)"/.exec(head)?.[1]
          if (wf) wfOf.set(key, no ? `${wf} #${no}` : wf)
        }
      }
      x.workflow = wfOf.get(key) ?? null
    }
    const live = new Set(slots.filter(x => x.job && x.since).map(x => `${x.n}:${x.since}`))
    for (const k of repoOf.keys()) if (!live.has(k)) repoOf.delete(k)
    for (const k of wfOf.keys()) if (!live.has(k)) wfOf.delete(k)
    // job 컨테이너 = Actions 가 만드는 <32hex>_<image>_<6hex> 이름
    const jobCtrs = ctrs.filter(c => /^[0-9a-f]{32}_/.test(c.name))

    await update($, snap, () => ({
      at,
      slots,
      jobCtrs,
      disk: parseLat((lat ?? '').trim(), at),
      live: liveDisk(stats, at),
      error: null,
    }))
  } catch (err) {
    await update($, snap, s => (s ? { ...s, at, error: String(err) } : null))
  } finally {
    inFlight = false
  }
}

// 터미널 칸 수 — 한글·CJK·전각은 2칸
const cellW = (ch: string) => {
  const c = ch.codePointAt(0) ?? 0
  return (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) ||
    (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6)
    ? 2
    : 1
}
const textW = (t: string) => [...t].reduce((n, ch) => n + cellW(ch), 0)
// max 칸을 넘으면 뒤를 잘라 … 을 붙인다
const fit = (t: string, max: number) => {
  if (max <= 0) return ''
  if (textW(t) <= max) return t
  let out = ''
  let n = 0
  for (const ch of t) {
    if (n + cellW(ch) > max - 1) break
    out += ch
    n += cellW(ch)
  }
  return out + '…'
}

const dur = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`
}
// flightdeck 과 같은 ▮▯ 게이지
const gauge = (pct: number, n: number) => {
  const on = Math.max(0, Math.min(n, Math.round((pct / 100) * n)))
  return { on: '▮'.repeat(on), off: '▯'.repeat(n - on) }
}

type RenderEvent = Parameters<EngineInterface['ui']['resolve']>[0]

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const root = await $.session.root().catch(() => '')
    here = root === REPO || root.startsWith(REPO + '/')
    if (!here) return next(e)
    // 탭을 따로 두지 않는다 — 예전 버전이 연 단독 pane(runners)이 남아 있으면 닫는다
    if ((await $.ui.panes()).some(p => p.id === OLD_PANE)) await $.ui.close({ id: OLD_PANE })
    cursor = null
    prevDisk = new Map()
    void refresh($)
    $.clock.every(TICK_MS, () => void refresh($))
    return next(e)
  })

  // flightdeck pane 아래에 이어 그린다. flightdeck 이 그린 것(next)은 그대로 둔다.
  on('ui.render', { component: 'Pane', requestId: FLIGHTDECK_PANE }, async ($, e, next) => {
    const above = await next(e)
    if (!here) return above
    const { Box } = $.ui.resolve(e)
    const w = Math.max(24, e.props.bodyColumns)
    return (
      <Box flexDirection="column" width={w}>
        {above}
        {await cards($, e, w)}
      </Box>
    )
  })
}

async function cards($: EngineInterface, e: RenderEvent, w: number) {
  const { Box, Text } = $.ui.resolve(e)
  const s = await read($, snap)
  if (!s) {
    return (
      <Box borderStyle="round" borderColor={C.faint} paddingX={1} marginTop={1} width={w}>
        <Text color={C.dim}>runners · 수집 중…</Text>
      </Box>
    )
  }
  const now = await $.clock.now()
  const busy = s.slots.filter(x => x.job).length
  const down = s.slots.filter(x => x.unit !== 'active' || !x.container).length
  const orphans = s.jobCtrs.filter(c => upMs(c.status) >= ORPHAN_MS)

  // ---- runners: 슬롯 4개
  const slotRow = (x: Slot) => {
    const ok = x.unit === 'active' && x.container
    const color = !ok ? C.warn : x.job ? C.main : C.ok
    const label = !ok ? `${x.unit}${x.container ? '' : ' · no ctr'}` : (x.job ?? 'idle')
    const failed = !x.job && !!x.lastResult && x.lastResult !== 'Succeeded'
    const right = x.job && x.since ? dur(now - x.since) : !ok ? '' : x.lastResult ? (failed ? '✗' : '✓') : ''
    // 진행 시간이 늘 보이도록 가운데 글자를 칸 수로 직접 자른다
    // 카드 안쪽 폭 = w - 테두리 2 - 좌우 여백 2, 거기서 슬롯 번호 4칸·오른쪽 여백 1칸·진행 시간을 뺀다
    const room = w - 4 - 4 - (right ? textW(right) + 1 : 0)
    // 「저장소 · job 이름 · 워크플로 #번호」 — 이름은 같은 글자색, 구분 점은 흐리게
    const repo = ok && x.job && x.repo ? x.repo : ''
    const repoShown = fit(repo, room)
    const sep1 = repoShown && room - textW(repoShown) > 3 ? ' · ' : ''
    const labelShown = fit(label, room - textW(repoShown) - textW(sep1))
    // 워크플로는 자리가 남을 때만 붙인다(진행 시간·job 이름이 먼저)
    const wfRoom = room - textW(repoShown) - textW(sep1) - textW(labelShown)
    const sep2 = ok && x.job && x.workflow && wfRoom > 4 ? ' · ' : ''
    const wfShown = sep2 ? fit(x.workflow ?? '', wfRoom - 3) : ''
    return (
      <Box>
        <Box width={4} flexShrink={0}>
          <Text color={color} bold>
            {!ok ? '✖' : x.job ? '●' : '○'} {x.n}
          </Text>
        </Box>
        <Box flexGrow={1}>
          <Text wrap="truncate">
            {repoShown && <Text color={C.text}>{repoShown}</Text>}
            {sep1 && <Text color={C.dim}>{sep1}</Text>}
            {labelShown && <Text color={x.job ? C.text : C.dim}>{labelShown}</Text>}
            {sep2 && <Text color={C.dim}>{sep2}</Text>}
            {wfShown && <Text color={C.dim}>{wfShown}</Text>}
          </Text>
        </Box>
        {right && (
          <Box flexShrink={0} marginLeft={1}>
            <Text color={failed ? C.warn : C.dim}>{right}</Text>
          </Box>
        )}
      </Box>
    )
  }
  const slotGauge = gauge((busy / s.slots.length) * 100, s.slots.length)
  const runnersCard = (
    <Box flexDirection="column" borderStyle="round" borderColor={down ? C.warn : C.agent} paddingX={1} marginTop={1} width={w}>
      <Box justifyContent="space-between">
        <Text color={C.agent} bold wrap="truncate">
          runners · Z840C
        </Text>
        <Box flexShrink={0}>
          <Text color={busy ? C.main : C.dim}>{busy ? `● ${busy} busy` : '○ idle'}</Text>
        </Box>
      </Box>
      <Text>
        <Text color={C.dim}>slots </Text>
        <Text color={C.main}>{slotGauge.on}</Text>
        <Text color={C.faint}>{slotGauge.off}</Text>
        <Text bold>
          {' '}
          {busy}/{s.slots.length}
        </Text>
        {down > 0 && <Text color={C.warn}> · {down} down</Text>}
      </Text>
      {s.slots.map(slotRow)}
    </Box>
  )

  // ---- host: 디스크 · GitHub 등록 · job 컨테이너
  // 사용률은 /proc/diskstats 로 직접 잰 값(live)을 쓰고, 아직 없을 때(첫 틱)만 lat 로그 값을 쓴다.
  // lat 로그는 조용하면 1분에 한 줄(M)만 쓴다 — 70초 넘게 새 줄이 없으면 조용한 것(probe 표시에만 쓴다)
  const quiet = !s.disk || s.disk.age > 70
  const live = s.live !== null
  const diskRow = (name: string, mount: string, v: { util: number; await: number } | null) => {
    const off = !live && quiet
    const pct = off || !v ? 0 : v.util
    const g = gauge(pct, 10)
    const hot = pct >= 90
    return (
      <Box>
        <Box width={4} flexShrink={0}>
          <Text color={C.dim}>{name}</Text>
        </Box>
        <Text color={hot ? C.warn : pct >= 50 ? C.amber : C.ok}>{g.on}</Text>
        <Text color={C.faint}>{g.off}</Text>
        <Box width={5} flexShrink={0} justifyContent="flex-end">
          <Text bold={hot}>{off ? '—' : `${pct}%`}</Text>
        </Box>
        <Box flexGrow={1} marginLeft={1}>
          <Text color={C.dim} wrap="truncate">
            {mount}
            {!off && v && v.await > 0 ? ` · ${v.await}ms` : ''}
          </Text>
        </Box>
      </Box>
    )
  }
  // 러너 프로세스가 GitHub 에 붙어 있는 슬롯 — 유닛·컨테이너가 살아 있고 journal 상 online
  const isOnline = (x: Slot) => x.unit === 'active' && x.container && x.link === 'online'
  const online = s.slots.filter(isOnline).length
  const starting = s.slots.filter(x => x.unit === 'active' && x.link === 'starting').length
  const errored = s.slots.filter(x => x.link === 'error').length
  const probe = !quiet && s.disk ? s.disk.probe : null
  const hostCard = (
    <Box flexDirection="column" borderStyle="round" borderColor={orphans.length ? C.amber : C.faint} paddingX={1} marginTop={1} width={w}>
      <Box justifyContent="space-between">
        <Text color={C.dim} wrap="truncate">
          host · disk · github
        </Text>
        {/* 1초마다 갱신하므로 평소엔 감춘다 — 수집이 3초 넘게 밀릴 때만 얼마나 낡았는지 보인다 */}
        {now - s.at >= 3_000 && (
          <Box flexShrink={0}>
            <Text color={C.amber}>{dur(now - s.at)} ago</Text>
          </Box>
        )}
      </Box>
      {diskRow('sdd', '/home3 runner', live ? s.live?.sdd ?? null : s.disk?.sdd ?? null)}
      {diskRow('sde', '/home4 docker', live ? s.live?.sde ?? null : s.disk?.sde ?? null)}
      {probe !== null && (
        <Text>
          <Text color={C.dim}>probe </Text>
          <Text color={probe >= 500 ? C.warn : probe >= 100 ? C.amber : C.ok}>/home3 4KB read {probe}ms</Text>
        </Text>
      )}
      <Text wrap="truncate">
        <Text color={C.dim}>github </Text>
        <Text color={online === s.slots.length ? C.ok : C.warn}>
          {online}/{s.slots.length} online
        </Text>
        {starting > 0 && <Text color={C.dim}> · {starting} 교체 중</Text>}
        {errored > 0 && <Text color={C.warn}> · {errored} 오류</Text>}
      </Text>
      <Text wrap="truncate">
        <Text color={C.dim}>jobs </Text>
        <Text>{s.jobCtrs.length} ctr</Text>
        {orphans.length > 0 && <Text color={C.amber}> · {orphans.length} stale &gt;6h</Text>}
      </Text>
      {orphans.map(c => (
        <Box>
          <Box flexGrow={1}>
            <Text color={C.amber} wrap="truncate">
              {'  '}
              {c.name.replace(/^[0-9a-f]{32}_/, '').replace(/^ghcriolitbiggit/, '')}
            </Text>
          </Box>
          <Box flexShrink={0} marginLeft={1}>
            <Text color={C.dim}>{c.status.replace(/^Up /, '')}</Text>
          </Box>
        </Box>
      ))}
      {s.error && (
        <Text color={C.warn} wrap="truncate">
          {s.error}
        </Text>
      )}
    </Box>
  )

  return (
    <Box flexDirection="column" width={w}>
      {runnersCard}
      {hostCard}
    </Box>
  )
}
