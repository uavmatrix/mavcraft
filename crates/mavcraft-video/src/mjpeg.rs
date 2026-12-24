//! MJPEG over HTTP: a `multipart/x-mixed-replace` reply with one JPEG per
//! part. An address that answers with a single picture is fetched again and
//! again. Read here rather than by an `<img>` in the UI, which can't tell a
//! frozen picture from a live one, and never opens a dropped stream again.

use std::time::Duration;

use tokio::sync::mpsc;
use tokio::time::Instant;

use crate::{VideoError, VideoEvent};

/// The codec name the UI gets for these frames: each one is a whole JPEG.
pub const CODEC: &str = "mjpeg";

/// The largest picture taken; anything longer isn't an MJPEG stream.
const MAX_PICTURE: usize = 32 << 20;
const MAX_HEADERS: usize = 64 << 10;
/// How often a single picture is fetched.
const SNAPSHOT_EVERY: Duration = Duration::from_secs(1);

pub(crate) async fn run(url: url::Url, tx: mpsc::Sender<VideoEvent>) -> Result<(), VideoError> {
    // Without the URL: it can hold the camera's password, and this goes to the log.
    let src = |e: reqwest::Error| VideoError::Source(chain(&e.without_url()));
    let status = |code| VideoEvent::Status { code, detail: None };
    let _ = tx.send(status("video.connecting")).await;
    let tls = crate::tls::config(&[])
        .await
        .map_err(|e| VideoError::Source(e.to_string()))?;
    let client = reqwest::Client::builder()
        .tls_backend_preconfigured(tls)
        .user_agent("mavcraft")
        .connect_timeout(Duration::from_secs(8))
        .build()
        .map_err(src)?;
    let start = Instant::now();
    let mut configured = false;
    loop {
        let mut res = client
            .get(url.clone())
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(src)?;
        let kind = res
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .to_string();
        let mut parts = match boundary(&kind) {
            Some(b) => Some(Parts::new(&b)),
            None if kind.to_ascii_lowercase().starts_with("image/") => None,
            None => {
                let kind = if kind.is_empty() { "?" } else { &kind };
                return Err(VideoError::Source(format!("not MJPEG: {kind}")));
            }
        };
        if !configured {
            configured = true;
            let config = VideoEvent::Config {
                codec: CODEC.into(),
                description: Vec::new(),
                width: 0,
                height: 0,
            };
            for ev in [config, status("video.playing")] {
                if tx.send(ev).await.is_err() {
                    return Ok(());
                }
            }
        }
        let frame = |data| VideoEvent::Frame {
            key: true,
            timestamp_us: start.elapsed().as_micros() as i64,
            data,
        };
        let mut picture = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(src)? {
            let Some(parts) = parts.as_mut() else {
                picture.extend_from_slice(&chunk);
                if picture.len() > MAX_PICTURE {
                    return Err(too_long());
                }
                continue;
            };
            parts.push(&chunk);
            while let Some(jpeg) = parts.next()? {
                if tx.send(frame(jpeg)).await.is_err() {
                    return Ok(());
                }
            }
        }
        if parts.is_some() {
            // The camera ended the stream: the caller opens it again.
            return Ok(());
        }
        if tx.send(frame(picture)).await.is_err() {
            return Ok(());
        }
        tokio::time::sleep(SNAPSHOT_EVERY).await;
    }
}

/// An error with what caused it: reqwest's own text only says "error sending request".
fn chain(e: &dyn std::error::Error) -> String {
    let mut out = e.to_string();
    let mut at = e.source();
    while let Some(s) = at {
        out = s.to_string();
        at = s.source();
    }
    out
}

fn too_long() -> VideoError {
    VideoError::Source("not MJPEG: a part never ends".into())
}

/// The boundary a multipart content type names, without the leading dashes
/// some cameras put there too.
fn boundary(kind: &str) -> Option<String> {
    let (mime, params) = kind.split_once(';')?;
    if !mime.trim().to_ascii_lowercase().starts_with("multipart/") {
        return None;
    }
    let b = params.split(';').find_map(|p| {
        let (k, v) = p.split_once('=')?;
        k.trim().eq_ignore_ascii_case("boundary").then_some(v)
    })?;
    let b = b.trim().trim_matches('"').trim_start_matches("--");
    (!b.is_empty()).then(|| b.to_string())
}

