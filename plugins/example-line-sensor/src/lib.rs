//! An example MavCraft driver: a distance sensor on a serial port that
//! sends one line per reading, `DIST,<metres>\n`.
//!
//! It publishes three values (named in plugin.toml): `dist` (float, m),
//! `lines` (int, readings so far) and `status` (text). On start it writes
//! `START\n` to the sensor; with no reading for two seconds `status` says
//! so. No std, no allocator: the host's input lands in a static buffer.
#![no_std]

use core::ptr::addr_of_mut;

#[link(wasm_import_module = "env")]
extern "C" {
    fn mc_write(ptr: *const u8, len: usize);
    fn mc_value_f64(id: *const u8, id_len: usize, value: f64);
    fn mc_value_text(id: *const u8, id_len: usize, ptr: *const u8, len: usize);
    fn mc_log(ptr: *const u8, len: usize);
}

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

/// Where the host puts incoming bytes (it asks for 4096 through `alloc`).
static mut INPUT: [u8; 4096] = [0; 4096];
/// The line being read.
static mut LINE: [u8; 64] = [0; 64];
static mut LEN: usize = 0;
/// The line being read was too long: it is dropped whole at its end.
static mut OVERFLOW: bool = false;
static mut READINGS: f64 = 0.0;
/// Ticks (100 ms) since the last reading.
static mut QUIET: u32 = 0;

fn write(b: &[u8]) {
    unsafe { mc_write(b.as_ptr(), b.len()) }
}
fn value(id: &str, v: f64) {
    unsafe { mc_value_f64(id.as_ptr(), id.len(), v) }
}
fn text(id: &str, t: &str) {
    unsafe { mc_value_text(id.as_ptr(), id.len(), t.as_ptr(), t.len()) }
}
fn log(t: &str) {
    unsafe { mc_log(t.as_ptr(), t.len()) }
}

/// The host's input buffer. This driver has one, whatever `len` is.
#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    if len > 4096 {
        return core::ptr::null_mut();
    }
    addr_of_mut!(INPUT) as *mut u8
}

#[no_mangle]
pub extern "C" fn init() {
    log("line sensor driver started");
    text("status", "waiting");
    write(b"START\n");
}

/// One complete line, without its line end.
fn line(l: &[u8]) {
    let Some(rest) = l.strip_prefix(b"DIST,") else {
        return;
    };
    let Ok(s) = core::str::from_utf8(rest) else {
        return;
    };
    match s.trim().parse::<f64>() {
        Ok(d) if d.is_finite() => unsafe {
            READINGS += 1.0;
            QUIET = 0;
            value("dist", d);
            value("lines", READINGS);
            text("status", "ok");
        },
        _ => text("status", "bad reading"),
    }
}

#[no_mangle]
pub extern "C" fn on_bytes(ptr: *const u8, len: usize) {
    let bytes = unsafe { core::slice::from_raw_parts(ptr, len) };
    let buf = unsafe { &mut *addr_of_mut!(LINE) };
    let n = unsafe { &mut *addr_of_mut!(LEN) };
    let overflow = unsafe { &mut *addr_of_mut!(OVERFLOW) };
    for &b in bytes {
        match b {
            b'\n' => {
                // Too long for a reading: the whole line is dropped, never
                // read cut short.
                if !*overflow {
                    let l = &buf[..*n];
                    line(l.strip_suffix(b"\r").unwrap_or(l));
                }
                *n = 0;
                *overflow = false;
            }
            _ if *n < buf.len() => {
                buf[*n] = b;
                *n += 1;
            }
            _ => *overflow = true,
        }
    }
}

#[no_mangle]
pub extern "C" fn on_tick() {
    unsafe {
        QUIET += 1;
        if QUIET == 20 {
            text("status", "no data for 2 s");
        }
    }
}
