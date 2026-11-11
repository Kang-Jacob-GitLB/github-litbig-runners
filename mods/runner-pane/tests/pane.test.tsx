import { expect, mock, test } from 'claude-code/testing'

// 실제 명령 출력과 같은 모양의 가짜 출력 — 엔진 대신 process.run 에 답한다.
const NOW = Date.parse('2026-11-10T11:40:00+09:00')
const jl = (unit: number, ms: number, msg: string) =>
  JSON.stringify({ __REALTIME_TIMESTAMP: String(ms * 1000), _SYSTEMD_USER_UNIT: `github-litbig-jit@${unit}.service`, MESSAGE: msg })
const OUT: Record<string, string> = {
  systemctl: 'active\nactive\nactive\nfailed\n',
  docker: [
    'gh-runner-1\tUp 3 minutes',
    'gh-runner-2\tUp 5 minutes',
    'gh-runner-3\tUp 1 minute',
    'abd71eb8794a4450b9ff44e51c45a238_ghcriolitbiggiteyelb4000amrqgdeps94d840045922img7450fe4a_dec34c\tUp 2 minutes',
    'c44118d5d319445080f7630c095362cb_ghcriolitbiggits3000abrqgtools80708e0_056ef7\tUp 25 hours',
  ].join('\n'),
  journalctl: [
    jl(1, NOW - 300_000, '2026-11-10 02:35:00Z: Running job: build / build'),
    jl(2, NOW - 600_000, '2026-11-10 02:30:00Z: Running job: 정적 분석'),
    jl(2, NOW - 400_000, '2026-11-10 02:33:20Z: Job 정적 분석 completed with result: Succeeded'),
    jl(3, NOW - 500_000, '2026-11-10 02:31:40Z: Running job: 동적 분석'),
    jl(3, NOW - 450_000, '2026-11-10 02:32:30Z: Job 동적 분석 completed with result: Failed'),
    // job 이 끝난 뒤 새 러너가 다시 GitHub 에 붙었다 → online
    jl(2, NOW - 380_000, '2026-11-10 02:33:40Z: Listening for Jobs'),
    jl(3, NOW - 430_000, '2026-11-10 02:32:50Z: Listening for Jobs'),
  ].join('\n'),
  // netstate.py — job 네트워크가 사무실 PC 대역(192.168.0.0/20)을 받아 oliver PC 를 덮은 상황
  python3: JSON.stringify({
    t: 0,
    clients: [
      { ip: '192.168.10.62', users: ['oliver'], proto: ['smb', 'ssh'] },
      { ip: '192.168.11.24', users: [], proto: ['smb'] },
    ],
    nets: [
      { name: 'github_network_9f', subnet: '192.168.0.0/20', kind: 'ci', label: 'slot 3 · qgimg', dev: 'br-aaaa' },
      { name: 'ota_default', subnet: '192.168.208.0/20', kind: 'user', label: 'ota-postgres', dev: 'br-bbbb' },
      { name: 'bridge', subnet: '172.17.0.0/16', kind: 'system', label: 'gh-runner-1, gh-runner-2 외 2', dev: 'docker0' },
    ],
    conflicts: [{ subnet: '192.168.0.0/20', dev: 'br-aaaa', name: 'github_network_9f', kind: 'ci', label: 'slot 3 · qgimg', ips: ['192.168.10.62', '192.168.11.24'], live: ['192.168.10.62', '192.168.11.24'] }],
  }),
  tail: 'E 11:39:57 sdd=100%/19ms/q5.6/f10 sde=34%/8ms/q0.4/f0 probe_sdd=522ms\n',
}

