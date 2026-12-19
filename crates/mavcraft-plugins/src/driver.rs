//! Drivers: a plugin's WebAssembly that reads one device and publishes
//! named values (`kind = "driver"`, `[driver]` in plugin.toml).
//!
//! The module runs in an interpreter (wasmi) inside MavCraft's core. It gets
//! a fuel budget for every call, a memory cap, and four host functions; it
//! has no WASI, no files, no clock, no network and no MAVLink. The only
//! thing it can send anywhere is `mc_write`, which goes to the one port the
//! pilot assigned (the host collects the bytes and writes them there).
//!
//! The ABI (all in the `env` module, pointers and lengths are `i32`):
//!
//! | Export | Signature | |
//! | --- | --- | --- |
//! | `memory` | memory | its linear memory (at most [`MEMORY_LIMIT`]) |
//! | `alloc` | `(len) -> ptr` | called once before `init`, with [`INPUT_BUF`]: where the host puts incoming bytes |
//! | `init` | `()` | called once after `alloc` |
//! | `on_bytes` | `(ptr, len)` | bytes from the port, `len` at most [`INPUT_BUF`] |
//! | `on_tick` | `()` | optional, about every [`TICK`] |
//!
//! | Import | Signature | |
//! | --- | --- | --- |
//! | `mc_write` | `(ptr, len)` | bytes to its port, at most [`MAX_WRITE_PER_CALL`] per call |
//! | `mc_value_f64` | `(id_ptr, id_len, value: f64)` | a float or int value of `[[driver.values]]` |
//! | `mc_value_text` | `(id_ptr, id_len, ptr, len)` | a text value, at most [`MAX_TEXT`] bytes of UTF-8 |
//! | `mc_log` | `(ptr, len)` | a line for the plugin's page and the app log |
//!
//! A call that runs out of fuel, traps, grows memory past the cap, names a
//! value its manifest doesn't list, or writes too much stops the driver
//! with that error. [`run`] drives one session on a [`Port`]; the app
//! retries a stopped driver at most [`MAX_RETRIES`] times ([`retry_delay`]).

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde::Serialize;
use wasmi::{
    Caller, CompilationMode, Config, Engine, Extern, ExternType, Linker, Memory, Module, Store,
    StoreLimits, StoreLimitsBuilder, TrapCode, TypedFunc, ValType,
};

use crate::manifest::{DriverValue, ValueKind};

/// Largest driver module.
pub const MAX_WASM_BYTES: u64 = 2 << 20;
/// Most linear memory a driver may have.
pub const MEMORY_LIMIT: usize = 16 << 20;
/// Bytes handed to `on_bytes` at most at a time (and the size `alloc` gets).
pub const INPUT_BUF: usize = 4096;
/// Fuel (about one unit per instruction) for `alloc` and `init` together.
pub const FUEL_INIT: u64 = 50_000_000;
/// Fuel for each `on_bytes` or `on_tick` call.
pub const FUEL_PER_CALL: u64 = 10_000_000;
/// Fuel a driver may burn in one second over all its calls: a busy port
/// can't make it take a whole CPU core.
pub const FUEL_PER_SECOND: u64 = 100_000_000;
/// Bytes `mc_write` may send in one call of the driver.
pub const MAX_WRITE_PER_CALL: usize = 16 << 10;
/// Longest text value or log line.
pub const MAX_TEXT: usize = 256;
/// Log lines kept from one call; more are dropped.
pub const MAX_LOGS_PER_CALL: usize = 8;
/// How often `on_tick` runs.
pub const TICK: Duration = Duration::from_millis(100);
/// How often a stopped driver is started again before it stays stopped.
pub const MAX_RETRIES: u32 = 3;
/// The import module of the host functions.
pub const IMPORT_MODULE: &str = "env";

const I32: ValType = ValType::I32;
const F64: ValType = ValType::F64;

/// The host functions a driver may import, with their parameters (none
/// returns anything). Anything else is refused at load.
pub const IMPORTS: &[(&str, &[ValType])] = &[
    ("mc_write", &[I32, I32]),
    ("mc_value_f64", &[I32, I32, F64]),
    ("mc_value_text", &[I32, I32, I32, I32]),
    ("mc_log", &[I32, I32]),
];