/// Takes the parts out of a multipart body as it arrives.
struct Parts {
    mark: Vec<u8>,
    buf: Vec<u8>,
    /// How far the end of a part without a length has been looked for.
    seen: usize,
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

impl Parts {
    fn new(boundary: &str) -> Self {
        Self {
            mark: format!("--{boundary}").into_bytes(),
            buf: Vec::new(),
            seen: 0,
        }
    }

    fn push(&mut self, data: &[u8]) {
        self.buf.extend_from_slice(data);
    }

    /// The mark that ends a part without a length, looked for from `from`. The
    /// same bytes can be in a picture, so it has to start a line (or follow the
    /// end of a JPEG, for cameras that leave the line break out) and end one.
    fn next_mark(&self, body: usize, from: usize) -> Option<usize> {
        let mut at = from;
        while let Some(i) = find(&self.buf[at..], &self.mark) {
            let mark = at + i;
            let before = &self.buf[body..mark];
            let starts = mark == body || before.ends_with(b"\n") || before.ends_with(b"\xff\xd9");
            // Not here yet: looked at again with the next bytes.
            let after = self
                .buf
                .get(mark + self.mark.len()..mark + self.mark.len() + 2)?;
            let ends = after == b"--" || matches!(after[0], b'\r' | b'\n' | b' ' | b'\t');
            if starts && ends {
                return Some(mark);
            }
            at = mark + 1;
        }
        None
    }

