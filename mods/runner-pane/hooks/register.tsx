import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Remote, Slot, Snapshot } from '../types'

// Z840C JIT 러너 패널 — 이 저장소(github-litbig-runners)에서만 project scope 로 켠다.
// 자기 pane(탭)을 따로 열지 않고 flightdeck pane 안, 그 카드들 아래에 이어 그린다(같은 카드 디자인·테마 색).
// 10초마다 로컬 명령(systemctl·docker·journalctl·lat 로그)만 읽고, GitHub API 는 60초마다 한 번.
// 모두 읽기 전용이다 — 러너·컨테이너를 건드리는 명령은 없다.

// 0.1.0 이 따로 열던 pane id — 이제는 열지 않고, 남아 있으면 닫는다
const OLD_PANE = 'runners'
// flightdeck 의 pane id(flightdeck hooks/register.tsx 의 PANE)
const FLIGHTDECK_PANE = 'flightdeck'
// user scope 로 켜되(flightdeck 보다 바깥 훅이 되려면 필요) 이 저장소에서 연 세션에서만 수집·표시한다
const REPO = '/home3/jacob/github-litbig-runners'
let here = false
const SLOTS = [1, 2, 3, 4]
const ORG = 'litbig-git'
const PREFIX = 'ubuntu-z840c-litbig-'
const LAT_DIR = '/var/tmp/iolog-jacob'
const TICK_MS = 10_000
const REMOTE_EVERY = 6 // TICK 6번 = 60초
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

const snap = atom({ plugin: 'runner-pane', key: 'snap' } as const, null, { shape: 'snap-2' })

let ticks = 0
let lastRemote: { list: Remote[] | null; at: number | null } = { list: null, at: null }

// anyExit: is-active 처럼 상태를 종료 코드로도 알리는 명령은 0 이 아니어도 출력을 쓴다
const run = async ($: EngineInterface, argv: string[], timeoutMs = 15_000, anyExit = false) => {
  try {
    const r = await $.process.run(argv, { timeoutMs })
    return r.exitCode === 0 || anyExit ? r.stdout : null
  } catch {
    return null
  }
}

// journal 의 slot.sh 줄에서 슬롯마다 마지막 Running job / completed 를 찾는다.
function parseJournal(text: string) {
  const out = new Map<number, Pick<Slot, 'job' | 'since' | 'lastJob' | 'lastResult'>>()
  for (const n of SLOTS) out.set(n, { job: null, since: null, lastJob: null, lastResult: null })
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let rec: { MESSAGE?: unknown; _SYSTEMD_USER_UNIT?: unknown; __REALTIME_TIMESTAMP?: unknown }
    try {
      rec = JSON.parse(line)
    } catch {
      continue
    }
    const m = /github-litbig-jit@(\d+)\.service/.exec(String(rec._SYSTEMD_USER_UNIT ?? ''))
    const msg = typeof rec.MESSAGE === 'string' ? rec.MESSAGE : ''
    if (!m || !msg) continue
    const s = out.get(Number(m[1]))
    if (!s) continue
    const ts = Math.floor(Number(rec.__REALTIME_TIMESTAMP) / 1000)
    const started = /Running job: (.*)$/.exec(msg)
    const done = /Job (.*) completed with result: (\w+)/.exec(msg)
    if (started) {
      s.job = started[1] ?? null
      s.since = ts
    } else if (done) {
      s.job = null
      s.since = null
      s.lastJob = done[1] ?? null
      s.lastResult = done[2] ?? null
    }
  }
  return out
}