/// Why a driver stopped.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum DriverError {
    /// The module isn't a driver MavCraft can run.
    #[error("not a valid driver: {0}")]
    Invalid(String),
    #[error("ran out of fuel (an endless loop, or too much work for one call)")]
    Fuel,
    #[error("used too much CPU (more than its budget per second)")]
    Cpu,
    #[error("needed more than {} MB of memory", MEMORY_LIMIT >> 20)]
    Memory,
    #[error("stopped with an error: {0}")]
    Trap(String),
    #[error("port: {0}")]
    Port(String),
}

/// A published value: a number (float and int values) or text.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(untagged)]
pub enum Value {
    Num(f64),
    Text(String),
}

/// What a driver produced since the last [`Driver::take`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Output {
    /// Bytes for its port, in order.
    pub writes: Vec<u8>,
    /// The latest value of each id it published.
    pub values: BTreeMap<String, Value>,
    /// How many values it published (for values per second).
    pub published: u32,
    pub logs: Vec<String>,
}

impl Output {
    pub fn is_empty(&self) -> bool {
        self.writes.is_empty() && self.values.is_empty() && self.logs.is_empty()
    }
}

/// Limits a driver runs under (the constants above, smaller in tests).
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub memory: usize,
    pub fuel_init: u64,
    pub fuel_per_call: u64,
    pub fuel_per_second: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            memory: MEMORY_LIMIT,
            fuel_init: FUEL_INIT,
            fuel_per_call: FUEL_PER_CALL,
            fuel_per_second: FUEL_PER_SECOND,
        }
    }
}

struct Host {
    limits: StoreLimits,
    values: Vec<(String, ValueKind)>,
    out: Output,
    /// Bytes `mc_write` took in this call.
    written: usize,
}

fn engine() -> Engine {
    let mut c = Config::default();
    c.consume_fuel(true)
        // Every function is validated and translated at load, and fuel
        // doesn't depend on what ran before.
        .compilation_mode(CompilationMode::Eager)
        .wasm_multi_memory(false)
        .allow_start_fn(false);
    Engine::new(&c)
}

/// Whether `wasm` is a driver MavCraft can run: valid WebAssembly no larger
/// than [`MAX_WASM_BYTES`], importing only [`IMPORTS`] (exact types) and
/// exporting `memory`, `alloc`, `init`, `on_bytes` (and maybe `on_tick`)
/// with the ABI's types, its memory starting within [`MEMORY_LIMIT`].
pub fn check_module(wasm: &[u8]) -> Result<(), String> {
    load(&engine(), wasm, MEMORY_LIMIT).map(|_| ())
}

fn load(engine: &Engine, wasm: &[u8], memory_limit: usize) -> Result<Module, String> {
    if wasm.len() as u64 > MAX_WASM_BYTES {
        return Err(format!(
            "{} bytes; the most is {MAX_WASM_BYTES}",
            wasm.len()
        ));
    }
    let module = Module::new(engine, wasm).map_err(|e| e.to_string())?;
    for i in module.imports() {
        let ok = i.module() == IMPORT_MODULE
            && match i.ty() {
                ExternType::Func(f) => IMPORTS
                    .iter()
                    .any(|(n, p)| *n == i.name() && f.params() == *p && f.results().is_empty()),
                _ => false,
            };
        if !ok {
            return Err(format!(
                "imports {}.{}, which drivers don't get (only {IMPORT_MODULE}.{})",
                i.module(),
                i.name(),
                IMPORTS
                    .iter()
                    .map(|(n, _)| *n)
                    .collect::<Vec<_>>()
                    .join(", ")
            ));
        }
    }
    let func = |name: &str, params: &[ValType], results: &[ValType], needed: bool| match module
        .get_export(name)
    {
        Some(ExternType::Func(f)) if f.params() == params && f.results() == results => Ok(()),
        None if !needed => Ok(()),
        _ => Err(format!(
            "must export the function {name}({}){}",
            params.len(),
            if results.is_empty() { "" } else { " -> i32" }
        )),
    };
    func("alloc", &[I32], &[I32], true)?;
    func("init", &[], &[], true)?;
    func("on_bytes", &[I32, I32], &[], true)?;
    func("on_tick", &[], &[], false)?;
    match module.get_export("memory") {
        Some(ExternType::Memory(m)) => {
            let start = m.minimum().saturating_mul(64 << 10);
            if start > memory_limit as u64 {
                return Err(format!(
                    "its memory starts at {} MB; the most is {} MB",
                    start >> 20,
                    memory_limit >> 20
                ));
            }
        }
        _ => return Err("must export its memory as \"memory\"".into()),
    }
    Ok(module)
}

