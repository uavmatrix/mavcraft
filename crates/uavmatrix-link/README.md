# uavmatrix-link

The ground-station side of the UAVmatrix direct link: connect a ground control
station to a drone running UAVcast-Pro over the internet (4G/5G, Starlink, any
NAT) with no port forwarding or VPN. Used by the MavCraft ground station and Fleet Connect.

Licensed under either of MIT or Apache-2.0, at your option. The rest of
MavCraft is GPL-3.0-or-later; this crate is permissive because the protocol is
shared with UAVcast-Pro and Fleet Connect. The drone side ships with
UAVcast-Pro.

## How it works

The link runs on [iroh](https://iroh.computer): QUIC with NAT hole punching,
falling back to a relay when no direct path can be found. Both ends hold an
ed25519 key; the public key, written as 64 lowercase hex characters, is the
**Connect ID**. The drone shows its Connect ID in UAVcast-Pro; the ground
station dials it. Traffic is end-to-end encrypted to that key, so the relay
only sees ciphertext.

- ALPN: `uavmatrix/link/0`
- Relay: `https://rs.srv1.uavmatrix.com` by default, or `UAVCAST_LINK_RELAY`.
  Both ends use the same relay; there is no public address lookup.
- Keepalive 3 s, idle timeout 15 s. The ground side reconnects every 2 s
  (10 s while the drone's owner has blocked it).

### Datagrams

Unreliable QUIC datagrams, so a lost video packet never holds up telemetry.
Byte 0 is the channel, the rest is the payload.

| Channel | Direction | Payload |
|---|---|---|
| `0x00` | both | MAVLink bytes, as from a UDP endpoint |
| `0x01 + N` | drone to GCS | RTP of camera N (0-based) |
| `0x21 + N` | drone to GCS | Sound of camera N (0-based): RTP, Opus (payload type 97) or AAC (payload type 98, RFC 3640, 48 kHz stereo). Sent only with video access. The ground delivers it to camera N's video port + 2, from the socket the video comes from |
| `0x7b` | drone to GCS | Brand: the drone software's brand ("UAVcast", "Acme"), UTF-8, every 5 s, only once approved |
| `0x7c` | GCS to drone | Stamped MAVLink: a stamp (u32 LE, ms since the ground's connection started, wrapping), then MAVLink bytes. Sent instead of `0x00` once the drone announces `CAP_STAMPED`, for the rest of that connection |
| `0x7d` | both | Hello: GCS to drone, this device's name, UTF-8, every 5 s. Drone to GCS, the board name ("DF1"), only once approved |
| `0x7e` | drone to GCS | Control, 8 bytes: access (0 pending, 1 granted, 2 denied), view only (0/1), dashboard shared (0/1), the approval code (u32 LE, zero unless pending; shown as its value mod 1 000 000, six digits), flags (bit 0 `CAP_STAMPED`: the drone accepts `0x7c`; unknown bits are ignored) |

Late commands are dropped twice over. The ground drops what the GCS sends
while nothing has come from the drone for 1.5 s. The drone drops a stamped
command whose offset (drone ms since it accepted the connection, minus the
stamp, as a wrapping i32) is more than 1.5 s above the smallest offset of the
last 15 to 30 s: it waited in a stalled path or a relay backlog. Stamped
packets otherwise get the same access checks and view-only filter as `0x00`.

A payload too large for one datagram is fragmented: the channel byte gets
`0x80` set, then a packet id (u16 LE), then the fragment index with `0x80` set
on the last fragment, then the data. Fragments arrive in order; a packet with
a missing fragment is dropped.

### Approval

A new ground station is **pending** until the drone's owner approves it in
UAVcast-Pro. Nothing but control messages flow until then. While pending, the
ground station shows a six-digit **approval code** that UAVcast shows next to
the request; the owner approves only the request with the same code, since a
device name is chosen by the device and proves nothing. The owner can
block a device, turn its telemetry or video off, or make it **view only**: the
drone then drops everything it sends except reads (heartbeat, parameter and
mission reads, stream requests).

### Web dashboard

The ground side opens a reliable bidirectional stream per TCP connection:
first byte `0x01`, then the drone port (u16 BE), then the raw TCP bytes. Only
the UAVcast web interface (port 80) is reachable, and only for approved,
non-view-only devices; it serves its API and camera pages on the same origin.

On the ground, each drone gets one listener on a loopback port of its own, so
every drone is a separate origin. The first request on each connection is
checked before anything is sent: its `Host` must be that listener's address
and its `Origin`, if present, the same. Anything else (another web page in the
same browser, DNS rebinding) gets `403` and never reaches the drone. The URL is
reported in `LinkStatus::dashboard_url`.
