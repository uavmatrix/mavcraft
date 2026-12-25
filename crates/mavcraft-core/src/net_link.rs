//! The MAVLink transport over UDP and TCP.
//!
//! Ours and not the mavlink crate's, whose connections don't tell which bytes
//! they skipped (see [`crate::frame_reader`]).

use std::io::{ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpStream, UdpSocket};
use std::sync::{Arc, Mutex};

use mavlink::consts::DEFAULT_READ_BUFFER_CAPACITY;
use mavlink::error::{MessageReadError, MessageWriteError};
use mavlink::MAVLinkMessageRaw;

use crate::frame_reader::{raw_bytes, FrameReader};

/// Who a listening UDP socket heard from last.
type LastHeard = Arc<Mutex<Option<SocketAddr>>>;

pub(crate) struct NetLink {
    reader: Mutex<FrameReader<Input>>,
    writer: Mutex<Output>,
}

enum Input {
    Tcp(TcpStream),
    Udp(UdpSocket, Option<LastHeard>),
}

enum Output {
    Tcp(TcpStream),
    /// A connected socket.
    Udp(UdpSocket),
    UdpTo(UdpSocket, SocketAddr),
    /// Whoever spoke last; nobody until then.
    UdpReply(UdpSocket, LastHeard),
}

impl Read for Input {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Input::Tcp(s) => s.read(buf),
            Input::Udp(s, last) => {
                let (n, from) = s.recv_from(buf)?;
                if let Some(last) = last {
                    *last.lock().unwrap() = Some(from);
                }
                Ok(n)
            }
        }
    }
}

// The sockets keep the read timeout the caller gave them.
impl NetLink {
    pub(crate) fn tcp(stream: TcpStream) -> std::io::Result<Self> {
        Ok(Self::new(
            Input::Tcp(stream.try_clone()?),
            Output::Tcp(stream),
        ))
    }

    /// Listen, and answer whoever spoke last.
    pub(crate) fn udp_in(socket: UdpSocket) -> std::io::Result<Self> {
        let last = LastHeard::default();
        Ok(Self::new(
            Input::Udp(socket.try_clone()?, Some(last.clone())),
            Output::UdpReply(socket, last),
        ))
    }

    pub(crate) fn udp_out(socket: UdpSocket, to: SocketAddr) -> std::io::Result<Self> {
        Ok(Self::new(
            Input::Udp(socket.try_clone()?, None),
            Output::UdpTo(socket, to),
        ))
    }

    /// A socket that is connected to the other end.
    pub(crate) fn udp_connected(socket: UdpSocket) -> std::io::Result<Self> {
        Ok(Self::new(
            Input::Udp(socket.try_clone()?, None),
            Output::Udp(socket),
        ))
    }

    fn new(input: Input, output: Output) -> Self {
        Self {
            reader: Mutex::new(FrameReader::new(DEFAULT_READ_BUFFER_CAPACITY, input)),
            writer: Mutex::new(output),
        }
    }

    /// The next frame; see [`FrameReader::next`] for `unread`.
    pub(crate) fn recv_raw(
        &self,
        unread: &mut Vec<MAVLinkMessageRaw>,
    ) -> Result<MAVLinkMessageRaw, MessageReadError> {
        self.reader.lock().unwrap().next(unread)
    }

    /// Returns the bytes written: none while there is nobody to answer yet.
    pub(crate) fn send_raw(&self, raw: &MAVLinkMessageRaw) -> Result<usize, MessageWriteError> {
        let bytes = raw_bytes(raw);
        let sent = match &mut *self.writer.lock().unwrap() {
            Output::Tcp(s) => s.write_all(bytes).map(|()| bytes.len()),
            Output::Udp(s) => s.send(bytes),
            Output::UdpTo(s, to) => s.send_to(bytes, *to),
            Output::UdpReply(s, last) => {
                let Some(to) = *last.lock().unwrap() else {
                    return Ok(0);
                };
                s.send_to(bytes, to)
            }
        }
        .map_err(MessageWriteError::Io)?;
        if sent < bytes.len() {
            return Err(MessageWriteError::Io(ErrorKind::WriteZero.into()));
        }
        Ok(sent)
    }
}