fn memory_of(caller: &Caller<'_, Host>) -> Result<Memory, wasmi::Error> {
    caller
        .get_export("memory")
        .and_then(Extern::into_memory)
        .ok_or_else(|| wasmi::Error::new("no memory"))
}

/// `len` bytes at `ptr` of the driver's memory, refused past `max`.
fn read_mem(
    caller: &Caller<'_, Host>,
    ptr: i32,
    len: i32,
    max: usize,
    what: &str,
) -> Result<Vec<u8>, wasmi::Error> {
    let len = usize::try_from(len).map_err(|_| wasmi::Error::new(format!("{what}: bad length")))?;
    if len > max {
        return Err(wasmi::Error::new(format!(
            "{what}: {len} bytes, the most is {max}"
        )));
    }
    let mut buf = vec![0; len];
    memory_of(caller)?
        .read(caller, ptr as u32 as usize, &mut buf)
        .map_err(|_| wasmi::Error::new(format!("{what}: outside its memory")))?;
    Ok(buf)
}

/// The value id at `ptr`, if the manifest lists it with a kind `ok` accepts.
fn value_id(
    caller: &Caller<'_, Host>,
    ptr: i32,
    len: i32,
    ok: impl Fn(ValueKind) -> bool,
) -> Result<(String, ValueKind), wasmi::Error> {
    let raw = read_mem(caller, ptr, len, 32, "value id")?;
    let id = String::from_utf8_lossy(&raw).to_string();
    match caller.data().values.iter().find(|(v, _)| *v == id) {
        Some((_, k)) if ok(*k) => Ok((id, *k)),
        Some(_) => Err(wasmi::Error::new(format!(
            "value \"{id}\" has another kind in plugin.toml"
        ))),
        None => Err(wasmi::Error::new(format!(
            "value \"{id}\" isn't in plugin.toml"
        ))),
    }
}

fn publish(caller: &mut Caller<'_, Host>, id: String, v: Value) {
    let out = &mut caller.data_mut().out;
    out.values.insert(id, v);
    out.published = out.published.saturating_add(1);
}

fn text(raw: &[u8]) -> String {
    String::from_utf8_lossy(raw)
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .trim_end()
        .to_string()
}

fn linker(engine: &Engine) -> Linker<Host> {
    let mut l = Linker::<Host>::new(engine);
    l.func_wrap(
        IMPORT_MODULE,
        "mc_write",
        |mut c: Caller<'_, Host>, ptr: i32, len: i32| -> Result<(), wasmi::Error> {
            let room = MAX_WRITE_PER_CALL.saturating_sub(c.data().written);
            let bytes = read_mem(&c, ptr, len, room, "mc_write (too much in one call)")?;
            let h = c.data_mut();
            h.written += bytes.len();
            h.out.writes.extend_from_slice(&bytes);
            Ok(())
        },
    )
    .expect("mc_write");
    l.func_wrap(
        IMPORT_MODULE,
        "mc_value_f64",
        |mut c: Caller<'_, Host>, ip: i32, il: i32, v: f64| -> Result<(), wasmi::Error> {
            let (id, kind) = value_id(&c, ip, il, |k| k != ValueKind::Text)?;
            let v = if kind == ValueKind::Int && v.is_finite() {
                v.trunc()
            } else {
                v
            };
            publish(&mut c, id, Value::Num(v));
            Ok(())
        },
    )
    .expect("mc_value_f64");
    l.func_wrap(
        IMPORT_MODULE,
        "mc_value_text",
        |mut c: Caller<'_, Host>, ip: i32, il: i32, p: i32, n: i32| -> Result<(), wasmi::Error> {
            let (id, _) = value_id(&c, ip, il, |k| k == ValueKind::Text)?;
            let raw = read_mem(&c, p, n, MAX_TEXT, "mc_value_text")?;
            publish(&mut c, id, Value::Text(text(&raw)));
            Ok(())
        },
    )
    .expect("mc_value_text");
    l.func_wrap(
        IMPORT_MODULE,
        "mc_log",
        |mut c: Caller<'_, Host>, p: i32, n: i32| -> Result<(), wasmi::Error> {
            let raw = read_mem(&c, p, n, MAX_TEXT, "mc_log")?;
            let logs = &mut c.data_mut().out.logs;
            if logs.len() < MAX_LOGS_PER_CALL {
                logs.push(text(&raw));
            }
            Ok(())
        },
    )
    .expect("mc_log");
    l
}

