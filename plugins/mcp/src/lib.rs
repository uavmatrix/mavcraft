//! A Model Context Protocol server for MavCraft's agent control.
//!
//! An AI agent (Claude Code, Claude Desktop, any MCP client) gets tools to
//! read the fleet and to validate and run plans; everything it asks goes
//! through [`mavcraft_agent::Agent`], whose gate and supervisor decide what
//! reaches a vehicle. There is no tool that sends a MAVLink message, sets a
//! mode or writes a parameter.
//!
//! Transport: Streamable HTTP on 127.0.0.1 only ([`http`]), each request
//! with the bearer token; clients that speak stdio use the bridge in
//! [`stdio`] (`mavcraft --mcp-stdio`), which forwards to the same server.

pub mod http;
pub mod server;
pub mod stdio;
pub mod tools;

pub use http::{HttpServer, ServerInfo};
pub use server::McpServer;

/// The MCP protocol versions this server speaks, newest first.
pub const PROTOCOL_VERSIONS: &[&str] = &["2025-06-18", "2025-03-26", "2024-11-05"];

/// A new random token: 32 bytes as 64 hex characters.
pub fn new_token() -> std::io::Result<String> {
    let mut b = [0u8; 32];
    getrandom::fill(&mut b).map_err(|e| std::io::Error::other(e.to_string()))?;
    Ok(b.iter().map(|x| format!("{x:02x}")).collect())
}

/// Compare secrets without leaking where they differ through timing.
pub fn same_secret(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}
