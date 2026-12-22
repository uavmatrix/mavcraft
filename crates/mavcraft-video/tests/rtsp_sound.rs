//! Sound over RTSP from a server whose PLAY answer has no `rtptime`, as
//! MediaMTX's often is.

use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::time::Duration;

use mavcraft_video::VideoEvent;

const SDP: &str = "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n\
m=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\n\
a=fmtp:96 packetization-mode=1;profile-level-id=42C01E;sprop-parameter-sets=Z0LAHtkDxWhAAAADAEAAAAwDxYuS,aMuMsg==\r\n\
a=control:trackID=0\r\n\
m=audio 0 RTP/AVP 97\r\na=rtpmap:97 mpeg4-generic/48000/2\r\n\
a=fmtp:97 streamtype=5;profile-level-id=1;mode=AAC-hbr;sizelength=13;indexlength=3;indexdeltalength=3;config=1190\r\n\
a=control:trackID=1\r\n";

/// Answers one player, then sends an AAC frame every 20 ms.
fn serve(l: TcpListener) {
    let (mut out, _) = l.accept().unwrap();
    let mut lines = BufReader::new(out.try_clone().unwrap()).lines();
    let mut request = Vec::new();
    while let Some(Ok(line)) = lines.next() {
        if !line.is_empty() {
            request.push(line);
            continue;
        }
        let mut first = request[0].split(' ');
        let (method, url) = (first.next().unwrap(), first.next().unwrap());
        let cseq = request
            .iter()
            .find_map(|l| l.strip_prefix("CSeq: "))
            .unwrap();
        let track = u8::from(url.ends_with("trackID=1"));
        let (headers, body) = match method {
            "DESCRIBE" => (
                format!("Content-Base: {url}/\r\nContent-Type: application/sdp\r\n"),
                SDP,
            ),
            "SETUP" => (
                format!(
                    "Session: 1\r\nTransport: RTP/AVP/TCP;unicast;interleaved={}-{}\r\n",
                    track * 2,
                    track * 2 + 1
                ),
                "",
            ),
            _ => ("Session: 1\r\n".to_string(), ""),
        };
        write!(
            out,
            "RTSP/1.0 200 OK\r\nCSeq: {cseq}\r\n{headers}Content-Length: {}\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
        if method == "PLAY" {
            break;
        }
        request.clear();
    }
    for seq in 0..500u16 {
        let frame = [0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c];
        let mut p = vec![0x80, 0x80 | 97];
        p.extend(seq.to_be_bytes());
        p.extend((u32::from(seq) * 1024).to_be_bytes());
        p.extend(7u32.to_be_bytes());
        p.extend([0x00, 0x10, 0x00, (frame.len() as u8) << 3]);
        p.extend(frame);
        let mut packet = vec![b'$', 2, 0, p.len() as u8];
        packet.extend(p);
        if out.write_all(&packet).is_err() {
            return;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[tokio::test]
async fn sound_plays_without_rtptime() {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("rtsp://{}/camera", l.local_addr().unwrap());
    std::thread::spawn(move || serve(l));
    let (tx, mut rx) = tokio::sync::mpsc::channel(64);
    let (_on, sound) = tokio::sync::watch::channel(true);
    let pick = tokio::sync::watch::channel(None).1;
    let player =
        tokio::spawn(async move { mavcraft_video::run_audio(&url, tx, pick, sound).await });
    let mut codec = None;
    let heard = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(ev) = rx.recv().await {
            match ev {
                VideoEvent::AudioConfig { codec: c, .. } => codec = Some(c),
                VideoEvent::Audio { .. } => return true,
                _ => {}
            }
        }
        false
    })
    .await;
    if heard != Ok(true) {
        player.abort();
        panic!("no sound: {:?}", player.await);
    }
    assert_eq!(codec.as_deref(), Some("mp4a.40.2"));
}
