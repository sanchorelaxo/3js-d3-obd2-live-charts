"""Userspace Bluetooth RFCOMM (SPP) transport for ELM327/STN OBD dongles.

Why this exists: the legacy kernel `rfcomm` driver is deprecated and unreliable
on modern BlueZ (observed on Pop!_OS 26.04 / BlueZ 5.85). It delivers the first
ELM exchange, then every later command returns empty or truncated, so
python-OBD stalls at `ATH1 did not return 'OK'`. Both a cheap OBDII clone and a
genuine OBDLink MX+ failed identically, so the dongle was never the variable.

This module opens an RFCOMM socket directly over BlueZ via ctypes
(AF_BLUETOOTH / BTPROTO_RFCOMM), which is stable. No pybluez/pybluez3 build is
needed (those packages are broken on modern setuptools/Python anyway). Only
libbluetooth must be present at runtime (it ships with the bluez stack).

Usage:
    import spp
    with spp.SPP("00:04:3E:8A:3D:80", 1) as s:   # channel from `sdptool browse`
        print(s.exchange(b"ATZ\\r"))               # raw byte exchange
    # or bridge to a pty for python-OBD (it special-cases /dev/pts to skip
    # autobaud, which is meaningless over a raw socket):
    slave = spp.open_spp("00:04:3E:8A:3D:80", 1)
    connection = obd.OBD(portstr=slave, baudrate=38400, fast=False)

The RFCOMM channel is per dongle: MX+ (OBDLink MX+ 52432) = 1 (STN-SPP);
the generic RDA clone (name "OBDII") = 16 (RDA SPP). Confirm with
`sdptool browse <MAC>`, never hardcode blindly.
"""

import ctypes
import ctypes.util
import os
import select
import threading
import time

AF_BLUETOOTH = 31
BTPROTO_RFCOMM = 3
SOCK_STREAM = 1

_libc = ctypes.CDLL(ctypes.util.find_library("c"), use_errno=True)

_sigs = {
    "socket": ([ctypes.c_int, ctypes.c_int, ctypes.c_int], ctypes.c_int),
    "connect": ([ctypes.c_int, ctypes.c_void_p, ctypes.c_uint], ctypes.c_int),
    "close": ([ctypes.c_int], ctypes.c_int),
    "strerror": ([ctypes.c_int], ctypes.c_char_p),
    "fcntl": ([ctypes.c_int, ctypes.c_int, ctypes.c_int], ctypes.c_int),
    "getsockopt": (
        [ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_void_p,
         ctypes.POINTER(ctypes.c_int)],
        ctypes.c_int,
    ),
}
for _n, (_a, _r) in _sigs.items():
    _f = getattr(_libc, _n)
    _f.argtypes = _a
    _f.restype = _r


class _SockaddrRc(ctypes.Structure):
    _fields_ = [
        ("rc_family", ctypes.c_ushort),
        ("rc_bdaddr", ctypes.c_ubyte * 6),
        ("rc_channel", ctypes.c_ubyte),
    ]


def _mac_to_bdaddr(mac):
    # sockaddr_rc stores the address little-endian (reverse byte order vs text)
    return bytes(int(x, 16) for x in mac.split(":"))[::-1]


class SPPError(OSError):
    pass


