//! The MAVLink transport over a serial port (USB, telemetry radio).
//!
//! Ours and not the mavlink crate's: that one tries again on any error but an
//! end of file inside one read call. A read then never returned from a port
//! that was unplugged (so it was never opened again), nor from one that stays
//! silent or only receives garbage (a wrong baud rate): the reader of a closed
//! link ran on and kept the port.

use std::io::{ErrorKind, Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mavlink::dialects::ardupilotmega::MavMessage;
use mavlink::error::{MessageReadError, MessageWriteError};
use mavlink::{MAVLinkMessageRaw, MavlinkReader};
use serialport::SerialPort;

pub(crate) struct SerialLink {
    // Two handles of one port, to read and write at the same time.
    // `None` once closed.
    reader: Mutex<Option<MavlinkReader<Input>>>,
    writer: Mutex<Option<Box<dyn SerialPort>>>,
    stop: Arc<AtomicBool>,
}

/// The port's incoming bytes, until the link closes.
struct Input {
    port: Box<dyn SerialPort>,
    stop: Arc<AtomicBool>,
}

impl Read for Input {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        // Checked between reads: garbage never becomes a frame, and without a
        // frame the caller doesn't get to look at its own stop flag.
        if self.stop.load(Ordering::SeqCst) {
            return Err(ErrorKind::ConnectionAborted.into());
        }
        self.port.read(buf)
    }
}

impl SerialLink {
    pub(crate) fn open(port: &str, baud: u32, timeout: Duration) -> std::io::Result<Self> {
        let port = serialport::new(port, baud)
            .data_bits(serialport::DataBits::Eight)
            .parity(serialport::Parity::None)
            .stop_bits(serialport::StopBits::One)
            .flow_control(serialport::FlowControl::None)
            .timeout(timeout)
            .open()?;
        let writer = port.try_clone()?;
        let stop = Arc::new(AtomicBool::new(false));
        let input = Input {
            port,
            stop: stop.clone(),
        };
        let buffer = (baud / 100).clamp(1024, 8192) as usize;
        Ok(Self {
            reader: Mutex::new(Some(MavlinkReader::with_capacity(buffer, input))),
            writer: Mutex::new(Some(writer)),
            stop,
        })
    }

    /// Set to get a waiting `recv_raw` to return.
    pub(crate) fn stop_flag(&self) -> Arc<AtomicBool> {
        self.stop.clone()
    }

    pub(crate) fn recv_raw(&self) -> Result<MAVLinkMessageRaw, MessageReadError> {
        match self.reader.lock().unwrap().as_mut() {
            Some(r) => r.read_any_raw_message::<MavMessage>(),
            None => Err(MessageReadError::Io(ErrorKind::NotConnected.into())),
        }
    }

    pub(crate) fn send_raw(&self, raw: &MAVLinkMessageRaw) -> Result<usize, MessageWriteError> {
        match self.writer.lock().unwrap().as_mut() {
            Some(w) => {
                let bytes = match raw {
                    MAVLinkMessageRaw::V1(m) => m.raw_bytes(),
                    MAVLinkMessageRaw::V2(m) => m.raw_bytes(),
                };
                w.write_all(bytes).map_err(MessageWriteError::Io)?;
                Ok(bytes.len())
            }
            None => Err(MessageWriteError::Io(ErrorKind::NotConnected.into())),
        }
    }

    /// Let go of the port, also while others still hold this link: Linux
    /// gives a cable that is plugged in again another name, and Windows
    /// refuses to open the port, for as long as the old one is held.
    pub(crate) fn close(&self) {
        self.stop.store(true, Ordering::SeqCst);
        *self.reader.lock().unwrap() = None;
        *self.writer.lock().unwrap() = None;
    }
}
