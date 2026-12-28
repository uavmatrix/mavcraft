//! An RTSP server that only sends over UDP, as VLC's: it answers 461 when
//! asked to send over the RTSP connection.

use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, UdpSocket};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mavcraft_video::VideoEvent;

const SDP: &str = "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=-\r\nc=IN IP4 0.0.0.0\r\nt=0 0\r\n\
m=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\n\
a=fmtp:96 packetization-mode=1;profile-level-id=42C01E;sprop-parameter-sets=Z0LAHtkDxWhAAAADAEAAAAwDxYuS,aMuMsg==\r\n\
a=control:trackID=0\r\n";

/// Answers one player; true once it was asked to PLAY over UDP. Notes each
/// SETUP's transport in `setups`. Without `udp` it refuses UDP too.
fn serve(l: &TcpListener, udp: bool, setups: &Mutex<Vec<&'static str>>) -> bool {
    let (mut out, _) = l.accept().unwrap();
    let rtp = UdpSocket::bind("127.0.0.1:0").unwrap();
    let server = rtp.local_addr().unwrap().port();
    let mut client = None;
    let mut request = Vec::new();
    for line in BufReader::new(out.try_clone().unwrap()).lines() {
        let Ok(line) = line else { return false };
        if !line.is_empty() {
            request.push(line);
            continue;
        }
        let header = |name: &str| request.iter().find_map(|l| l.strip_prefix(name));
        let mut first = request[0].split(' ');
        let (method, url) = (first.next().unwrap(), first.next().unwrap());
        let cseq = header("CSeq: ").unwrap();
        let mut status = "200 OK";
        let (headers, body) = match method {
            "DESCRIBE" => (
                format!("Content-Base: {url}/\r\nContent-Type: application/sdp\r\n"),
                SDP,
            ),
            "SETUP" => {
                let ports = header("Transport: ").and_then(|t| t.split_once("client_port="));
                setups
                    .lock()
                    .unwrap()
                    .push(if ports.is_some() { "udp" } else { "tcp" });
                let ports = ports.filter(|_| udp);
                match ports.and_then(|(_, p)| p.split(['-', ';']).next()?.parse::<u16>().ok()) {
                    Some(p) => {
                        client = Some(p);
                        (
                            format!(
                                "Session: 1\r\nTransport: RTP/AVP/UDP;unicast;client_port={p}-{};server_port={server}-{}\r\n",
                                p + 1,
                                server + 1
                            ),
                            "",
                        )
                    }
                    None => {
                        status = "461 Unsupported transport";
                        (String::new(), "")
                    }
                }
            }
            _ => ("Session: 1\r\n".to_string(), ""),
        };
        write!(
            out,
            "RTSP/1.0 {status}\r\nCSeq: {cseq}\r\n{headers}Content-Length: {}\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
        if method == "PLAY" {
            break;
        }
        request.clear();
    }
    let Some(client) = client else { return false };
    // One keyframe slice per packet, every 20 ms.
    for seq in 0..250u16 {
        let mut p = vec![0x80, 0x80 | 96];
        p.extend(seq.to_be_bytes());
        p.extend((u32::from(seq) * 1800).to_be_bytes());
        p.extend(7u32.to_be_bytes());
        p.extend([0x65, 0x88, 0x84, 0x00, 0x10]);
        let _ = rtp.send_to(&p, ("127.0.0.1", client));
        std::thread::sleep(Duration::from_millis(20));
    }
    true
}

#[tokio::test]
async fn plays_over_udp_when_the_server_refuses_tcp() {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("rtsp://{}/cam", l.local_addr().unwrap());
    let setups = Arc::new(Mutex::new(Vec::new()));
    let seen_setups = setups.clone();
    std::thread::spawn(move || while !serve(&l, true, &seen_setups) {});
    let (tx, mut rx) = tokio::sync::mpsc::channel(64);
    let pick = tokio::sync::watch::channel(None).1;
    let player = tokio::spawn(async move { mavcraft_video::run_with(&url, tx, pick).await });
    let seen = tokio::time::timeout(Duration::from_secs(8), async {
        while let Some(ev) = rx.recv().await {
            if matches!(ev, VideoEvent::Frame { key: true, .. }) {
                return true;
            }
        }
        false
    })
    .await;
    if seen != Ok(true) {
        player.abort();
        panic!("no video: {:?}", player.await);
    }
    assert_eq!(*setups.lock().unwrap(), ["tcp", "udp"]);
}

#[tokio::test]
async fn ends_with_the_refusal_when_udp_is_refused_too() {
    for (fragment, asked) in [("", vec!["tcp", "udp"]), ("#udp", vec!["udp"])] {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("rtsp://{}/cam{fragment}", l.local_addr().unwrap());
        let setups = Arc::new(Mutex::new(Vec::new()));
        let seen_setups = setups.clone();
        std::thread::spawn(move || while !serve(&l, false, &seen_setups) {});
        let (tx, mut rx) = tokio::sync::mpsc::channel(64);
        tokio::spawn(async move { while rx.recv().await.is_some() {} });
        let pick = tokio::sync::watch::channel(None).1;
        let r = tokio::time::timeout(
            Duration::from_secs(8),
            mavcraft_video::run_with(&url, tx, pick),
        )
        .await
        .expect("ends");
        assert!(r.unwrap_err().to_string().contains("461"), "{fragment}");
        assert_eq!(*setups.lock().unwrap(), asked);
    }
}