// "Up 25 hours" 같은 docker 상태 문자열 → 대략의 ms
function upMs(status: string) {
  const m = /^Up (?:About )?(an?|\d+) (second|minute|hour|day|week|month)/.exec(status)
  if (!m) return 0
  const k = m[1] === 'a' || m[1] === 'an' ? 1 : Number(m[1])
  const unit = { second: 1e3, minute: 6e4, hour: 36e5, day: 864e5, week: 6048e5, month: 2592e6 }[m[2] as 'hour']
  return k * unit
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
  const at = await $.clock.now()
  try {
    const [units, ps, journal, lat] = await Promise.all([
      run($, ['systemctl', '--user', 'is-active', ...SLOTS.map(n => `github-litbig-jit@${n}`)], 15_000, true),
      run($, ['docker', 'ps', '--format', '{{.Names}}\t{{.Status}}']),
      run($, ['journalctl', '--user', '-u', 'github-litbig-jit@*', '--since', '-24h', '-o', 'json',
        '--output-fields=MESSAGE,_SYSTEMD_USER_UNIT', '--no-pager']),
      run($, ['tail', '-n', '1', `${LAT_DIR}/lat-${new Date(at).toLocaleDateString('sv-SE')}.log`]),
    ])
    const unitLines = (units ?? '').trim().split('\n')
    const ctrs = (ps ?? '').trim().split('\n').filter(Boolean).map(l => {
      const [name = '', status = ''] = l.split('\t')
      return { name, status }
    })
    const jobs = parseJournal(journal ?? '')
    const slots: Slot[] = SLOTS.map((n, i) => ({
      n,
      unit: unitLines[i] || 'unknown',
      container: ctrs.some(c => c.name === `gh-runner-${n}`),
      ...(jobs.get(n) ?? { job: null, since: null, lastJob: null, lastResult: null }),
    }))
    // job 컨테이너 = Actions 가 만드는 <32hex>_<image>_<6hex> 이름
    const jobCtrs = ctrs.filter(c => /^[0-9a-f]{32}_/.test(c.name))

    if (ticks % REMOTE_EVERY === 0) {
      const out = await run($, ['gh', 'api', `orgs/${ORG}/actions/runners`, '-q',
        `.runners[]|select(.name|startswith("${PREFIX}"))|"\\(.name) \\(.status) \\(.busy)"`], 20_000)
      if (out !== null) {
        lastRemote = {
          at,
          list: out.trim().split('\n').filter(Boolean).map(l => {
            const [name = '', status = '', busy = ''] = l.split(' ')
            return { name, status, busy: busy === 'true' }
          }),
        }
      }
    }
    ticks++

    await update($, snap, () => ({
      at,
      slots,
      jobCtrs,
      remote: lastRemote.list,
      remoteAt: lastRemote.at,
      disk: parseLat((lat ?? '').trim(), at),
      error: null,
    }))
  } catch (err) {
    await update($, snap, s => (s ? { ...s, at, error: String(err) } : null))
  }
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
    ticks = 0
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
    return (
      <Box>
        <Box width={4} flexShrink={0}>
          <Text color={color} bold>
            {!ok ? '✖' : x.job ? '●' : '○'} {x.n}
          </Text>
        </Box>
        <Box flexGrow={1}>
          <Text color={x.job ? C.text : C.dim} wrap="truncate">
            {label}
          </Text>
        </Box>
        <Box flexShrink={0} marginLeft={1}>
          <Text color={failed ? C.warn : C.dim}>{right}</Text>
        </Box>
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
  // lat 로그는 조용하면 1분에 한 줄(M)만 쓴다 — 70초 넘게 새 줄이 없으면 조용한 것
  const quiet = !s.disk || s.disk.age > 70
  const diskRow = (name: string, mount: string, v: { util: number; await: number } | null) => {
    const pct = quiet || !v ? 0 : v.util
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
          <Text bold={hot}>{quiet ? '—' : `${pct}%`}</Text>
        </Box>
        <Box flexGrow={1} marginLeft={1}>
          <Text color={C.dim} wrap="truncate">
            {mount}
            {!quiet && v && v.await > 0 ? ` · ${v.await}ms` : ''}
          </Text>
        </Box>
      </Box>
    )
  }
  const online = s.remote?.filter(r => r.status === 'online').length ?? 0
  const probe = !quiet && s.disk ? s.disk.probe : null
  const hostCard = (
    <Box flexDirection="column" borderStyle="round" borderColor={orphans.length ? C.amber : C.faint} paddingX={1} marginTop={1} width={w}>
      <Box justifyContent="space-between">
        <Text color={C.dim} wrap="truncate">
          host · disk · github
        </Text>
        <Box flexShrink={0}>
          <Text color={C.faint}>{dur(now - s.at)} ago</Text>
        </Box>
      </Box>
      {diskRow('sdd', '/home3 runner', s.disk?.sdd ?? null)}
      {diskRow('sde', '/home4 docker', s.disk?.sde ?? null)}
      {probe !== null && (
        <Text>
          <Text color={C.dim}>probe </Text>
          <Text color={probe >= 500 ? C.warn : probe >= 100 ? C.amber : C.ok}>/home3 4KB read {probe}ms</Text>
        </Text>
      )}
      <Text wrap="truncate">
        <Text color={C.dim}>github </Text>
        {s.remote === null ? (
          <Text color={C.faint}>—</Text>
        ) : (
          <Text>
            <Text color={online === s.remote.length ? C.ok : C.warn}>
              {online}/{s.remote.length} online
            </Text>
            <Text color={C.dim}> · {s.remote.filter(r => r.busy).length} busy</Text>
            <Text color={C.faint}> · {s.remoteAt ? dur(now - s.remoteAt) : '-'} ago</Text>
          </Text>
        )}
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