fn classify(e: wasmi::Error) -> DriverError {
    if e.as_trap_code() == Some(TrapCode::OutOfFuel) {
        return DriverError::Fuel;
    }
    if e.as_trap_code() == Some(TrapCode::GrowthOperationLimited)
        || matches!(e.kind(), wasmi::errors::ErrorKind::Memory(_))
    {
        return DriverError::Memory;
    }
    DriverError::Trap(e.to_string())
}

/// A loaded, initialised driver. Any error leaves it unusable: drop it and
/// load it again (the app does so with [`retry_delay`]).
pub struct Driver {
    store: Store<Host>,
    memory: Memory,
    on_bytes: TypedFunc<(i32, i32), ()>,
    on_tick: Option<TypedFunc<(), ()>>,
    buf: u32,
    limits: Limits,
    window: Instant,
    burnt: u64,
}

impl Driver {
    /// Load `wasm`, give it its input buffer and run `init`.
    pub fn new(wasm: &[u8], values: &[DriverValue]) -> Result<Driver, DriverError> {
        Driver::with_limits(wasm, values, Limits::default())
    }

    pub fn with_limits(
        wasm: &[u8],
        values: &[DriverValue],
        limits: Limits,
    ) -> Result<Driver, DriverError> {
        let engine = engine();
        let module = load(&engine, wasm, limits.memory).map_err(DriverError::Invalid)?;
        let host = Host {
            limits: StoreLimitsBuilder::new()
                .memory_size(limits.memory)
                .memories(1)
                .tables(4)
                .table_elements(10_000)
                .instances(1)
                .trap_on_grow_failure(true)
                .build(),
            values: values.iter().map(|v| (v.id.clone(), v.kind)).collect(),
            out: Output::default(),
            written: 0,
        };
        let mut store = Store::new(&engine, host);
        store.limiter(|h| &mut h.limits);
        store.set_fuel(limits.fuel_init).map_err(classify)?;
        let instance = linker(&engine)
            .instantiate_and_start(&mut store, &module)
            .map_err(classify)?;
        let memory = instance
            .get_memory(&store, "memory")
            .ok_or_else(|| DriverError::Invalid("no memory".into()))?;
        let typed = |name: &str| {
            instance
                .get_typed_func::<(), ()>(&store, name)
                .map_err(|e| DriverError::Invalid(e.to_string()))
        };
        let init = typed("init")?;
        let on_tick = typed("on_tick").ok();
        let alloc = instance
            .get_typed_func::<i32, i32>(&store, "alloc")
            .map_err(|e| DriverError::Invalid(e.to_string()))?;
        let on_bytes = instance
            .get_typed_func::<(i32, i32), ()>(&store, "on_bytes")
            .map_err(|e| DriverError::Invalid(e.to_string()))?;
        let buf = alloc.call(&mut store, INPUT_BUF as i32).map_err(classify)? as u32;
        if buf as usize + INPUT_BUF > memory.data_size(&store) {
            return Err(DriverError::Trap(
                "alloc gave a buffer outside its memory".into(),
            ));
        }
        init.call(&mut store, ()).map_err(classify)?;
        Ok(Driver {
            store,
            memory,
            on_bytes,
            on_tick,
            buf,
            limits,
            window: Instant::now(),
            burnt: 0,
        })
    }

    /// Give the driver one call's fuel; after it, count what it burnt
    /// against its budget per second.
    fn call(
        &mut self,
        f: impl FnOnce(&mut Store<Host>) -> Result<(), wasmi::Error>,
    ) -> Result<(), DriverError> {
        self.store.data_mut().written = 0;
        self.store
            .set_fuel(self.limits.fuel_per_call)
            .map_err(classify)?;
        let r = f(&mut self.store).map_err(classify);
        let left = self.store.get_fuel().unwrap_or(0);
        if self.window.elapsed() >= Duration::from_secs(1) {
            self.window = Instant::now();
            self.burnt = 0;
        }
        self.burnt += self.limits.fuel_per_call.saturating_sub(left);
        r?;
        if self.burnt > self.limits.fuel_per_second {
            return Err(DriverError::Cpu);
        }
        Ok(())
    }

    /// Bytes that came from the port, in calls of at most [`INPUT_BUF`].
    pub fn feed(&mut self, bytes: &[u8]) -> Result<(), DriverError> {
        for chunk in bytes.chunks(INPUT_BUF) {
            let (mem, buf, f) = (self.memory, self.buf, self.on_bytes);
            self.call(|s| {
                mem.write(&mut *s, buf as usize, chunk)
                    .map_err(|_| wasmi::Error::new("input buffer outside its memory"))?;
                f.call(s, (buf as i32, chunk.len() as i32))
            })?;
        }
        Ok(())
    }

