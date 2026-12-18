//! [`Port`] over a real serial port.

use std::io::{self, Read, Write};
use std::time::{Duration, Instant};

use super::Port;

pub struct SerialIo {
    port: Box<dyn serialport::SerialPort>,
    baud: u32,
    start: Instant,
}

impl SerialIo {
    pub fn open(name: &str, baud: u32) -> io::Result<Self> {
        let port = serialport::new(name, baud)
            .timeout(Duration::from_millis(100))
            .open()
            .map_err(io::Error::other)?;
        Ok(Self::from_port(port, baud))
    }

    /// Wrap a port opened elsewhere (the link doctor opens its own to tell
    /// why opening failed).
    pub fn from_port(port: Box<dyn serialport::SerialPort>, baud: u32) -> Self {
        SerialIo {
            port,
            baud,
            start: Instant::now(),
        }
    }
}

impl Port for SerialIo {
    fn write_all(&mut self, data: &[u8]) -> io::Result<()> {
        self.port.write_all(data)?;
        self.port.flush()
    }

    fn read(&mut self, buf: &mut [u8], timeout: Duration) -> io::Result<usize> {
        self.port
            .set_timeout(timeout.max(Duration::from_millis(1)))
            .map_err(io::Error::other)?;
        match self.port.read(buf) {
            Ok(n) => Ok(n),
            Err(e)
                if e.kind() == io::ErrorKind::TimedOut || e.kind() == io::ErrorKind::WouldBlock =>
            {
                Ok(0)
            }
            Err(e) => Err(e),
        }
    }

    fn set_baud(&mut self, baud: u32) -> io::Result<()> {
        self.port.set_baud_rate(baud).map_err(io::Error::other)?;
        self.baud = baud;
        Ok(())
    }

    fn baud(&self) -> u32 {
        self.baud
    }

    fn clear_input(&mut self) -> io::Result<()> {
        self.port
            .clear(serialport::ClearBuffer::Input)
            .map_err(io::Error::other)
    }

    fn sleep(&mut self, d: Duration) {
        std::thread::sleep(d);
    }

    fn now_ms(&self) -> u64 {
        self.start.elapsed().as_millis() as u64
    }
}
