import { expect, test } from 'claude-code/testing'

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
  ].join('\n'),
  tail: 'E 11:39:57 sdd=100%/19ms/q5.6/f10 sde=34%/8ms/q0.4/f0 probe_sdd=522ms\n',
  gh: 'ubuntu-z840c-litbig-1-a online true\nubuntu-z840c-litbig-2-b online false\nubuntu-z840c-litbig-3-c online false\n',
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
  on('ui.toast', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('clock.now', () => ({ value: NOW }))
  on('clock.every', () => ({ value: undefined }))
  on('process.run', (_, e) => ({ value: { exitCode: 0, stdout: OUT[e.argv[0] ?? ''] ?? '', stderr: '' } }))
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
  expect((await ui.find({ type: 'Text', text: /^5m00s$/ }))?.text).toBe('5m00s')
  expect((await ui.find({ type: 'Text', text: /failed · no ctr/ }))?.text).toBe('failed · no ctr')
  expect((await ui.find({ type: 'Text', text: /^✗$/ }))?.props.color).toBe('error')
  // 디스크·GitHub·고아 컨테이너
  expect((await ui.find({ type: 'Text', text: /^100%$/ }))?.text).toBe('100%')
  expect((await ui.find({ type: 'Text', text: /^\/home3 4KB read 522ms$/ }))?.props.color).toBe('error')
  expect((await ui.find({ type: 'Text', text: /^3\/3 online$/ }))?.props.color).toBe('success')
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