    /// Whether it exports `on_tick`.
    pub fn ticks(&self) -> bool {
        self.on_tick.is_some()
    }

    pub fn tick(&mut self) -> Result<(), DriverError> {
        match self.on_tick {
            Some(f) => self.call(|s| f.call(s, ())),
            None => Ok(()),
        }
    }

    /// What it wrote, published and logged since the last time.
    pub fn take(&mut self) -> Output {
        std::mem::take(&mut self.store.data_mut().out)
    }
}

/// The one port a driver gets.
pub trait Port {
    /// What has arrived, waiting a short while (about 50 ms) at most.
    /// `Ok(0)`: nothing came; a closed connection is an error.
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize>;
    fn write(&mut self, data: &[u8]) -> std::io::Result<()>;
}

/// Run a driver on its port until `stop` is set or something fails: bytes
/// from the port go to `on_bytes`, `on_tick` runs every [`TICK`], what it
/// writes goes to the port and what it publishes or logs to `publish`.
pub fn run(
    driver: &mut Driver,
    port: &mut dyn Port,
    stop: &AtomicBool,
    publish: &mut dyn FnMut(Output),
) -> Result<(), DriverError> {
    let mut buf = vec![0u8; INPUT_BUF];
    let mut next_tick = Instant::now() + TICK;
    loop {
        // Stopped (also while init or the last call ran): nothing more
        // reaches the device or the app.
        if stop.load(Ordering::Relaxed) {
            return Ok(());
        }
        // What init or the last call produced.
        let out = driver.take();
        if !out.writes.is_empty() {
            port.write(&out.writes)
                .map_err(|e| DriverError::Port(e.to_string()))?;
        }
        if !out.values.is_empty() || !out.logs.is_empty() {
            publish(out);
        }
        let n = port
            .read(&mut buf)
            .map_err(|e| DriverError::Port(e.to_string()))?;
        if n > 0 {
            driver.feed(&buf[..n.min(buf.len())])?;
        }
        if driver.ticks() && Instant::now() >= next_tick {
            next_tick = Instant::now() + TICK;
            driver.tick()?;
        }
    }
}