class SPP:
    """A connected RFCOMM socket to a bonded Bluetooth device."""

    def __init__(self, mac, channel, timeout=8.0):
        self.mac = mac
        self.channel = channel
        self.fd = -1
        self._connect(timeout)

    def _connect(self, timeout):
        fd = _libc.socket(AF_BLUETOOTH, SOCK_STREAM, BTPROTO_RFCOMM)
        if fd < 0:
            raise SPPError("socket(): %s" % _libc.strerror(ctypes.get_errno()).decode())
        flags = _libc.fcntl(fd, 3, 0)  # F_GETFL
        _libc.fcntl(fd, 4, flags | os.O_NONBLOCK)  # F_SETFL
        addr = _SockaddrRc()
        addr.rc_family = AF_BLUETOOTH
        addr.rc_bdaddr = (ctypes.c_ubyte * 6)(*_mac_to_bdaddr(self.mac))
        addr.rc_channel = self.channel
        rc = _libc.connect(fd, ctypes.byref(addr), ctypes.sizeof(addr))
        if rc != 0:
            e = ctypes.get_errno()
            if e not in (115, 114):  # EINPROGRESS, EALREADY
                _libc.close(fd)
                raise SPPError("connect(): %s (errno %d)" %
                               (_libc.strerror(e).decode(), e))
            if not select.select([], [fd], [], timeout)[1]:
                _libc.close(fd)
                raise SPPError("connect() timed out")
            err = ctypes.c_int(0)
            sz = ctypes.c_int(4)
            _libc.getsockopt(fd, 1, 4, ctypes.byref(err), ctypes.byref(sz))  # SO_ERROR
            if err.value:
                _libc.close(fd)
                raise SPPError("connect() SO_ERROR=%d: %s" %
                               (err.value, _libc.strerror(err.value).decode()))
        self.fd = fd
        return self

    @property
    def fileno(self):
        return self.fd

    def send(self, data):
        os.write(self.fd, data)

    def recv_some(self, timeout=0.2):
        """Return whatever bytes are available now, or b'' after `timeout`."""
        r, _, _ = select.select([self.fd], [], [], timeout)
        if not r:
            return b""
        return os.read(self.fd, 4096)

    def read_until(self, marker=b">", timeout=8.0):
        """Read the ELM prompt-terminated response (or timeout)."""
        out = b""
        deadline = time.time() + timeout
        while time.time() < deadline:
            chunk = self.recv_some(0.2)
            if not chunk:
                continue
            out += chunk
            if marker in out:
                break
        return out

    def exchange(self, data, timeout=8.0):
        """Write one command and read its prompt-terminated response."""
        self.send(data)
        return self.read_until(timeout=timeout)

    def close(self):
        if self.fd >= 0:
            _libc.close(self.fd)
            self.fd = -1

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


def _pump(src, dst):
    """Copy bytes src -> dst until src closes.

    Retries on EIO/EAGAIN: a pty master read returns EIO while no slave has the
    device open yet (the caller opens the slave path only after open_spp
    returns), so the pump must survive that window rather than exit.
    """
    while True:
        try:
            r, _, _ = select.select([src], [], [], 1.0)
            if not r:
                continue
            data = os.read(src, 4096)
            if not data:
                return  # real EOF: source closed
            os.write(dst, data)
        except BlockingIOError:
            continue
        except OSError as e:
            if e.errno in (5, 11):  # EIO (no slave yet) / EAGAIN
                time.sleep(0.05)
                continue
            return


def open_spp(mac, channel):
    """Connect to `mac` and bridge the RFCOMM socket to a new pty.

    Returns the pty slave path (e.g. /dev/pts/5) that python-OBD can open as a
    serial port. Background threads pump data in both directions. The pty path
    makes python-OBD skip autobaud (which is meaningless over a socket) via its
    /dev/pts special-case.
    """
    s = SPP(mac, channel)
    master, slave = os.openpty()
    slave_path = os.ttyname(slave)
    os.close(slave)  # the reader opens it themselves
    # Echo happens on the slave side and is harmless: python-OBD (and any raw
    # reader) already expects/handles the ELM's own echo during init. Do NOT
    # fiddle with termios on the master fd — that can wedge the pty data path.
    threading.Thread(target=_pump, args=(master, s.fd), daemon=True).start()  # pty -> adapter
    threading.Thread(target=_pump, args=(s.fd, master), daemon=True).start()  # adapter -> pty
    # keep the SPP fd alive if the caller drops the SPP object; attach to a holder
    _live_links[id(slave_path)] = (s, master)
    return slave_path


# Keep pump threads + sockets referenced so they aren't garbage-collected
# while a bridged pty is in use. Entries are small and persist for the process.
_live_links = {}
