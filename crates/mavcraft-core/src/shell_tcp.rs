//! A local TCP port onto a serial passthrough, so a desktop tool (u-center
//! for a u-blox GPS, a radio's configurator) can talk to a device behind the
//! autopilot as if it were plugged in by USB.
//!
//! The port listens on 127.0.0.1 only. The passthrough opens when a client
//! connects and closes when it disconnects, so the autopilot keeps its GPS
//! the rest of the time. One client at a time; the same rules as the shell
//! apply (refused while armed, closed when the vehicle arms or goes quiet).

use std::io::{ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use serde::Serialize;

use crate::gcs::Gcs;
use crate::shell::{Device, Session, ShellEvent, ShellSink};
use crate::Error;

/// What the bridge is doing, for the Shell page.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct BridgeStatus {
    pub running: bool,
    /// `127.0.0.1:port` it listens on.
    pub listen: String,
    pub device: Option<Device>,
    /// The connected client's address.
    pub client: Option<String>,
    /// Bytes from the client to the device, and back.
    pub to_device: u64,
    pub from_device: u64,
    /// Why the last passthrough ended (a shell close reason) or failed to open.
    pub last_end: Option<String>,
}

/// The running bridge; stops on drop.
pub struct TcpBridge {
    stop: Arc<AtomicBool>,
    status: Arc<Mutex<BridgeStatus>>,
    thread: Option<JoinHandle<()>>,
}

impl TcpBridge {
    /// Listen on 127.0.0.1:`port` (0 picks one) for a client of `device`.
    /// `baud` 0 keeps the port's rate.
    pub fn start(gcs: Gcs, device: Device, baud: u32, port: u16) -> Result<Self, Error> {
        if !device.is_port() {
            return Err(Error::NotForVehicle("the shell over TCP".into()));
        }
        // Bound to the vehicle it was started for: a client that connects
        // after the user switched vehicles is turned away, not sent to the
        // other vehicle's port.
        let vehicle = gcs.require_vehicle()?;
        let listener = TcpListener::bind(("127.0.0.1", port))
            .map_err(|e| Error::Open(format!("127.0.0.1:{port}"), e.to_string()))?;
        listener
            .set_nonblocking(true)
            .map_err(|e| Error::Io(e.to_string()))?;
        let addr = listener
            .local_addr()
            .map_err(|e| Error::Io(e.to_string()))?;
        let stop = Arc::new(AtomicBool::new(false));
        let status = Arc::new(Mutex::new(BridgeStatus {
            running: true,
            listen: addr.to_string(),
            device: Some(device),
            ..Default::default()
        }));
        let (sp, st) = (stop.clone(), status.clone());
        let thread = thread::Builder::new()
            .name("shell-tcp".into())
            .spawn(move || {
                while !sp.load(Ordering::SeqCst) {
                    match listener.accept() {
                        Ok((client, peer)) => {
                            if gcs.target() == vehicle {
                                serve(&gcs, device, baud, client, peer, &sp, &st)
                            } else {
                                st.lock().unwrap().last_end = Some("vehicle".into());
                            }
                        }
                        Err(e) if e.kind() == ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(50))
                        }
                        Err(_) => thread::sleep(Duration::from_millis(200)),
                    }
                }
                st.lock().unwrap().running = false;
            })
            .map_err(|e| Error::Io(e.to_string()))?;
        Ok(Self {
            stop,
            status,
            thread: Some(thread),
        })
    }

    pub fn status(&self) -> BridgeStatus {
        self.status.lock().unwrap().clone()
    }

    pub fn addr(&self) -> Option<SocketAddr> {
        self.status.lock().unwrap().listen.parse().ok()
    }
}

impl Drop for TcpBridge {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

/// One client: open the passthrough, pump bytes both ways until either side ends.
fn serve(
    gcs: &Gcs,
    device: Device,
    baud: u32,
    mut client: TcpStream,
    peer: SocketAddr,
    stop: &AtomicBool,
    st: &Mutex<BridgeStatus>,
) {
    let _ = client.set_nodelay(true);
    // Both directions time out, so a client that stops reading can't hold
    // the pump past a Stop.
    if client
        .set_read_timeout(Some(Duration::from_millis(20)))
        .and_then(|_| client.set_write_timeout(Some(Duration::from_millis(100))))
        .is_err()
    {
        st.lock().unwrap().last_end = Some("client".into());
        return;
    }
    let (tx, rx) = channel::<ShellEvent>();
    let tx = Mutex::new(tx);
    let sink: ShellSink = Arc::new(move |_, e| {
        let _ = tx.lock().unwrap().send(e);
    });
    let session: Session = match gcs.shell_open(device, baud, sink) {
        Ok(s) => s,
        Err(e) => {
            st.lock().unwrap().last_end = Some(e.to_string());
            return; // dropping the stream closes it
        }
    };
    {
        let mut s = st.lock().unwrap();
        s.client = Some(peer.to_string());
        s.last_end = None;
    }
    let end = pump(&session, &mut client, &rx, stop, st);
    drop(session);
    let mut s = st.lock().unwrap();
    s.client = None;
    s.last_end = Some(end);
}

fn pump(
    session: &Session,
    client: &mut TcpStream,
    rx: &Receiver<ShellEvent>,
    stop: &AtomicBool,
    st: &Mutex<BridgeStatus>,
) -> String {
    let mut buf = [0u8; 1024];
    loop {
        if stop.load(Ordering::SeqCst) {
            return "closed".into();
        }
        match client.read(&mut buf) {
            Ok(0) => return "client".into(),
            Ok(n) => {
                if session.write(&buf[..n]).is_err() {
                    return "link".into();
                }
                st.lock().unwrap().to_device += n as u64;
            }
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
            Err(_) => return "client".into(),
        }
        while let Ok(ev) = rx.try_recv() {
            match ev {
                ShellEvent::Data { data } => {
                    if let Err(end) = send(client, &data, stop) {
                        return end;
                    }
                    st.lock().unwrap().from_device += data.len() as u64;
                }
                ShellEvent::Closed { reason } => return reason.into(),
            }
        }
    }
}

/// Write all of `data`, giving up when the bridge is stopped while the
/// client isn't reading.
fn send(client: &mut TcpStream, mut data: &[u8], stop: &AtomicBool) -> Result<(), String> {
    while !data.is_empty() {
        if stop.load(Ordering::SeqCst) {
            return Err("closed".into());
        }
        match client.write(data) {
            Ok(0) => return Err("client".into()),
            Ok(n) => data = &data[n..],
            Err(e)
                if matches!(
                    e.kind(),
                    ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted
                ) => {}
            Err(_) => return Err("client".into()),
        }
    }
    Ok(())
}