/// How long to wait before starting a stopped driver again; `None` after
/// [`MAX_RETRIES`] tries: it stays stopped until the pilot starts it.
/// `attempt` counts from 1.
pub fn retry_delay(attempt: u32) -> Option<Duration> {
    match attempt {
        1 => Some(Duration::from_secs(2)),
        2 => Some(Duration::from_secs(10)),
        3 => Some(Duration::from_secs(30)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;

    /// The line sensor of plugins/example-line-sensor, in WAT: parses
    /// `DIST,1.23` lines (digits and one dot) into "dist", echoes "OK\n"
    /// for each line, and counts ticks into "ticks".
    pub const LINE_SENSOR: &str = r#"
(module
  (import "env" "mc_write" (func $write (param i32 i32)))
  (import "env" "mc_value_f64" (func $value (param i32 i32 f64)))
  (import "env" "mc_log" (func $log (param i32 i32)))
  (memory (export "memory") 1)
  (data (i32.const 16) "dist")
  (data (i32.const 24) "OK\n")
  (data (i32.const 32) "ticks")
  (data (i32.const 40) "started")
  ;; line buffer at 1024, length in $len; input buffer at 4096
  (global $len (mut i32) (i32.const 0))
  (global $ticks (mut f64) (f64.const 0))
  (func (export "alloc") (param i32) (result i32) (i32.const 4096))
  (func (export "init") (call $log (i32.const 40) (i32.const 7)))
  (func (export "on_tick")
    (global.set $ticks (f64.add (global.get $ticks) (f64.const 1)))
    (call $value (i32.const 32) (i32.const 5) (global.get $ticks)))
  (func $line
    (local $i i32) (local $c i32) (local $v f64) (local $scale f64) (local $frac i32)
    ;; "DIST,"
    (if (i32.lt_u (global.get $len) (i32.const 6)) (then (return)))
    (if (i32.ne (i32.load (i32.const 1024)) (i32.const 0x54534944)) (then (return)))
    (if (i32.ne (i32.load8_u (i32.const 1028)) (i32.const 44)) (then (return)))
    (local.set $i (i32.const 5))
    (local.set $scale (f64.const 1))
    (block $done
      (loop $next
        (br_if $done (i32.ge_u (local.get $i) (global.get $len)))
        (local.set $c (i32.load8_u (i32.add (i32.const 1024) (local.get $i))))
        (if (i32.eq (local.get $c) (i32.const 46))
          (then (local.set $frac (i32.const 1)))
          (else
            (if (i32.or (i32.lt_u (local.get $c) (i32.const 48)) (i32.gt_u (local.get $c) (i32.const 57)))
              (then (return)))
            (local.set $v (f64.add (f64.mul (local.get $v) (f64.const 10))
              (f64.convert_i32_u (i32.sub (local.get $c) (i32.const 48)))))
            (if (local.get $frac)
              (then (local.set $scale (f64.mul (local.get $scale) (f64.const 10)))))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $next)))
    (call $value (i32.const 16) (i32.const 4) (f64.div (local.get $v) (local.get $scale)))
    (call $write (i32.const 24) (i32.const 3)))
  (func (export "on_bytes") (param $p i32) (param $n i32)
    (local $i i32) (local $c i32)
    (block $done
      (loop $next
        (br_if $done (i32.ge_u (local.get $i) (local.get $n)))
        (local.set $c (i32.load8_u (i32.add (local.get $p) (local.get $i))))
        (if (i32.eq (local.get $c) (i32.const 10))
          (then (call $line) (global.set $len (i32.const 0)))
          (else
            (if (i32.lt_u (global.get $len) (i32.const 64))
              (then
                (i32.store8 (i32.add (i32.const 1024) (global.get $len)) (local.get $c))
                (global.set $len (i32.add (global.get $len) (i32.const 1)))))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $next))))
)
"#;

    fn values() -> Vec<DriverValue> {
        let v = |id: &str, kind| DriverValue {
            id: id.into(),
            name: id.into(),
            unit: None,
            kind,
        };
        vec![
            v("dist", ValueKind::Float),
            v("ticks", ValueKind::Int),
            v("note", ValueKind::Text),
        ]
    }

    fn wasm(text: &str) -> Vec<u8> {
        wat::parse_str(text).unwrap()
    }

    /// A driver with `body` added to a minimal module that imports everything.
    fn tiny(body: &str) -> Vec<u8> {
        wasm(&format!(
            r#"(module
  (import "env" "mc_write" (func $write (param i32 i32)))
  (import "env" "mc_value_f64" (func $value (param i32 i32 f64)))
  (import "env" "mc_value_text" (func $text (param i32 i32 i32 i32)))
  (import "env" "mc_log" (func $log (param i32 i32)))
  (memory (export "memory") 1)
  (data (i32.const 16) "dist")
  (data (i32.const 24) "note")
  (data (i32.const 32) "nope")
  (func (export "alloc") (param i32) (result i32) (i32.const 4096))
  {body}
)"#
        ))
    }

    struct FakePort {
        input: VecDeque<Vec<u8>>,
        written: Vec<u8>,
        stop: std::sync::Arc<AtomicBool>,
        empty: u32,
    }

    impl Port for FakePort {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            match self.input.pop_front() {
                Some(b) => {
                    buf[..b.len()].copy_from_slice(&b);
                    Ok(b.len())
                }
                None => {
                    // Everything sent: let a tick happen and its output
                    // go out, then stop.
                    self.empty += 1;
                    if self.empty == 1 {
                        std::thread::sleep(TICK + Duration::from_millis(20));
                    } else {
                        self.stop.store(true, Ordering::Relaxed);
                    }
                    Ok(0)
                }
            }
        }
        fn write(&mut self, data: &[u8]) -> std::io::Result<()> {
            self.written.extend_from_slice(data);
            Ok(())
        }
    }

    #[test]
    fn line_sensor_runs_on_a_byte_stream() {
        let w = wasm(LINE_SENSOR);
        check_module(&w).unwrap();
        let mut d = Driver::new(&w, &values()).unwrap();
        let stop = std::sync::Arc::new(AtomicBool::new(false));
        let mut port = FakePort {
            // A line split over reads, junk, and a second reading. Each
            // output keeps the latest value per id.
            input: VecDeque::from(vec![
                b"DI".to_vec(),
                b"ST,1.2".to_vec(),
                b"3\nhel".to_vec(),
                b"lo\nDIST,42\n".to_vec(),
            ]),
            written: Vec::new(),
            stop: stop.clone(),
            empty: 0,
        };
        let mut got: Vec<Output> = Vec::new();
        run(&mut d, &mut port, &stop, &mut |o| got.push(o)).unwrap();
        assert_eq!(got[0].logs, vec!["started".to_string()]);
        let dists: Vec<&Value> = got.iter().filter_map(|o| o.values.get("dist")).collect();
        assert_eq!(dists, vec![&Value::Num(1.23), &Value::Num(42.0)]);
        assert!(got
            .iter()
            .any(|o| o.values.get("ticks") == Some(&Value::Num(1.0))));
        // Its writes went to its own port, one OK per reading.
        assert_eq!(port.written, b"OK\nOK\n");
    }

    #[test]
    fn a_stopped_driver_sends_nothing_more() {
        // Stop came while init ran: what init wrote and published stays
        // with the driver.
        let w = tiny(
            r#"(func (export "init") (call $write (i32.const 16) (i32.const 4)))
  (func (export "on_bytes") (param i32 i32))"#,
        );
        let mut d = Driver::new(&w, &values()).unwrap();
        let stop = std::sync::Arc::new(AtomicBool::new(true));
        let mut port = FakePort {
            input: VecDeque::new(),
            written: Vec::new(),
            stop: stop.clone(),
            empty: 0,
        };
        let mut got: Vec<Output> = Vec::new();
        run(&mut d, &mut port, &stop, &mut |o| got.push(o)).unwrap();
        assert!(port.written.is_empty());
        assert!(got.is_empty());
    }

    #[test]
    fn values_must_be_in_the_manifest_with_their_kind() {
        let w = tiny(
            r#"(func (export "init"))
  (func (export "on_bytes") (param i32 i32)
    (if (i32.eq (i32.load8_u (local.get 0)) (i32.const 49))
      (then (call $value (i32.const 16) (i32.const 4) (f64.const 2.5))))
    (if (i32.eq (i32.load8_u (local.get 0)) (i32.const 50))
      (then (call $text (i32.const 24) (i32.const 4) (i32.const 16) (i32.const 4))))
    (if (i32.eq (i32.load8_u (local.get 0)) (i32.const 51))
      (then (call $value (i32.const 32) (i32.const 4) (f64.const 1))))
    (if (i32.eq (i32.load8_u (local.get 0)) (i32.const 52))
      (then (call $value (i32.const 24) (i32.const 4) (f64.const 1)))))"#,
        );
        let mut d = Driver::new(&w, &values()).unwrap();
        d.feed(b"1").unwrap();
        d.feed(b"2").unwrap();
        let o = d.take();
        assert_eq!(o.values["dist"], Value::Num(2.5));
        assert_eq!(o.values["note"], Value::Text("dist".into()));
        assert_eq!(o.published, 2);
        // Not in plugin.toml, or a number for a text value: stopped.
        assert!(matches!(d.feed(b"3"), Err(DriverError::Trap(e)) if e.contains("nope")));
        let mut d = Driver::new(&w, &values()).unwrap();
        assert!(matches!(d.feed(b"4"), Err(DriverError::Trap(_))));
    }

    #[test]
    fn running_out_of_fuel_stops_it() {
        let w = tiny(
            r#"(func (export "init"))
  (func (export "on_bytes") (param i32 i32) (loop $l (br $l)))"#,
        );
        // Small budgets: the same check, quicker in a debug build.
        let small = Limits {
            fuel_init: 1_000_000,
            fuel_per_call: 1_000_000,
            ..Limits::default()
        };
        let mut d = Driver::with_limits(&w, &values(), small).unwrap();
        assert_eq!(d.feed(b"x"), Err(DriverError::Fuel));
        // An endless init is stopped too.
        let w = tiny(
            r#"(func (export "init") (loop $l (br $l)))
  (func (export "on_bytes") (param i32 i32))"#,
        );
        assert_eq!(
            Driver::with_limits(&w, &values(), small).err(),
            Some(DriverError::Fuel)
        );
    }

    #[test]
    fn cpu_per_second_is_capped() {
        // Each call burns a good part of its fuel; many calls in a second
        // go over the budget per second.
        let w = tiny(
            r#"(func (export "init"))
  (func (export "on_bytes") (param i32 i32) (local $i i32)
    (loop $l
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $l (i32.lt_u (local.get $i) (i32.const 20000)))))"#,
        );
        let limits = Limits {
            fuel_per_call: 1_000_000,
            fuel_per_second: 2_000_000,
            ..Limits::default()
        };
        let mut d = Driver::with_limits(&w, &values(), limits).unwrap();
        let mut err = None;
        for _ in 0..1000 {
            if let Err(e) = d.feed(b"x") {
                err = Some(e);
                break;
            }
        }
        assert_eq!(err, Some(DriverError::Cpu));
    }

    #[test]
    fn memory_is_capped() {
        // Grows one 64 KB page per byte it gets.
        let w = tiny(
            r#"(func (export "init"))
  (func (export "on_bytes") (param i32 i32)
    (drop (memory.grow (local.get 1))))"#,
        );
        let limits = Limits {
            memory: 4 << 16,
            ..Limits::default()
        };
        let mut d = Driver::with_limits(&w, &values(), limits).unwrap();
        d.feed(b"xx").unwrap();
        assert_eq!(d.feed(b"xx"), Err(DriverError::Memory));
        // A module whose memory starts too big doesn't load.
        let big = wasm(
            r#"(module (memory (export "memory") 300)
  (func (export "alloc") (param i32) (result i32) (i32.const 0))
  (func (export "init")) (func (export "on_bytes") (param i32 i32)))"#,
        );
        assert!(check_module(&big).is_err());
        assert!(matches!(
            Driver::new(&big, &values()),
            Err(DriverError::Invalid(_))
        ));
    }

    #[test]
    fn it_writes_only_to_its_own_port_and_imports_nothing_else() {
        // Writes stay in its output until the host sends them to its port,
        // capped per call.
        let w = tiny(
            r#"(func (export "init") (call $write (i32.const 16) (i32.const 4)))
  (func (export "on_bytes") (param i32 i32)
    (call $write (i32.const 0) (i32.const 10000))
    (call $write (i32.const 0) (i32.const 10000)))"#,
        );
        let mut d = Driver::new(&w, &values()).unwrap();
        assert_eq!(d.take().writes, b"dist");
        assert!(matches!(d.feed(b"x"), Err(DriverError::Trap(e)) if e.contains("mc_write")));
        // Reading outside its memory is refused.
        let w = tiny(
            r#"(func (export "init") (call $write (i32.const 65530) (i32.const 100)))
  (func (export "on_bytes") (param i32 i32))"#,
        );
        assert!(matches!(
            Driver::new(&w, &values()),
            Err(DriverError::Trap(_))
        ));
        // No other imports: not WASI, not a made-up MAVLink or socket call,
        // not a host function with another type, not an imported memory.
        for import in [
            r#"(import "wasi_snapshot_preview1" "fd_write" (func (param i32 i32 i32 i32) (result i32)))"#,
            r#"(import "env" "mc_mavlink_send" (func (param i32 i32)))"#,
            r#"(import "env" "mc_open" (func (param i32 i32) (result i32)))"#,
            r#"(import "env" "mc_write" (func (param i32 i32 i32)))"#,
            r#"(import "env" "mem" (memory 1))"#,
        ] {
            let w = wasm(&format!(
                r#"(module {import} (memory (export "memory") 1)
  (func (export "alloc") (param i32) (result i32) (i32.const 0))
  (func (export "init")) (func (export "on_bytes") (param i32 i32)))"#
            ));
            assert!(check_module(&w).is_err(), "{import}");
        }
    }

    #[test]
    fn modules_need_the_abi() {
        for m in [
            // No on_bytes.
            r#"(module (memory (export "memory") 1)
  (func (export "alloc") (param i32) (result i32) (i32.const 0)) (func (export "init")))"#,
            // No memory export.
            r#"(module (memory 1)
  (func (export "alloc") (param i32) (result i32) (i32.const 0))
  (func (export "init")) (func (export "on_bytes") (param i32 i32)))"#,
            // on_bytes with the wrong type.
            r#"(module (memory (export "memory") 1)
  (func (export "alloc") (param i32) (result i32) (i32.const 0))
  (func (export "init")) (func (export "on_bytes") (param i64)))"#,
            // A start function would run outside the calls.
            r#"(module (memory (export "memory") 1) (start 0)
  (func (export "alloc") (param i32) (result i32) (i32.const 0))
  (func (export "init")) (func (export "on_bytes") (param i32 i32)))"#,
        ] {
            assert!(check_module(&wasm(m)).is_err(), "{m}");
        }
        assert!(check_module(b"not wasm").is_err());
        assert!(check_module(&vec![0; MAX_WASM_BYTES as usize + 1]).is_err());
    }

    #[test]
    fn retries_back_off_then_stop() {
        assert!(retry_delay(1).unwrap() < retry_delay(2).unwrap());
        assert!(retry_delay(MAX_RETRIES).is_some());
        assert_eq!(retry_delay(MAX_RETRIES + 1), None);
    }
}
