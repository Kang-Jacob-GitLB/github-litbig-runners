#!/usr/bin/env python3
"""Z840C 네트워크 충돌 점검 — docker 경로가 사무실 PC 로 가는 응답을 가로채는지 본다.

사용:
  netstate.py           JSON 한 줄 출력(runner-pane network 카드가 읽음)
  netstate.py --log     직전 상태(STATE)와 비교해 바뀐 것만 net-YYYY-MM-DD.log 에 덧붙임(iolog.sh 가 10초마다 부름)

충돌 = 서버의 docker 경로(docker0·br-*)가 아는 PC IP 를 덮는 것. 서버는 더 구체적인 경로를 고르므로
그 PC 로 가는 응답이 docker bridge 로 빠져 SSH·삼바가 끊기고 재접속도 안 된다(2026-11-11 실측).
아는 PC = 지금 SSH(who·sshd 포트)·삼바(445·139)·원격 데스크톱(3389)으로 붙은 IP + wtmp(last -i) 에 남은 IP. Docker 가 모르는 잔재 경로도 점검한다.
"""
import ipaddress
import json
import os
import re
import subprocess
import sys
import time

DIR = os.environ.get("NETSTATE_DIR", "/var/tmp/iolog-jacob")   # 시험용으로 바꿀 수 있다
STATE = os.path.join(DIR, "net-state.json")
CTR_JOB = re.compile(r"^[0-9a-f]{32}_")
SLOT = re.compile(r"/jit/(\d+)/")


def run(argv, timeout=10):
    try:
        return subprocess.run(argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                              universal_newlines=True, timeout=timeout).stdout
    except Exception:
        return ""


def clients():
    """지금 붙은 PC: {ip: {"users": [...], "proto": [...]}}"""
    out = {}
    for line in run(["who"]).splitlines():
        m = re.match(r"(\S+)\s+(\S+).*\((\d+\.\d+\.\d+\.\d+)\)\s*$", line)
        if m:
            c = out.setdefault(m[3], {"users": set(), "proto": set(), "ttys": set()})
            c["users"].add(m[1]); c["proto"].add("ssh"); c["ttys"].add(m[1] + "@" + m[2])
    # 연결 자체로도 본다 — tmux·VS Code 원격처럼 who 에 PC IP 가 안 남는 SSH 가 있다(sshd 는 10822 포트)
    ports = {str(p): "ssh" for p in ssh_ports()}
    ports.update({"445": "smb", "139": "smb", "3389": "rdp"})
    for line in run(["ss", "-Htn", "state", "established"]).splitlines():
        f = line.split()
        if len(f) < 4:
            continue
        lport = f[2].rsplit(":", 1)[-1]
        if lport in ports:
            ip = f[3].rsplit(":", 1)[0].replace("::ffff:", "").strip("[]")
            out.setdefault(ip, {"users": set(), "proto": set(), "ttys": set()})["proto"].add(ports[lport])
    return out


def ssh_ports():
    ports = []
    try:
        for line in open("/etc/ssh/sshd_config"):
            m = re.match(r"\s*Port\s+(\d+)", line)
            if m:
                ports.append(int(m[1]))
    except OSError:
        pass
    return ports or [22]


def known_ips(now):
    ips = set(now) | set(os.environ.get("NETSTATE_EXTRA_IPS", "").split()) - {""}   # 시험용 가짜 PC IP
    for line in run(["last", "-i", "-w"]).splitlines():
        f = line.split()
        if len(f) > 2 and re.match(r"^\d+\.\d+\.\d+\.\d+$", f[2]) and f[2] != "0.0.0.0":
            ips.add(f[2])
    return ips


def user_of(ip):
    """SSH 기록에서 이 IP 의 사용자(삼바만 붙은 IP 에 이름을 붙이려고)"""
    for line in run(["last", "-i", "-w"]).splitlines():
        f = line.split()
        if len(f) > 2 and f[2] == ip:
            return f[0]
    return None


