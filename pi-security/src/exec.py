"""Open the reviewed executable in the selected view, verify its identity, then exec it."""
import os
import sys

stamp, path, *argv = sys.argv[1:]
fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
s = os.fstat(fd)
if stamp != ':'.join(map(str, (s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns))):
    sys.exit('permit: executable changed; request the command again')
os.set_inheritable(fd, True)  # Linux shebang interpreters reopen /dev/fd/N.
os.execve(fd, argv, os.environ)