    /// The next whole part, if it has arrived.
    fn next(&mut self) -> Result<Option<Vec<u8>>, VideoError> {
        loop {
            let Some(at) = find(&self.buf, &self.mark) else {
                // Nothing of a part yet: keep what may be the start of its mark.
                let keep = self.buf.len().min(self.mark.len() - 1);
                self.buf.drain(..self.buf.len() - keep);
                return Ok(None);
            };
            if at > 0 {
                self.buf.drain(..at);
                self.seen = 0;
            }
            let Some(end) = find(&self.buf, b"\r\n\r\n") else {
                if self.buf.len() > MAX_HEADERS {
                    return Err(too_long());
                }
                return Ok(None);
            };
            let body = end + 4;
            let headers = String::from_utf8_lossy(&self.buf[..end]);
            let length = headers.lines().find_map(|l| {
                let (k, v) = l.split_once(':')?;
                k.trim()
                    .eq_ignore_ascii_case("content-length")
                    .then(|| v.trim().parse::<usize>().ok())?
            });
            let (stop, next) = match length {
                Some(n) if n > MAX_PICTURE => return Err(too_long()),
                Some(n) => (body + n, body + n),
                None => {
                    let from = self.seen.max(body);
                    match self.next_mark(body, from) {
                        Some(next) => {
                            let crlf = self.buf[body..next].ends_with(b"\r\n");
                            (next - if crlf { 2 } else { 0 }, next)
                        }
                        None => {
                            if self.buf.len() > MAX_PICTURE {
                                return Err(too_long());
                            }
                            self.seen = self.buf.len().saturating_sub(self.mark.len() + 1);
                            return Ok(None);
                        }
                    }
                }
            };
            if self.buf.len() < stop {
                return Ok(None);
            }
            let part = self.buf[body..stop].to_vec();
            self.buf.drain(..next);
            self.seen = 0;
            if !part.is_empty() {
                return Ok(Some(part));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn all(p: &mut Parts, body: &[u8], step: usize) -> Vec<Vec<u8>> {
        let mut out = Vec::new();
        for c in body.chunks(step) {
            p.push(c);
            while let Some(j) = p.next().unwrap() {
                out.push(j);
            }
        }
        out
    }

    #[test]
    fn reads_the_boundary() {
        let b = |k| boundary(k);
        let is = Some("frame".to_string());
        assert_eq!(b("multipart/x-mixed-replace; boundary=frame"), is);
        assert_eq!(b("Multipart/X-Mixed-Replace;boundary=\"--frame\""), is);
        assert_eq!(b("multipart/x-mixed-replace"), None);
        assert_eq!(b("text/html; boundary=frame"), None);
    }

    #[test]
    fn takes_parts_with_and_without_a_length() {
        // The first part's data holds the mark: its length counts.
        let body = b"hi\r\n--f\r\nContent-Type: image/jpeg\r\ncontent-length: 5\r\n\r\na--fb\r\n\
            --f\r\nContent-Type: image/jpeg\r\n\r\ncd\r\nef\r\n--f\r\n\r\nlast\r\n--f--";
        for step in [1, 3, 7, body.len()] {
            let got = all(&mut Parts::new("f"), body, step);
            let want = [&b"a--fb"[..], b"cd\r\nef", b"last"];
            assert_eq!(got, want, "in pieces of {step}");
        }
    }

    #[test]
    fn a_mark_inside_a_picture_does_not_end_it() {
        // In the middle of a line, and at the start of one but with more after it.
        let body = b"--f\r\n\r\na--fb\r\n--fx c--f--d\r\n--f\r\n\r\n\xff\xd8\xff\xd9--f\r\n\r\nlast\r\n--f--";
        for step in [1, 2, 3, 7, body.len()] {
            let got = all(&mut Parts::new("f"), body, step);
            let want = [&b"a--fb\r\n--fx c--f--d"[..], b"\xff\xd8\xff\xd9", b"last"];
            assert_eq!(got, want, "in pieces of {step}");
        }
    }

    #[test]
    fn gives_up_on_headers_and_pictures_that_never_end() {
        let mut p = Parts::new("f");
        p.push(b"--f\r\nContent-Length: 99999999999\r\n\r\n");
        assert!(p.next().is_err());
        let mut p = Parts::new("f");
        p.push(b"--f\r\n");
        p.push(&vec![b'x'; MAX_HEADERS]);
        assert!(p.next().is_err());
        // Noise before the first part isn't kept.
        let mut p = Parts::new("f");
        p.push(&vec![b'x'; 1 << 20]);
        assert!(p.next().unwrap().is_none());
        assert!(p.buf.len() < 3);
    }

    /// A camera that answers every request with `reply`, then closes or goes quiet.
    async fn camera(reply: &'static [u8], quiet: bool) -> String {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/video", l.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                tokio::spawn(async move {
                    let _ = s.read(&mut [0; 2048]).await;
                    let _ = s.write_all(reply).await;
                    if quiet {
                        std::future::pending::<()>().await;
                    }
                });
            }
        });
        url
    }

    async fn play(url: &str) -> (Result<(), VideoError>, Vec<VideoEvent>) {
        let (tx, mut rx) = mpsc::channel(8);
        let u = url.to_string();
        let task = tokio::spawn(async move { crate::run(&u, tx).await });
        let mut got = Vec::new();
        while let Some(ev) = rx.recv().await {
            got.push(ev);
        }
        (task.await.unwrap(), got)
    }

    const STREAM: &[u8] =
        b"HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary=f\r\n\r\n\
        --f\r\nContent-Length: 3\r\n\r\none\r\n--f\r\nContent-Length: 3\r\n\r\ntwo\r\n";

    fn frames(got: &[VideoEvent]) -> Vec<&[u8]> {
        got.iter()
            .filter_map(|e| match e {
                VideoEvent::Frame { data, .. } => Some(&data[..]),
                _ => None,
            })
            .collect()
    }

    #[tokio::test]
    async fn ends_when_the_camera_closes_the_stream() {
        let (res, got) = play(&camera(STREAM, false).await).await;
        assert!(res.is_ok(), "{res:?}");
        assert_eq!(frames(&got), [b"one", b"two"]);
        assert!(matches!(&got[1], VideoEvent::Config { codec, .. } if codec == CODEC));
    }

    #[tokio::test]
    async fn a_camera_gone_quiet_counts_as_stalled() {
        let (res, got) = play(&camera(STREAM, true).await).await;
        assert!(matches!(res, Err(VideoError::Stalled)), "{res:?}");
        assert_eq!(frames(&got).len(), 2);
    }

    #[tokio::test]
    async fn says_what_is_wrong_without_the_password() {
        let page = b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 0\r\n\r\n";
        let url = camera(page, false).await;
        let e = play(&url).await.0.unwrap_err().to_string();
        assert_eq!(e, "not MJPEG: text/html");
        let denied = b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n";
        let url = camera(denied, false).await.replace("//", "//me:secret@");
        let e = play(&url).await.0.unwrap_err().to_string();
        assert!(e.contains("401") && !e.contains("secret"), "{e}");
    }
}