def seen_since():
    """로거(--log)가 10초마다 갱신하는 IP 별 처음 본 시각 — 짧게 붙었다 끊기는 스캐너를 짝 후보에서 빼려고"""
    try:
        return json.load(open(STATE)).get("seen", {})
    except Exception:
        return {}


def guess_notty(cl, seen):
    """who·last 에 IP 가 안 남는 notty SSH(감시 계정·VS Code 등)의 주인을 짐작한다.
    「sshd: 이름@notty」 세션 중 이름이 아직 어느 PC 에도 안 붙은 계정이 하나이고, 이름 없는 SSH PC 도 하나이면
    둘을 짝지어 「이름?」(추정)으로 표시한다. 둘 이상이면 짝을 알 수 없어 그대로 둔다(다른 사용자 소켓은 권한상 못 본다)."""
    named = {u for c in cl for u in c["users"]}
    notty = set()
    for line in run(["ps", "-eo", "user,args"]).splitlines():
        m = re.match(r"(\S+)\s+sshd: (\S+)@notty\s*$", line)
        if m and m[1] != "root" and m[2] not in named:
            notty.add(m[2])
    now = time.time()
    # 1분 넘게 이어진 연결만 — 인터넷 스캐너가 SSH 포트에 잠깐 붙는 연결은 뺀다
    nameless = [c for c in cl if not c["users"] and "ssh" in c["proto"] and now - seen.get(c["ip"], now) >= 60]
    if len(notty) == 1 and len(nameless) == 1:
        nameless[0]["users"] = [notty.pop() + "?"]


def networks():
    """docker 네트워크: [{id, name, subnet, kind, label, dev}]"""
    ids = run(["docker", "network", "ls", "-q", "--filter", "driver=bridge"]).split()
    if not ids:
        return []
    try:
        nets = json.loads(run(["docker", "network", "inspect"] + ids) or "[]")
    except ValueError:
        return []
    res = []
    for n in nets:
        subs = [c.get("Subnet") for c in (n.get("IPAM") or {}).get("Config") or [] if c.get("Subnet")]
        names = sorted(c.get("Name", "") for c in (n.get("Containers") or {}).values())
        opt = n.get("Options") or {}
        dev = opt.get("com.docker.network.bridge.name") or "br-" + n["Id"][:12]
        name = n.get("Name", "")
        if name.startswith("github_network_") or any(CTR_JOB.match(x) for x in names):
            kind, label = "ci", ci_label(names)
        elif name == "bridge":
            kind, label = "system", ctr_label(names)
        else:
            kind, label = "user", ctr_label(names)
        for s in subs:
            res.append({"id": n["Id"][:12], "name": name, "subnet": s, "kind": kind, "label": label, "dev": dev})
    return res


def ctr_label(names):
    if not names:
        return ""
    return ", ".join(names[:2]) + (" 외 %d" % (len(names) - 2) if len(names) > 2 else "")


def ci_label(names):
    """job 컨테이너의 마운트에서 슬롯 번호를 찾는다"""
    jobs = [x for x in names if CTR_JOB.match(x)]
    slot = None
    if jobs:
        src = run(["docker", "inspect", "-f", "{{range .Mounts}}{{.Source}} {{end}}", jobs[0]])
        m = SLOT.search(src)
        slot = m[1] if m else None
    img = jobs[0].split("_", 1)[1].rsplit("_", 1)[0] if jobs else ""
    return ("slot %s · " % slot if slot else "") + (img or "job 네트워크")


def routes():
    """docker 쪽 장치로 가는 경로: [(net, dev)]"""
    res = []
    for line in run(["ip", "-4", "-o", "route"]).splitlines():
        f = line.split()
        if f and f[0] != "default" and "dev" in f:
            dev = f[f.index("dev") + 1]
            if dev == "docker0" or dev.startswith("br-"):
                try:
                    res.append((ipaddress.ip_network(f[0], strict=False), dev))
                except ValueError:
                    pass
    return res


