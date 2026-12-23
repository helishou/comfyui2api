// Fixed program; arguments are gateway-generated data, never shell text.
// /usr/bin/python3 (>=3.9 with pidfd support) and a kernel supporting pidfds are required.
export const linuxEngineProbe = String.raw`
import os, sys, json, signal, select, hashlib, ipaddress

def inodes(port, family):
    result = set()
    files = [('/proc/net/tcp', 4), ('/proc/net/tcp6', 6)]
    for name, ver in files:
        try:
            f = open(name)
        except FileNotFoundError:
            continue
        with f:
            for line in list(f)[1:]:
                v = line.split()
                if len(v) < 10 or v[3] != '0A':
                    continue
                addr, p = v[1].split(':')
                if int(p, 16) != port:
                    continue
                raw = bytes.fromhex(addr)
                if sys.byteorder == 'little':
                    raw = b''.join(raw[i:i+4][::-1] for i in range(0,len(raw),4))
                ip = ipaddress.ip_address(raw)
                if family not in (0,ver):
                    # IPv6 wildcard sockets may accept IPv4. Without socket-level
                    # v6only information, treat competing owners as ambiguous.
                    if not (family == 4 and ver == 6 and ip.is_unspecified):
                        continue
                if ip.is_unspecified or str(ip) in ('127.0.0.1','::1'):
                    result.add('socket:[%s]' % v[9])
    return result

def owns(p, sought):
    found = set()
    try:
        if os.stat('/proc/%d' % p).st_uid != os.geteuid():
            return found
        with os.scandir('/proc/%d/fd' % p) as fds:
            for item in fds:
                try:
                    dest = os.readlink(item.path)
                    if dest in sought:
                        found.add(dest)
                except OSError:
                    continue
    except OSError:
        pass
    return found

def observation(p, sockets):
    if owns(p,sockets) != sockets:
        raise ValueError()
    base = '/proc/%d/' % p
    born = open(base+'stat').read().rsplit(')',1)[1].split()[19]
    exe = os.readlink(base+'exe')
    cwd = os.readlink(base+'cwd')
    cmd = open(base+'cmdline','rb').read(262145)
    if len(cmd)>262144 or not cmd.endswith(b'\0'):
        raise ValueError()
    argv = [os.fsdecode(x) for x in cmd[:-1].split(b'\0')]
    sig = hashlib.sha256(b'\0'.join([os.fsencode(exe), os.fsencode(cwd), cmd, *(x.encode() for x in sorted(sockets))])).hexdigest()
    return dict(pid=p, born=born, signature=sig, exe=exe,cwd=cwd,argv=argv)

def main():
    req = json.load(sys.stdin)
    port, family = req['port'], req['family']
    sockets = inodes(port,family)
    if not sockets:
        return None
    owners = [(int(s), owns(int(s),sockets)) for s in os.listdir('/proc') if s.isdigit()]
    owners = [(p,s) for p,s in owners if s]
    if len(owners)!=1 or owners[0][1] != sockets:
        return None
    pid = owners[0][0]
    if pid <= 1 or pid in (os.getpid(), os.getppid()):
        return None
    fd = os.pidfd_open(pid,0)
    try:
        poll = select.poll()
        poll.register(fd,select.POLLIN)
        obs = observation(pid,sockets)
        if poll.poll(0) or inodes(port,family)!=sockets:
            return None
        expected = req.get('target')
        if expected is None:
            return obs
        if any(obs.get(k)!=expected.get(k) for k in ('pid','born','signature')):
            raise ValueError()
        signal.pidfd_send_signal(fd,signal.SIGTERM)
        if not poll.poll(1500):
            # Never retarget by PID, even if the OS reuses the number.
            if os.readlink('/proc/%d/exe' % pid) != obs['exe']:
                raise ValueError()
            signal.pidfd_send_signal(fd,signal.SIGKILL)
            if not poll.poll(3500):
                raise TimeoutError()
        return dict(stopped=True)
    finally:
        os.close(fd)
try:
    print(json.dumps(main(),ensure_ascii=True))
except Exception:
    sys.exit(2)
`;