const FD = {
  plugin: 'runner-pane',
  component: 'Pane',
  requestId: 'flightdeck',
  surface: 'terminal',
  props: {
    title: 'Flightdeck',
    isFocused: false,
    bodyColumns: 48,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

async function start($: Parameters<Parameters<typeof test>[1]>[0], on: Parameters<Parameters<typeof test>[1]>[1]) {
  on('ui.panes', () => ({ value: [] }))
  on('session.root', () => ({ value: '/home3/jacob/github-litbig-runners' }))
  // 슬롯 1 은 s3000abr job 을 실행 중 — 작업 폴더에 저장소 폴더가 생겨 있다
  on('fs.list', (_, e) => ({
    value: e.path.endsWith('/jit/1/_work')
      ? [{ name: '_temp', kind: 'dir', size: 0, mtimeMs: 0, isLink: false }, { name: 's3000abr', kind: 'dir', size: 0, mtimeMs: 0, isLink: false }]
      : e.path.endsWith('/jit/1/_diag')
        ? [{ name: 'Runner_1.log', kind: 'file', size: 1, mtimeMs: 2, isLink: false }, { name: 'Worker_1.log', kind: 'file', size: 1, mtimeMs: 1, isLink: false }]
        : [],
  }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('clock.now', () => ({ value: NOW }))
  on('clock.every', () => ({ value: undefined }))
  // Worker 로그 앞부분 — 러너가 실제로 쓰는 들여쓰기·줄바꿈 그대로
  const worker = '        {\n          "k": "run_number",\n          "v": "1080"\n        },\n        {\n          "k": "workflow",\n          "v": "Build"\n        },\n'
  on('process.run', (_, e) => ({
    value: { exitCode: 0, stdout: e.argv[0] === 'head' && String(e.argv[3]).endsWith('/jit/1/_diag/Worker_1.log') ? worker : OUT[e.argv[0] ?? ''] ?? '', stderr: '' },
  }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  // flightdeck 자리 — 그 pane 의 원래 그림을 대신한다
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>FLIGHTDECK-ORIGINAL</Text>
  })
  await $.session.start({ cwd: '/home3/jacob/github-litbig-runners', surface: 'terminal', isInteractive: true })
}

test('flightdeck pane 아래에 runner 카드가 붙고, flightdeck 원본은 그대로 남는다', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount(FD)
  expect((await ui.find({ type: 'Text', text: 'FLIGHTDECK-ORIGINAL' }))?.text).toBe('FLIGHTDECK-ORIGINAL')
  expect((await ui.find({ type: 'Text', text: /runners · Z840C/ }))?.text).toContain('runners · Z840C')
  // 슬롯: 1 진행 중(5m), 2 성공 후 대기, 3 실패 후 대기, 4 failed(컨테이너 없음)
  expect((await ui.find({ type: 'Text', text: /^build \/ build$/ }))?.text).toBe('build / build')
  // 진행 중 job 앞에 저장소 이름
  expect((await ui.find({ type: 'Text', text: /^s3000abr$/ }))?.props.color).toBe('text')
  // 그 뒤에 워크플로 이름 #실행 번호(48칸 패널이라 끝이 … 으로 잘린다)
  expect((await ui.find({ type: 'Text', text: /^Build/ }))?.props.color).toBe('inactive')
  // 저장소·job·워크플로 사이 2개 + slots 줄 online 앞 1개
  expect((await ui.findAll({ type: 'Text', text: /^ · $/ })).length).toBe(3)
  expect((await ui.find({ type: 'Text', text: /^5m00s$/ }))?.text).toBe('5m00s')
  expect((await ui.find({ type: 'Text', text: /failed · no ctr/ }))?.text).toBe('failed · no ctr')
  expect((await ui.find({ type: 'Text', text: /^✗$/ }))?.props.color).toBe('error')
  // 디스크·GitHub·고아 컨테이너
  expect((await ui.find({ type: 'Text', text: /^100%$/ }))?.text).toBe('100%')
  expect((await ui.find({ type: 'Text', text: /^\/home3 4KB read 522ms$/ }))?.props.color).toBe('error')
  // online 은 GitHub API 없이 journal 로 판단 — 1(실행 중)·2·3(Listening), 4 는 유닛 failed
  expect((await ui.find({ type: 'Text', text: /^3\/4 online$/ }))?.props.color).toBe('error')
  expect((await ui.find({ type: 'Text', text: /1 stale/ }))?.text).toContain('1 stale')
  expect((await ui.find({ type: 'Text', text: /s3000abrqgtools/ }))?.text).toContain('s3000abrqgtools80708e0_056ef7')
  await ui.unmount()
})

test('자기 pane 은 그리지 않는다 — flightdeck 이 아닌 pane 은 엔진(다른 플러그인)에 맡긴다', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount({ ...FD, requestId: 'runners', props: { ...FD.props, title: 'Z840C runners' } })
  expect(await ui.find({ type: 'Text', text: /runners · Z840C/ })).toBeUndefined()
  await ui.unmount()
})

test('job 이 끝나고 새 러너가 아직 GitHub 에 안 붙었으면 교체 중으로 센다 — GitHub API 는 부르지 않는다', async ($, on) => {
  const argv0: string[] = []
  on('ui.panes', () => ({ value: [] }))
  on('session.root', () => ({ value: '/home3/jacob/github-litbig-runners' }))
  on('clock.now', () => ({ value: NOW }))
  on('clock.every', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    argv0.push(e.argv[0] ?? '')
    const out: Record<string, string> = {
      ...OUT,
      systemctl: 'active\nactive\nactive\nactive\n',
      docker: 'gh-runner-1\tUp 3 minutes\ngh-runner-2\tUp 1 minute\ngh-runner-3\tUp 1 minute\ngh-runner-4\tUp 1 minute',
      journalctl: [
        jl(1, NOW - 300_000, 'Listening for Jobs'),
        jl(2, NOW - 200_000, 'Running job: build'),
        jl(2, NOW - 20_000, 'Job build completed with result: Succeeded'),
        jl(2, NOW - 15_000, '[slot 2] ubuntu-z840c-litbig-2-x 대기 시작'),
        jl(3, NOW - 100_000, 'Listening for Jobs'),
        jl(4, NOW - 100_000, '[slot 4] JIT 발급 실패'),
      ].join('\n'),
    }
    return { value: { exitCode: 0, stdout: out[e.argv[0] ?? ''] ?? '', stderr: '' } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>FLIGHTDECK-ORIGINAL</Text>
  })
  await $.session.start({ cwd: '/home3/jacob/github-litbig-runners', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(FD)
  expect((await ui.find({ type: 'Text', text: /^2\/4 online$/ }))?.text).toBe('2/4 online')
  expect((await ui.find({ type: 'Text', text: /1 교체 중/ }))?.text).toContain('1 교체 중')
  expect((await ui.find({ type: 'Text', text: /^ · 1 오류$/ }))?.props.color).toBe('error')
  expect(argv0.includes('gh')).toBe(false)
  await ui.unmount()
})

test('디스크 막대는 /proc/diskstats 를 1초 간격으로 직접 재서 그린다', async ($, on) => {
  // 1초 동안 sdd io_ticks 600ms(60%) 증가·IO 10건에 응답 합 120ms(평균 12ms), sde 는 변화 없음(0%)
  const ds = (busy: number, ios: number, ticks: number) =>
    `   8      48 sdd ${ios} 0 0 ${ticks} 0 0 0 0 0 ${busy} 0\n   8      64 sde 5 0 0 10 0 0 0 0 0 1000 0\n`
  const samples = [ds(10_000, 100, 1_000), ds(10_600, 110, 1_120)]
  const clock = mock.clock(on, { now: NOW })
  on('ui.panes', () => ({ value: [] }))
  on('session.root', () => ({ value: '/home3/jacob/github-litbig-runners' }))
  on('fs.read', () => ({ value: samples.shift() ?? '' }))
  on('process.run', (_, e) => ({ value: { exitCode: 0, stdout: e.argv[0] === 'tail' ? '' : OUT[e.argv[0] ?? ''] ?? '', stderr: '' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>FLIGHTDECK-ORIGINAL</Text>
  })
  await $.session.start({ cwd: '/home3/jacob/github-litbig-runners', surface: 'terminal', isInteractive: true })
  await clock.settle()
  await clock.advance(1_000)
  const ui = await $.ui.mount(FD)
  expect((await ui.find({ type: 'Text', text: /^60%$/ }))?.text).toBe('60%')
  expect((await ui.find({ type: 'Text', text: /12ms/ }))?.text).toContain('12ms')
  expect((await ui.find({ type: 'Text', text: /^0%$/ }))?.text).toBe('0%')
  await ui.unmount()
})

test('job 이름이 길면 … 으로 줄이고 진행 시간은 늘 보인다', async ($, on) => {
  on('ui.panes', () => ({ value: [] }))
  on('session.root', () => ({ value: '/home3/jacob/github-litbig-runners' }))
  on('fs.list', (_, e) => ({ value: e.path.endsWith('/jit/1/_work') ? [{ name: 'EYEL-B4000AMR', kind: 'dir', size: 0, mtimeMs: 0, isLink: false }] : [] }))
  on('clock.now', () => ({ value: NOW }))
  on('clock.every', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    const out: Record<string, string> = {
      ...OUT,
      journalctl: jl(1, NOW - 125_000, 'Running job: buildapp 빌드 검증 (AP app 묶음) — 아주 긴 job 이름이 붙은 경우'),
    }
    return { value: { exitCode: 0, stdout: out[e.argv[0] ?? ''] ?? '', stderr: '' } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>FLIGHTDECK-ORIGINAL</Text>
  })
  await $.session.start({ cwd: '/home3/jacob/github-litbig-runners', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(FD) // bodyColumns 48
  expect((await ui.find({ type: 'Text', text: /^2m05s$/ }))?.text).toBe('2m05s')
  const name = await ui.find({ type: 'Text', text: /^buildapp.*…$/ })
  expect(name?.text.endsWith('…')).toBe(true)
  // 번호 4 + 저장소 + job 이름 + 여백 1 + 진행 시간 이 카드 안쪽(48-4)을 넘지 않는다
  const repo = ((await ui.find({ type: 'Text', text: /^EYEL-B4000AMR$/ }))?.text ?? '') + ' · '
  const w = (t: string) => [...t].reduce((n, ch) => n + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uff00-\uff60]/.test(ch) ? 2 : 1), 0)
  expect(4 + w(repo) + w(name?.text ?? '') + 1 + 5 <= 44).toBe(true)
  await ui.unmount()
})

test('디스크 막대를 CI·사람·불명 몫으로 나눠 색칠하고, online 은 slots 줄에 붙는다', async ($, on) => {
  // sdd: 1초 동안 io_ticks 600ms(60%), IO 를 CI 30 · 사람 10 · 불명(root writeback) 60 건 냈다
  const ds = (busy: number) => `   8      48 sdd 0 0 0 0 0 0 0 0 0 ${busy} 0\n   8      64 sde 0 0 0 0 0 0 0 0 0 0 0\n`
  const CGP = '/sys/fs/cgroup/blkio'
  const RUNNER = 'a'.repeat(64)
  const JOB = 'b'.repeat(64)
  const DEV = 'c'.repeat(64)
  const cg = (root: number, user: number, runner: number, job: number, dev: number) => [
    `${CGP}/blkio.throttle.io_serviced:8:48 Total ${root}`,
    `${CGP}/user.slice/blkio.throttle.io_serviced_recursive:8:48 Total ${user}`,
    `${CGP}/system.slice/blkio.throttle.io_serviced_recursive:8:48 Total 0`,
    `${CGP}/gh-runners/${RUNNER}/blkio.throttle.io_serviced:8:48 Total ${runner}`,
    `${CGP}/docker/${JOB}/blkio.throttle.io_serviced:8:48 Total ${job}`,
    `${CGP}/docker/${DEV}/blkio.throttle.io_serviced:8:48 Total ${dev}`,
    `${CGP}/docker/${DEV}/blkio.throttle.io_serviced:Total ${dev}`,
  ].join('\n')
  const disk = [ds(10_000), ds(10_600)]
  // 러너 +10, job 컨테이너 +20 → CI 30 / 사람 세션 +4, 개발 컨테이너 +6 → 사람 10 / root +60 → 불명 60
  const io = [cg(1_000, 100, 50, 0, 7), cg(1_060, 104, 60, 20, 13)]
  const clock = mock.clock(on, { now: NOW })
  on('ui.panes', () => ({ value: [] }))
  on('session.root', () => ({ value: '/home3/jacob/github-litbig-runners' }))
  on('fs.read', () => ({ value: disk.shift() ?? '' }))
  on('process.run', (_, e) => {
    const out: Record<string, string> = {
      ...OUT,
      tail: '',
      docker: `${RUNNER}\tgh-runner-1\tUp 3 minutes\n${JOB}\t${'f'.repeat(32)}_ghcriolitbiggits3000abrqgtools_1a2b3c\tUp 1 minute\n${DEV}\teyel-b4000amr-image_jacob\tUp 5 days`,
    }
    // 객체를 매 호출 새로 만들므로 표본은 sh 호출 때만 꺼낸다
    const stdout = e.argv[0] === 'sh' ? io.shift() ?? '' : out[e.argv[0] ?? ''] ?? ''
    return { value: { exitCode: 0, stdout, stderr: '' } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>FLIGHTDECK-ORIGINAL</Text>
  })
  await $.session.start({ cwd: '/home3/jacob/github-litbig-runners', surface: 'terminal', isInteractive: true })
  await clock.settle()
  await clock.advance(1_000)
  const ui = await $.ui.mount(FD)
  expect((await ui.find({ type: 'Text', text: /^60%$/ }))?.text).toBe('60%')
  // 막대 20칸 중 60% = 12칸을 30:10:60 으로 → 3.6·1.2·7.2 → 내림 3·1·7, 남은 1칸은 나머지 큰 ci → ci 4 · user 1 · unknown 7
  const bars = (await ui.findAll({ type: 'Text', text: /^▮+$/ })).map(x => `${x.props.color}:${x.text.length}`)
  expect(bars).toContain('claude:4')
  expect(bars).toContain('suggestion:1')
  expect(bars).toContain('subtle:7')
  // 색 설명 한 줄 — 같은 색 ▮ 와 이름
  expect((await ui.findAll({ type: 'Text', text: /^ unknown$/ })).length).toBe(1)
  // 디스크 7개가 한 줄씩
  for (const dev of ['sda', 'sdb', 'sdc', 'sdd', 'sde', 'sdf', 'sdg']) {
    expect((await ui.find({ type: 'Text', text: new RegExp(`^${dev}$`) }))?.text).toBe(dev)
  }
  // online 은 runners 카드 slots 줄에
  expect((await ui.find({ type: 'Text', text: /^slots /}))?.text).toContain('online')
  await ui.unmount()
})

test('network 카드 — 붙은 PC·docker 대역을 보이고, docker 경로가 PC 를 덮으면 충돌로 붉게 표시한다', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount(FD)
  expect((await ui.find({ type: 'Text', text: /network · Z840C/ }))?.text).toContain('network · Z840C')
  expect((await ui.find({ type: 'Text', text: /⚠ 충돌 1/ }))?.props.color).toBe('error')
  const line = await ui.find({ type: 'Text', text: /^⚠ 192\.168\.0\.0\/20/ })
  expect(line?.text).toContain('192.168.10.62')
  // 충돌한 PC·대역은 붉게, 이름을 모르는 삼바 PC 는 ?
  expect((await ui.find({ type: 'Text', text: /^192\.168\.10\.62$/ }))?.props.color).toBe('error')
  expect((await ui.find({ type: 'Text', text: /^ \?$/ }))?.text).toBe(' ?')
  expect((await ui.find({ type: 'Text', text: /^192\.168\.208\.0\/20$/ }))?.props.color).toBe('text')
  expect((await ui.find({ type: 'Text', text: /^ota_default · ota-postgres$/ }))?.text).toBe('ota_default · ota-postgres')
  await ui.unmount()
})
