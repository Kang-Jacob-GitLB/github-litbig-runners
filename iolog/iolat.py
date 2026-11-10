#!/usr/bin/env python3
"""디스크 지연 측정기 — 1초마다 /proc/diskstats(디스크 I/O 없음), 2초마다 /home3 4KB direct read.

기록: /var/tmp/iolog-jacob/lat-YYYY-MM-DD.log (SSD)
  - 이상 구간(아래 기준 중 하나라도 넘음)은 매초 한 줄
  - 그 밖에는 1분마다 최댓값 요약 한 줄(M)
기준: 사용률 >= 90% · 평균 응답 >= 100ms · probe(실제 4KB 읽기) >= 100ms

fsync 쓰기 probe 는 쓰지 않는다 — ext4 저널 커밋을 강제해 포화된 디스크를 더 막을 수 있다.
probe 는 64MB 파일의 임의 4KB 를 O_DIRECT 로 읽어 페이지 캐시와 디스크 캐시를 피한다.
"""
import mmap
import os
import random
import threading
import time

DIR = "/var/tmp/iolog-jacob"        # 로그는 SSD(/, sdc) — 측정 대상 HDD 와 분리
PROBE_DIR = "/home3/jacob/iolog"   # probe 파일은 측정 대상인 /home3(sdd)에 둔다
DISKS = ("sda", "sdb", "sdc", "sdd", "sde", "sdf", "sdg")
NAMES = {"sda": "/home1", "sdb": "/home2", "sdc": "/", "sdd": "/home3", "sde": "/home4", "sdf": "/home5", "sdg": "/home6"}
PROBE = os.path.join(PROBE_DIR, "probe.bin")
PROBE_SIZE = 64 << 20
UTIL_T, AWAIT_T, PROBE_T = 90.0, 100.0, 100.0

probe_ms = None          # 마지막 probe 결과(ms) — probe 스레드가 갱신
probe_lock = threading.Lock()


def ensure_probe():
    if os.path.exists(PROBE) and os.path.getsize(PROBE) == PROBE_SIZE:
        return
    with open(PROBE + ".tmp", "wb") as f:
        chunk = os.urandom(1 << 20)
        for _ in range(PROBE_SIZE >> 20):
            f.write(chunk)
    os.replace(PROBE + ".tmp", PROBE)


def probe_loop():
    global probe_ms
    buf = mmap.mmap(-1, 4096)   # O_DIRECT 는 정렬된 버퍼가 필요하다(mmap 은 페이지 정렬)
    fd = os.open(PROBE, os.O_RDONLY | os.O_DIRECT)
    blocks = PROBE_SIZE // 4096
    while True:
        off = random.randrange(blocks) * 4096
        t0 = time.monotonic()
        try:
            os.preadv(fd, [buf], off)
            ms = (time.monotonic() - t0) * 1000
        except OSError:
            ms = -1.0
        with probe_lock:
            probe_ms = ms if probe_ms is None else max(probe_ms, ms)   # 기록 시점까지의 최댓값
        time.sleep(max(0.0, 2.0 - (time.monotonic() - t0)))


def read_stats():
    out = {}
    with open("/proc/diskstats") as f:
        for line in f:
            p = line.split()
            if p[2] in DISKS:
                # reads rticks writes wticks inflight io_ticks queue_time
                out[p[2]] = (int(p[3]), int(p[6]), int(p[7]), int(p[10]), int(p[11]), int(p[12]), int(p[13]))
    return out


def main():
    os.nice(10)
    ensure_probe()
    threading.Thread(target=probe_loop, daemon=True).start()
    prev, pt = read_stats(), time.monotonic()
    minute, mx = None, {}
    while True:
        time.sleep(1.0 - (time.monotonic() - pt) % 1.0)
        cur, ct = read_stats(), time.monotonic()
        el = (ct - pt) * 1000
        now = time.localtime()
        stamp, mkey = time.strftime("%H:%M:%S", now), time.strftime("%H:%M", now)
        lines = []
        if minute is not None and mkey != minute:      # 분이 바뀌면 이전 분 요약을 먼저 쓴다
            summ = " ".join("%s=%d%%/%dms" % (d, v[0], v[1]) for d, v in sorted(mx.items()) if d != "probe")
            lines.append("M %s:00 max %s probe_sdd=%.0fms" % (minute, summ, mx.get("probe", 0.0)))
            mx = {}
        minute = mkey
        rows, hot = [], False
        for d in DISKS:
            if d not in cur or d not in prev:
                continue
            a, b = prev[d], cur[d]
            ios = (b[0] - a[0]) + (b[2] - a[2])
            util = min(100.0, (b[5] - a[5]) / el * 100)
            aw = ((b[1] - a[1]) + (b[3] - a[3])) / ios if ios else 0.0
            aqu = (b[6] - a[6]) / el
            rows.append((d, util, aw, aqu, b[4]))
            m = mx.setdefault(d, [0.0, 0.0])
            m[0], m[1] = max(m[0], util), max(m[1], aw)
            if util >= UTIL_T or aw >= AWAIT_T:
                hot = True
        with probe_lock:
            pm, globals()["probe_ms"] = probe_ms, None
        if pm is not None:
            mx["probe"] = max(mx.get("probe", 0.0), pm)
            hot = hot or pm >= PROBE_T
        path = os.path.join(DIR, time.strftime("lat-%Y-%m-%d.log", now))
        if hot:
            busy = " ".join("%s=%d%%/%dms/q%.1f/f%d" % r for r in rows if r[1] >= 20 or r[2] >= 50)
            lines.append("E %s %s probe_sdd=%s" % (stamp, busy or "-", "%.0fms" % pm if pm is not None else "-"))
        if lines:
            with open(path, "a") as f:
                f.write("\n".join(lines) + "\n")
        prev, pt = cur, ct


if __name__ == "__main__":
    main()
