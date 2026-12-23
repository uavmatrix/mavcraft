"""A USB/IP server with one device: a CDC ACM serial port that sends a
MAVLink heartbeat every 50 ms. Test only."""
import os, socket, struct, sys, threading, time

VID, PID = 0x1209, 0x5740
HERE = os.path.dirname(os.path.abspath(__file__))
SILENT = os.path.join(HERE, "silent")  # exists: the device says nothing
STATS = os.path.join(HERE, "stats.txt")

DEV = bytes([18, 1, 0, 2, 2, 0, 0, 64]) + struct.pack("<HHH", VID, PID, 0x0200) + bytes([1, 2, 3, 1])
CFG_BODY = bytes(
    [9, 4, 0, 0, 1, 2, 2, 1, 0,
     5, 0x24, 0, 0x10, 1,
     5, 0x24, 1, 0, 1,
     4, 0x24, 2, 2,
     5, 0x24, 6, 0, 1,
     7, 5, 0x82, 3, 8, 0, 255,
     9, 4, 1, 0, 2, 10, 0, 0, 0,
     7, 5, 0x01, 2, 64, 0, 0,
     7, 5, 0x81, 2, 64, 0, 0])
CFG = bytes([9, 2]) + struct.pack("<H", 9 + len(CFG_BODY)) + bytes([2, 1, 0, 0xC0, 50]) + CFG_BODY
STR = {1: "Test", 2: "Fake flight controller", 3: "FAKE0001"}


def crc(data):
    c = 0xFFFF
    for b in data:
        t = (b ^ c) & 0xFF
        t = (t ^ (t << 4)) & 0xFF
        c = (c >> 8) ^ (t << 8) ^ (t << 3) ^ (t >> 4)
    return c & 0xFFFF


def heartbeat(seq):
    p = struct.pack("<IBBBBB", 0, 2, 3, 1, 3, 3)
    h = bytes([len(p), 0, 0, seq & 255, 1, 1, 0, 0, 0])
    return b"\xFD" + h + p + struct.pack("<H", crc(h + p + b"\x32"))


def string(i):
    if i == 0:
        return bytes([4, 3, 9, 4])
    s = STR.get(i)
    if s is None:
        return None
    b = s.encode("utf-16le")
    return bytes([len(b) + 2, 3]) + b


def rx(s, n):
    b = b""
    while len(b) < n:
        d = s.recv(n - len(b))
        if not d:
            raise EOFError
        b += d
    return b


def devinfo():
    return (b"/fake/1-1".ljust(256, b"\0") + b"1-1".ljust(32, b"\0")
            + struct.pack(">III", 1, 2, 2) + struct.pack(">HHH", VID, PID, 0x0200)
            + bytes([2, 0, 0, 1, 1, 2]))


class Session:
    def __init__(self, s):
        self.s, self.lock, self.pending, self.coding = s, threading.Lock(), [], struct.pack("<IBBB", 57600, 0, 0, 8)
        self.out, self.alive = 0, True

    def ret(self, seq, status, data=b"", actual=None):
        n = len(data) if actual is None else actual
        with self.lock:
            self.s.sendall(struct.pack(">IIIIIiiiii8x", 3, seq, 0, 0, 0, status, n, 0, 0, 0) + data)

    def feed(self):
        n = 0
        while self.alive:
            time.sleep(0.05)
            if os.path.exists(SILENT):
                continue
            with self.lock:
                seq = self.pending.pop(0) if self.pending else None
            if seq is not None:
                try:
                    self.ret(seq, 0, heartbeat(n))
                except OSError:
                    return
                n += 1

    def control(self, setup, data):
        t, r, v, i, ln = struct.unpack("<BBHHH", setup)
        if r == 6 and t == 0x80:
            kind, idx = v >> 8, v & 255
            d = {1: DEV, 2: CFG}.get(kind) if kind != 3 else string(idx)
            return None if d is None else d[:ln]
        if t == 0x80 and r == 0:
            return b"\0\0"[:ln]
        if t == 0x80 and r == 8:
            return b"\1"
        if t == 0x81 and r == 10:
            return b"\0"
        if t == 0xA1 and r == 0x21:
            return self.coding[:ln]
        if t == 0x21:
            print("class request %02x value %04x data %s" % (r, v, data.hex()), flush=True)
            if r == 0x20:
                self.coding = data
            return b""
        return b"" if not t & 0x80 else None

    def run(self):
        threading.Thread(target=self.feed, daemon=True).start()
        while True:
            h = rx(self.s, 48)
            cmd, seq, _, direction, ep = struct.unpack(">IIIII", h[:20])
            if cmd == 2:
                (un,) = struct.unpack(">I", h[20:24])
                with self.lock:
                    hit = un in self.pending or un in getattr(self, "intr", [])
                    if un in self.pending:
                        self.pending.remove(un)
                    elif hit:
                        self.intr.remove(un)
                    self.s.sendall(struct.pack(">IIIIIi24x", 4, seq, 0, 0, 0, -104 if hit else 0))
                continue
            _, ln, _, _, _ = struct.unpack(">Iiiii", h[20:40])
            setup = h[40:48]
            data = rx(self.s, ln) if direction == 0 and ln > 0 else b""
            if ep == 0:
                r = self.control(setup, data)
                if r is None:
                    self.ret(seq, -32)
                elif setup[0] & 0x80:
                    self.ret(seq, 0, r)
                else:
                    self.ret(seq, 0, b"", len(data))
            elif ep == 1 and direction == 1:
                with self.lock:
                    self.pending.append(seq)
            elif ep == 1:
                self.out += len(data)
                with open(STATS, "w") as f:
                    f.write(str(self.out))
                self.ret(seq, 0, b"", len(data))
            else:
                with self.lock:
                    self.__dict__.setdefault("intr", []).append(seq)


def serve(s):
    s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    ses = None
    try:
        ver, code, _ = struct.unpack(">HHI", rx(s, 8))
        if code == 0x8005:
            s.sendall(struct.pack(">HHII", 0x111, 5, 0, 1) + devinfo() + bytes([2, 2, 1, 0, 10, 0, 0, 0]))
        elif code == 0x8003:
            rx(s, 32)
            s.sendall(struct.pack(">HHI", 0x111, 3, 0) + devinfo())
            print("attached", flush=True)
            ses = Session(s)
            ses.run()
    except (EOFError, OSError) as e:
        print("gone:", repr(e), flush=True)
    finally:
        if ses:
            ses.alive = False
        s.close()


if __name__ == "__main__":
    l = socket.socket()
    l.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    l.bind(("127.0.0.1", 3240))
    l.listen(5)
    print("listening", flush=True)
    while True:
        c, _ = l.accept()
        threading.Thread(target=serve, args=(c,), daemon=True).start()
