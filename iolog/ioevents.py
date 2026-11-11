#!/usr/bin/env python3
"""디스크 멈춤 이벤트 요약 — lat-*.log(1초) · io-*.log(10초) · runner journal 을 묶는다.

사용: ioevents.py [YYYY-MM-DD] [--from HH:MM] [--to HH:MM] [--min-sec N] [--net]
  --net: 디스크 대신 net-*.log 의 docker 경로 충돌 구간과 그 사이 끊긴 SSH·삼바, 실행 중이던 job 을 보여 준다.
  기본: 오늘, 3초 이상 이어진 구간.
이벤트 = 어떤 디스크가 사용률 >= 95% 이거나 probe(/home3 4KB 읽기) >= 500ms 인 초가 이어진 구간(5초 이내 끊김은 하나로).
각 이벤트에 그 사이 D 상태(디스크 대기)로 잡힌 사용자 프로세스와 실행 중이던 runner job 을 붙인다.
"""
import datetime as dt
import os
import re
import subprocess
import sys

DIR = "/var/tmp/iolog-jacob"
NAMES = {"sda": "/home1", "sdb": "/home2", "sdc": "/", "sdd": "/home3", "sde": "/home4", "sdf": "/home5", "sdg": "/home6"}
CI_COMM = re.compile(r"^(kworker|jbd2|ccache|ld|cc1|cc1plus|collect2|as|aarch64-|gcc|g\+\+|make|ninja|meson|git|dd|rm|"
                     r"python3|node|dpkg|tar|semgrep|clang|cppcheck|Runner)")


def sec(t):
    h, m, s = map(int, t.split(":"))
    return h * 3600 + m * 60 + s


