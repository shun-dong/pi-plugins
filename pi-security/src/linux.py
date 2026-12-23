"""Trusted entry point inside bubblewrap. Install a seccomp filter before exec."""
import ctypes as c
import errno
import os
import socket
import subprocess
import sys


def restrict_sockets(proxy):
    lib = c.CDLL("libseccomp.so.2")
    lib.seccomp_init.argtypes = [c.c_uint32]
    lib.seccomp_init.restype = c.c_void_p
    lib.seccomp_syscall_resolve_name.argtypes = [c.c_char_p]
    lib.seccomp_load.argtypes = [c.c_void_p]
    lib.seccomp_release.argtypes = [c.c_void_p]
    class Comparison(c.Structure):
        _fields_ = [("arg", c.c_uint), ("op", c.c_int), ("a", c.c_uint64), ("b", c.c_uint64)]
    lib.seccomp_rule_add_array.argtypes = [
        c.c_void_p, c.c_uint32, c.c_int, c.c_uint, c.POINTER(Comparison)]
    ctx = lib.seccomp_init(0x7fff0000)  # SCMP_ACT_ALLOW
    if not ctx:
        raise RuntimeError("seccomp_init failed")

    def deny(name, condition=None):
        number = lib.seccomp_syscall_resolve_name(name.encode())
        if number == -1:
            return  # Not present on this ABI
        result = lib.seccomp_rule_add_array(ctx, 0x50000 | errno.EPERM, number,
                                            int(condition is not None),
                                            c.byref(condition) if condition is not None else None)
        if result:
            raise OSError(-result, name)

    try:
        for name in ("io_uring_setup", "io_uring_enter", "io_uring_register", "ptrace",
                     "process_vm_writev", "process_vm_readv", "pidfd_getfd", "setns",
                     "unshare", "mount", "open_by_handle_at"):
            deny(name)
        # UNIX datagram socketpairs can also address named sockets via sendmsg
        # or sendto. Allow send()/sendto(NULL) on already-connected sockets.
        for name in ("sendmsg", "sendmmsg"):
            deny(name)
        deny("sendto", Comparison(4, 1, 0, 0))
        if not proxy:
            for name in ("connect", "bind", "listen", "accept", "accept4"):
                deny(name)
        # Only AF_INET inside the isolated proxy namespace. Offline, no sockets.
        # libseccomp SCMP_CMP_NE = 1.
        deny("socket", Comparison(0, 1, socket.AF_INET, 0) if proxy else None)
        result = lib.seccomp_load(ctx)
        if result:
            raise OSError(-result, "seccomp_load")
    finally:
        lib.seccomp_release(ctx)


proxy = sys.argv[1] == "proxy"
if proxy:
    # Each invocation has a fresh loopback namespace, so the port is private.
    subprocess.Popen(["/usr/bin/socat", "TCP4-LISTEN:8765,bind=127.0.0.1,reuseaddr,fork",
                      "UNIX-CONNECT:/dev/pi-egress.sock"], stdin=subprocess.DEVNULL,
                     stdout=subprocess.DEVNULL)
    # Wait for the listener before starting short-lived clients.
    import time
    for attempt in range(100):
        try:
            with socket.create_connection(("127.0.0.1", 8765), 0.05):
                break
        except OSError:
            time.sleep(0.01)
    else:
        raise RuntimeError("sandbox proxy relay failed to start")
    for key in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"):
        os.environ[key] = "http://127.0.0.1:8765"
restrict_sockets(proxy)
# Expose only pipes on the private /dev, even to descendants that close inherited
# descriptors. These two already-filtered relays have no listener or host paths.
if "PI_PERMIT_FD" in os.environ:
    fd = int(os.environ.pop("PI_PERMIT_FD"))
    base = "/dev/pi-permit/"
    os.mkdir(base, 0o700)
    open(base + "lock", "xb").close()
    for name in ("request", "reply"):
        os.mkfifo(base + name, 0o600)
        pipe = os.open(base + name, os.O_RDWR)
        src, dst = (pipe, fd) if name == "request" else (fd, pipe)
        subprocess.Popen(["/bin/cat"], stdin=src, stdout=dst, stderr=subprocess.DEVNULL)
        os.close(pipe)
    os.close(fd)
# Node's child-process stdio uses Unix socketpairs. Adapt them to ordinary
# pipes for programs such as libuv that reopen stdio after the filter loads.
relay = '/bin/cat | "$@" 2> >(/bin/cat >&2) | /bin/cat; exit "${PIPESTATUS[1]}"'
os.execv("/bin/bash", ["bash", "-c", relay, "--", *sys.argv[2:]])