def snapshot():
    now = clients()
    nets = networks()
    rts = routes()
    by_dev = {n["dev"]: n for n in nets}
    known = known_ips(now)
    conflicts = []
    for net, dev in rts:
        hit = sorted(ip for ip in known if ipaddress.ip_address(ip) in net)
        if hit:
            n = by_dev.get(dev)
            conflicts.append({"subnet": str(net), "dev": dev,
                              "name": n["name"] if n else "(docker 가 모르는 잔재 경로)",
                              "kind": n["kind"] if n else "stale",
                              "label": n["label"] if n else "",
                              "ips": hit, "live": [ip for ip in hit if ip in now]})
    cl = []
    for ip, c in sorted(now.items(), key=lambda kv: tuple(int(x) for x in kv[0].split("."))):
        users = sorted(c["users"]) or ([user_of(ip)] if user_of(ip) else [])
        cl.append({"ip": ip, "users": users, "proto": sorted(c["proto"]), "ttys": sorted(c["ttys"])})
    guess_notty(cl, seen_since())
    order = {"ci": 0, "user": 1, "system": 2}
    nets.sort(key=lambda n: (order.get(n["kind"], 3), n["subnet"]))
    return {"t": int(time.time()), "clients": cl, "nets": nets, "conflicts": conflicts}


def log(snap):
    try:
        prev = json.load(open(STATE))
    except Exception:
        prev = {"conflicts": [], "clients": []}
    ts = time.strftime("%F %T", time.localtime(snap["t"]))
    lines = []
    pc = {(c["subnet"], c["dev"]): c for c in prev.get("conflicts", [])}
    nc = {(c["subnet"], c["dev"]): c for c in snap["conflicts"]}
    for k, c in nc.items():
        if k not in pc:
            c["since"] = snap["t"]
            lines.append("%s CONFLICT+ %s %s %s %s 걸린 PC: %s (접속 중: %s)" % (
                ts, c["subnet"], c["dev"], c["name"], c["label"], " ".join(c["ips"]), " ".join(c["live"]) or "-"))
        else:
            c["since"] = pc[k].get("since", snap["t"])
    for k, c in pc.items():
        if k not in nc:
            d = snap["t"] - c.get("since", snap["t"])
            lines.append("%s CONFLICT- %s %s %s (%d분 %d초)" % (ts, c["subnet"], c["dev"], c["name"], d // 60, d % 60))
    pt = {t: c["ip"] for c in prev.get("clients", []) for t in c.get("ttys", [])}
    nt = {t: c["ip"] for c in snap["clients"] for t in c.get("ttys", [])}
    for t in sorted(set(pt) - set(nt)):
        lines.append("%s SSH- %s %s" % (ts, t, pt[t]))
    for t in sorted(set(nt) - set(pt)):
        lines.append("%s SSH+ %s %s" % (ts, t, nt[t]))
    ps = {c["ip"] for c in prev.get("clients", []) if "smb" in c["proto"]}
    ns = {c["ip"] for c in snap["clients"] if "smb" in c["proto"]}
    for ip in sorted(ps - ns):
        lines.append("%s SMB- %s" % (ts, ip))
    for ip in sorted(ns - ps):
        lines.append("%s SMB+ %s" % (ts, ip))
    if lines:
        with open(os.path.join(DIR, "net-%s.log" % time.strftime("%F", time.localtime(snap["t"]))), "a") as f:
            f.write("\n".join(lines) + "\n")
    seen = prev.get("seen", {})
    snap["seen"] = {c["ip"]: seen.get(c["ip"], snap["t"]) for c in snap["clients"]}
    tmp = STATE + ".tmp"
    with open(tmp, "w") as f:
        json.dump(snap, f, ensure_ascii=False)
    os.replace(tmp, STATE)


if __name__ == "__main__":
    s = snapshot()
    if "--log" in sys.argv:
        log(s)
    else:
        print(json.dumps(s, ensure_ascii=False))