def hms(x):
    return "%02d:%02d:%02d" % (x // 3600, x % 3600 // 60, x % 60)


def load_lat(day):
    pts = []
    p = os.path.join(DIR, "lat-%s.log" % day)
    if not os.path.exists(p):
        return pts
    for line in open(p, encoding="utf-8", errors="replace"):
        if not line.startswith("E "):
            continue
        f = line.split()
        t = sec(f[1])
        disks = {}
        for tok in f[2:]:
            m = re.match(r"(sd[a-g])=(\d+)%/(\d+)ms", tok)
            if m:
                disks[m.group(1)] = (int(m.group(2)), int(m.group(3)))
        m = re.search(r"probe_sdd=(\d+)ms", line)
        pts.append((t, disks, int(m.group(1)) if m else None))
    return pts


def events(pts, min_sec):
    hot = [(t, d, p) for t, d, p in pts if any(u >= 95 for u, _ in d.values()) or (p is not None and p >= 500)]
    out, cur = [], None
    for t, d, p in hot:
        if cur and t - cur["end"] <= 5:
            cur["end"] = t
        else:
            cur = {"start": t, "end": t, "disks": {}, "probe": 0}
            out.append(cur)
        for k, (u, aw) in d.items():
            if u >= 95:
                v = cur["disks"].setdefault(k, [0, 0])
                v[0] += 1
                v[1] = max(v[1], aw)
        if p is not None:
            cur["probe"] = max(cur["probe"], p)
    return [e for e in out if e["end"] - e["start"] + 1 >= min_sec]


def load_io(day):
    """io-*.log → [(t, psi_some_avg10, [(user, comm), ...])]"""
    p = os.path.join(DIR, "io-%s.log" % day)
    res, t, psi, dl = [], None, None, []
    if not os.path.exists(p):
        return res
    for line in open(p, encoding="utf-8", errors="replace"):
        if line.startswith("=== "):
            if t is not None:
                res.append((t, psi, dl))
            t, psi, dl = sec(line.split()[2]), None, []
        elif line.startswith("psi_io"):
            m = re.search(r"avg10=([\d.]+)", line)
            psi = float(m.group(1)) if m else None
        elif line.startswith("D: "):
            f = line.split()
            dl.append((f[2], f[-1]))
    if t is not None:
        res.append((t, psi, dl))
    return res


def load_jobs(day):
    """runner journal → [(start, end, job)] (slot.sh 의 Running job / completed 줄)"""
    try:
        out = subprocess.run(["journalctl", "--since", day + " 00:00:00", "--until", day + " 23:59:59", "--no-pager",
                              "-o", "short-iso"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                             universal_newlines=True, timeout=60).stdout
    except (OSError, subprocess.TimeoutExpired):
        return []
    run, jobs = {}, []
    for line in out.splitlines():
        if "slot.sh[" not in line:
            continue
        m = re.match(r"\S+T(\d\d:\d\d:\d\d)\S*\s+\S+\s+slot\.sh\[(\d+)\]:.*?Z: (.*)$", line)
        if not m:
            continue
        t, pid, msg = sec(m.group(1)), m.group(2), m.group(3)
        if msg.startswith("Running job: "):
            run[pid] = (t, msg[len("Running job: "):])
        else:
            m2 = re.match(r"Job (.*) completed with result: (\w+)", msg)
            if m2 and pid in run:
                jobs.append((run[pid][0], t, run.pop(pid)[1]))
    jobs += [(s, 10 ** 9, n + " (진행 중)") for s, n in run.values()]
    return jobs


def net_report(day, lo, hi):
    p = os.path.join(DIR, "net-%s.log" % day)
    if not os.path.exists(p):
        print("%s: net 로그 없음" % day)
        return 0
    rows = []
    for line in open(p, encoding="utf-8", errors="replace"):
        f = line.split()
        if len(f) >= 3:
            rows.append((sec(f[1]), f[2], " ".join(f[3:])))
    rows = [r for r in rows if lo <= r[0] <= hi]
    opened, spans = {}, []
    for t, kind, rest in rows:
        key = " ".join(rest.split()[:2])
        if kind == "CONFLICT+":
            opened[key] = (t, rest)
        elif kind == "CONFLICT-" and key in opened:
            spans.append((opened.pop(key)[0], t, rest))
    spans += [(t, 10 ** 9, r + " (진행 중)") for t, r in opened.values()]
    if not spans:
        print("%s: docker 경로 충돌 없음" % day)
    jobs = load_jobs(day)
    for s, t, what in sorted(spans):
        print("■ %s ~ %s  %s" % (hms(s), hms(t) if t < 10 ** 9 else "지금", what))
        drop = [(x, k, r) for x, k, r in rows if s - 10 <= x <= min(t, 86400) + 10 and k in ("SSH-", "SMB-", "SSH+", "SMB+")]
        for x, k, r in drop:
            print("  %s %s %s" % (hms(x), k, r))
        act = [n for a, b, n in jobs if a <= t and b >= s]
        print("  실행 중 runner job: %s\n" % (", ".join(act) or "없음"))
    return 0


def main(argv):
    day = dt.date.today().isoformat()
    lo, hi, min_sec = 0, 86400, 3
    it = iter(argv)
    for a in it:
        if re.match(r"^\d{4}-\d\d-\d\d$", a):
            day = a
        elif a == "--from":
            lo = sec(next(it) + ":00")
        elif a == "--to":
            hi = sec(next(it) + ":59")
        elif a == "--min-sec":
            min_sec = int(next(it))
        elif a == "--net":
            return net_report(day, lo, hi)
    evs = [e for e in events(load_lat(day), min_sec) if lo <= e["start"] <= hi]
    if not evs:
        print("%s: 이벤트 없음(기준: 사용률 95%% 이상 또는 probe 500ms 이상이 %d초 이상)" % (day, min_sec))
        return 0
    io, jobs = load_io(day), load_jobs(day)
    print("%s 디스크 멈춤 이벤트 %d건 (사용률 95%%+ 또는 /home3 4KB 읽기 500ms+, %d초 이상)\n" % (day, len(evs), min_sec))
    for e in evs:
        s, t = e["start"], e["end"]
        disks = ", ".join("%s(%s) %d초·최대응답 %dms" % (k, NAMES.get(k, ""), v[0], v[1])
                          for k, v in sorted(e["disks"].items(), key=lambda kv: -kv[1][0]))
        print("■ %s ~ %s (%d초)  %s" % (hms(s), hms(t), t - s + 1, disks or "-"))
        if e["probe"]:
            print("  /home3 4KB 읽기 최대 %dms" % e["probe"])
        win = [x for x in io if s - 10 <= x[0] <= t + 10]
        psi = [x[1] for x in win if x[1] is not None]
        if psi:
            print("  시스템 디스크 대기(PSI some avg10) 최대 %.1f%%" % max(psi))
        users = sorted({"%s:%s" % (u, c) for x in win for u, c in x[2] if u != "root" and not CI_COMM.match(c)})
        ci = sorted({"%s:%s" % (u, c) for x in win for u, c in x[2] if u == "root" or CI_COMM.match(c)})
        print("  멈춘 사용자 프로세스: %s" % (", ".join(users) or "기록 없음(10초 스냅샷)"))
        if ci:
            print("  디스크 대기 중이던 CI·시스템 프로세스: %s" % ", ".join(ci[:8]))
        act = [n for a, b, n in jobs if a <= t and b >= s]
        print("  실행 중 runner job: %s\n" % (", ".join(act) or "없음"))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
