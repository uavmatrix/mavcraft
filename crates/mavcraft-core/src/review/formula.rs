//! Calculated graphs: a formula over the fields of an open log, worked out on
//! every sample and graphed like a field of its own.
//!
//! ```text
//! ATT.DesRoll - ATT.Roll                 the roll error
//! BAT.Volt * BAT.Curr                    power in watts
//! hypot(VIBE.VibeX, VIBE.VibeY, VIBE.VibeZ)
//! rate(BARO.Alt)                         climb rate from the barometer
//! BAT.Volt / $BATT_CELL_COUNT            volts per cell, from a parameter
//! ```
//!
//! A field is `MESSAGE.Field`, with the instance when there is more than one
//! (`GPS[1].Spd`; without it the first is meant) and the index of an array
//! field (`actuator_motors.control[0]`). `$NAME` is a parameter, with the
//! value it had at each moment. `t` is the time in seconds and `pi` is π.
//!
//! Operators: `+ - * / % ^`, comparisons (`< <= > >= == !=`, giving 1 or 0)
//! and brackets. Functions on each sample: `abs sqrt exp ln log10 floor ceil
//! round sign sin cos tan asin acos atan atan2 deg rad wrap180 wrap360 min
//! max hypot clamp if`. Functions along time: `rate` (change per second),
//! `integ` (running total over time), `delta` (change since the sample
//! before), `avg(x, seconds)` (average over the last seconds) and
//! `lowpass(x, hz)`.
//!
//! Fields of one message share their samples. Fields of different messages
//! are lined up in time: the one logged most often gives the times, and the
//! others are read between their own samples (straight lines, nothing before
//! the first or after the last). An angle that goes round takes the short way
//! (359° to 1° is over north), a mode, state or count keeps its value until
//! the next one, and so does a parameter ([`Between`]).

use std::sync::Arc;

use serde::Serialize;

use super::{Column, Inner, ReviewLog};

/// The message key a formula is graphed under: `column("=", "<formula>")`.
pub const CALC_KEY: &str = "=";

const MAX_LEN: usize = 400;
const MAX_DEPTH: usize = 48;

/// Why a formula can't be worked out. `at` is the character it went wrong at.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "code", rename_all = "snake_case")]
pub enum FormulaError {
    Empty,
    TooLong,
    /// Something that can't be there (`found` is empty at the end).
    Unexpected {
        at: usize,
        found: String,
    },
    /// A bracket that is never closed.
    Unclosed {
        at: usize,
    },
    UnknownFunction {
        at: usize,
        name: String,
    },
    /// A function given the wrong number of values; `want` is how many it takes.
    Args {
        at: usize,
        name: String,
        want: String,
    },
    /// A message or field the log doesn't have.
    UnknownField {
        at: usize,
        name: String,
    },
    UnknownParam {
        at: usize,
        name: String,
    },
    /// Only numbers: there is nothing to graph over time.
    NoField,
}

/// What a formula reads, for the UI.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FormulaInfo {
    /// The fields it reads, as `KEY.Field`.
    pub fields: Vec<String>,
    /// The parameters it reads.
    pub params: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Num(f64),
    /// A name: a function, `t`, `pi`.
    Name(String),
    /// `KEY.Field`, as written.
    Field(String, String),
    Param(String),
    Op(&'static str),
    Open,
    Close,
    Comma,
}

#[derive(Debug, Clone)]
enum Node {
    Num(f64),
    Time,
    /// Index into the formula's fields.
    Field(usize),
    /// Index into the formula's parameters.
    Param(usize),
    Neg(Box<Node>),
    Bin(&'static str, Box<Node>, Box<Node>),
    Call(Func, Vec<Node>),
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Func {
    Abs,
    Sqrt,
    Exp,
    Ln,
    Log10,
    Floor,
    Ceil,
    Round,
    Sign,
    Sin,
    Cos,
    Tan,
    Asin,
    Acos,
    Atan,
    Atan2,
    Deg,
    Rad,
    Wrap180,
    Wrap360,
    Min,
    Max,
    Hypot,
    Clamp,
    If,
    Rate,
    Integ,
    Delta,
    Avg,
    Lowpass,
}

/// A function by name, with the least and most values it takes.
fn func(name: &str) -> Option<(Func, usize, usize)> {
    use Func::*;
    Some(match name.to_ascii_lowercase().as_str() {
        "abs" => (Abs, 1, 1),
        "sqrt" => (Sqrt, 1, 1),
        "exp" => (Exp, 1, 1),
        "ln" => (Ln, 1, 1),
        "log10" => (Log10, 1, 1),
        "floor" => (Floor, 1, 1),
        "ceil" => (Ceil, 1, 1),
        "round" => (Round, 1, 1),
        "sign" => (Sign, 1, 1),
        "sin" => (Sin, 1, 1),
        "cos" => (Cos, 1, 1),
        "tan" => (Tan, 1, 1),
        "asin" => (Asin, 1, 1),
        "acos" => (Acos, 1, 1),
        "atan" => (Atan, 1, 1),
        "atan2" => (Atan2, 2, 2),
        "deg" => (Deg, 1, 1),
        "rad" => (Rad, 1, 1),
        "wrap180" => (Wrap180, 1, 1),
        "wrap360" => (Wrap360, 1, 1),
        "min" => (Min, 2, 8),
        "max" => (Max, 2, 8),
        "hypot" => (Hypot, 2, 8),
        "clamp" => (Clamp, 3, 3),
        "if" => (If, 3, 3),
        "rate" => (Rate, 1, 1),
        "integ" => (Integ, 1, 1),
        "delta" => (Delta, 1, 1),
        "avg" => (Avg, 2, 2),
        "lowpass" => (Lowpass, 2, 2),
        _ => return None,
    })
}

/// The functions a formula can use, for the UI's list.
pub const FUNCTIONS: [&str; 30] = [
    "abs", "sqrt", "exp", "ln", "log10", "floor", "ceil", "round", "sign", "sin", "cos", "tan",
    "asin", "acos", "atan", "atan2", "deg", "rad", "wrap180", "wrap360", "min", "max", "hypot",
    "clamp", "if", "rate", "integ", "delta", "avg", "lowpass",
];

fn name_start(c: char) -> bool {
    c.is_alphabetic() || c == '_'
}

fn name_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// The formula as tokens, each with the character it starts at.
fn lex(src: &str) -> Result<Vec<(usize, Tok)>, FormulaError> {
    let s: Vec<char> = src.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    let unexpected = |at: usize, s: &[char]| FormulaError::Unexpected {
        at,
        found: s.get(at).map(|c| c.to_string()).unwrap_or_default(),
    };
    // `[...]` from `i`, which is at the `[`: its text and the index after it.
    let bracket = |i: usize, s: &[char]| -> Result<(String, usize), FormulaError> {
        let mut j = i + 1;
        while j < s.len() && s[j] != ']' {
            // A backslash keeps the next character (telemetry log names).
            j += if s[j] == '\\' { 2 } else { 1 };
        }
        if j >= s.len() {
            return Err(FormulaError::Unclosed { at: i });
        }
        Ok((s[i..=j].iter().collect(), j + 1))
    };
    while i < s.len() {
        let c = s[i];
        let at = i;
        if c.is_whitespace() {
            i += 1;
        } else if c.is_ascii_digit() || (c == '.' && s.get(i + 1).is_some_and(char::is_ascii_digit))
        {
            while i < s.len() && (s[i].is_ascii_digit() || s[i] == '.') {
                i += 1;
            }
            // 1e-3, 2.5E6.
            if i < s.len() && (s[i] == 'e' || s[i] == 'E') {
                let mut j = i + 1;
                if j < s.len() && (s[j] == '+' || s[j] == '-') {
                    j += 1;
                }
                if j < s.len() && s[j].is_ascii_digit() {
                    while j < s.len() && s[j].is_ascii_digit() {
                        j += 1;
                    }
                    i = j;
                }
            }
            let text: String = s[at..i].iter().collect();
            let v = text.parse::<f64>().map_err(|_| unexpected(at, &s))?;
            out.push((at, Tok::Num(v)));
        } else if c == '$' {
            i += 1;
            let from = i;
            while i < s.len() && name_char(s[i]) {
                i += 1;
            }
            if i == from {
                return Err(unexpected(i, &s));
            }
            out.push((at, Tok::Param(s[from..i].iter().collect())));
        } else if name_start(c) {
            while i < s.len() && name_char(s[i]) {
                i += 1;
            }
            let mut key: String = s[at..i].iter().collect();
            // An instance: GPS[1], NVF[batt_temp], ATTITUDE[1:154].
            if s.get(i) == Some(&'[') {
                let (text, next) = bracket(i, &s)?;
                key.push_str(&text);
                i = next;
            }
            if s.get(i) == Some(&'.') && s.get(i + 1).copied().is_some_and(name_start) {
                i += 1;
                let from = i;
                while i < s.len() && name_char(s[i]) {
                    i += 1;
                }
                let mut field: String = s[from..i].iter().collect();
                // An array field, control[0], and a PX4 field inside
                // another: esc[0].esc_rpm, v[1].x.
                loop {
                    if s.get(i) == Some(&'[') {
                        let (text, next) = bracket(i, &s)?;
                        field.push_str(&text);
                        i = next;
                    } else if s.get(i) == Some(&'.')
                        && s.get(i + 1).copied().is_some_and(name_start)
                    {
                        let from = i;
                        i += 1;
                        while i < s.len() && name_char(s[i]) {
                            i += 1;
                        }
                        field.extend(&s[from..i]);
                    } else {
                        break;
                    }
                }
                out.push((at, Tok::Field(key, field)));
            } else if key.contains('[') {
                // A message with no field after it.
                return Err(unexpected(i, &s));
            } else {
                out.push((at, Tok::Name(key)));
            }
        } else {
            let two: String = s[i..(i + 2).min(s.len())].iter().collect();
            let op = ["<=", ">=", "==", "!="].into_iter().find(|o| *o == two);
            let tok = match (op, c) {
                (Some(o), _) => {
                    i += 1;
                    Tok::Op(o)
                }
                (None, '+') => Tok::Op("+"),
                (None, '-' | '−') => Tok::Op("-"),
                (None, '*' | '×' | '·') => Tok::Op("*"),
                (None, '/' | '÷') => Tok::Op("/"),
                (None, '%') => Tok::Op("%"),
                (None, '^') => Tok::Op("^"),
                (None, '<') => Tok::Op("<"),
                (None, '>') => Tok::Op(">"),
                (None, '(') => Tok::Open,
                (None, ')') => Tok::Close,
                (None, ',' | ';') => Tok::Comma,
                _ => return Err(unexpected(at, &s)),
            };
            i += 1;
            out.push((at, tok));
        }
    }
    Ok(out)
}

struct Parser<'a> {
    toks: &'a [(usize, Tok)],
    i: usize,
    /// Length of the formula, for errors at its end.
    end: usize,
    fields: Vec<(usize, String, String)>,
    params: Vec<(usize, String)>,
}

impl Parser<'_> {
    fn peek(&self) -> Option<&Tok> {
        self.toks.get(self.i).map(|t| &t.1)
    }

    fn at(&self) -> usize {
        self.toks.get(self.i).map_or(self.end, |t| t.0)
    }

    fn unexpected(&self) -> FormulaError {
        FormulaError::Unexpected {
            at: self.at(),
            found: match self.peek() {
                None => String::new(),
                Some(Tok::Num(v)) => v.to_string(),
                Some(Tok::Name(n)) => n.clone(),
                Some(Tok::Field(k, f)) => format!("{k}.{f}"),
                Some(Tok::Param(p)) => format!("${p}"),
                Some(Tok::Op(o)) => (*o).to_string(),
                Some(Tok::Open) => "(".into(),
                Some(Tok::Close) => ")".into(),
                Some(Tok::Comma) => ",".into(),
            },
        }
    }

    fn op(&mut self, ops: &[&'static str]) -> Option<&'static str> {
        match self.peek() {
            Some(Tok::Op(o)) if ops.contains(o) => {
                let o = *o;
                self.i += 1;
                Some(o)
            }
            _ => None,
        }
    }

    fn compare(&mut self, depth: usize) -> Result<Node, FormulaError> {
        let a = self.sum(depth)?;
        match self.op(&["<", "<=", ">", ">=", "==", "!="]) {
            Some(o) => Ok(Node::Bin(o, Box::new(a), Box::new(self.sum(depth)?))),
            None => Ok(a),
        }
    }

    fn sum(&mut self, depth: usize) -> Result<Node, FormulaError> {
        let mut a = self.product(depth)?;
        while let Some(o) = self.op(&["+", "-"]) {
            a = Node::Bin(o, Box::new(a), Box::new(self.product(depth)?));
        }
        Ok(a)
    }

    fn product(&mut self, depth: usize) -> Result<Node, FormulaError> {
        let mut a = self.unary(depth)?;
        while let Some(o) = self.op(&["*", "/", "%"]) {
            a = Node::Bin(o, Box::new(a), Box::new(self.unary(depth)?));
        }
        Ok(a)
    }

    fn unary(&mut self, depth: usize) -> Result<Node, FormulaError> {
        if depth > MAX_DEPTH {
            return Err(FormulaError::TooLong);
        }
        if self.op(&["-"]).is_some() {
            return Ok(Node::Neg(Box::new(self.unary(depth + 1)?)));
        }
        if self.op(&["+"]).is_some() {
            return self.unary(depth + 1);
        }
        let a = self.atom(depth)?;
        // -2^2 is -(2^2), and 2^-1 works.
        match self.op(&["^"]) {
            Some(o) => Ok(Node::Bin(o, Box::new(a), Box::new(self.unary(depth + 1)?))),
            None => Ok(a),
        }
    }

    fn atom(&mut self, depth: usize) -> Result<Node, FormulaError> {
        let at = self.at();
        let Some(tok) = self.peek().cloned() else {
            return Err(self.unexpected());
        };
        match tok {
            Tok::Num(v) => {
                self.i += 1;
                Ok(Node::Num(v))
            }
            Tok::Field(k, f) => {
                self.i += 1;
                let n = match self.fields.iter().position(|x| x.1 == k && x.2 == f) {
                    Some(n) => n,
                    None => {
                        self.fields.push((at, k, f));
                        self.fields.len() - 1
                    }
                };
                Ok(Node::Field(n))
            }
            Tok::Param(p) => {
                self.i += 1;
                let n = match self.params.iter().position(|x| x.1 == p) {
                    Some(n) => n,
                    None => {
                        self.params.push((at, p));
                        self.params.len() - 1
                    }
                };
                Ok(Node::Param(n))
            }
            Tok::Open => {
                self.i += 1;
                let inner = self.compare(depth + 1)?;
                match self.peek() {
                    Some(Tok::Close) => {
                        self.i += 1;
                        Ok(inner)
                    }
                    None => Err(FormulaError::Unclosed { at }),
                    Some(_) => Err(self.unexpected()),
                }
            }
            Tok::Name(name) => {
                self.i += 1;
                if self.peek() != Some(&Tok::Open) {
                    return match name.to_ascii_lowercase().as_str() {
                        "t" => Ok(Node::Time),
                        "pi" => Ok(Node::Num(std::f64::consts::PI)),
                        // A message without a field, or a word we don't know.
                        _ => Err(FormulaError::UnknownField { at, name }),
                    };
                }
                let Some((f, least, most)) = func(&name) else {
                    return Err(FormulaError::UnknownFunction { at, name });
                };
                let open = self.at();
                self.i += 1;
                let mut args = Vec::new();
                if self.peek() != Some(&Tok::Close) {
                    loop {
                        args.push(self.compare(depth + 1)?);
                        match self.peek() {
                            Some(Tok::Comma) => self.i += 1,
                            Some(Tok::Close) => break,
                            None => return Err(FormulaError::Unclosed { at: open }),
                            Some(_) => return Err(self.unexpected()),
                        }
                    }
                }
                self.i += 1;
                if args.len() < least || args.len() > most {
                    let want = if least == most {
                        least.to_string()
                    } else {
                        format!("{least}-{most}")
                    };
                    return Err(FormulaError::Args { at, name, want });
                }
                Ok(Node::Call(f, args))
            }
            Tok::Op(_) | Tok::Close | Tok::Comma => Err(self.unexpected()),
        }
    }
}

/// A formula read and checked against nothing yet.
struct Parsed {
    root: Node,
    /// (where it is written, key, field) of each field.
    fields: Vec<(usize, String, String)>,
    params: Vec<(usize, String)>,
}

fn parse(src: &str) -> Result<Parsed, FormulaError> {
    if src.trim().is_empty() {
        return Err(FormulaError::Empty);
    }
    if src.chars().count() > MAX_LEN {
        return Err(FormulaError::TooLong);
    }
    let toks = lex(src)?;
    let mut p = Parser {
        toks: &toks,
        i: 0,
        end: src.chars().count(),
        fields: Vec::new(),
        params: Vec::new(),
    };
    let root = p.compare(0)?;
    if p.i < toks.len() {
        return Err(p.unexpected());
    }
    Ok(Parsed {
        root,
        fields: p.fields,
        params: p.params,
    })
}

/// A value while a formula is worked out: one number, or one per sample.
enum Val {
    One(f64),
    Many(Vec<f64>),
}

impl Val {
    fn at(&self, i: usize) -> f64 {
        match self {
            Val::One(v) => *v,
            Val::Many(v) => v[i],
        }
    }

    fn map(self, f: impl Fn(f64) -> f64) -> Val {
        match self {
            Val::One(v) => Val::One(f(v)),
            Val::Many(mut v) => {
                v.iter_mut().for_each(|x| *x = f(*x));
                Val::Many(v)
            }
        }
    }

    fn many(self, n: usize) -> Vec<f64> {
        match self {
            Val::One(v) => vec![v; n],
            Val::Many(v) => v,
        }
    }
}

fn wrap(v: f64, lo: f64) -> f64 {
    (v - lo).rem_euclid(360.0) + lo
}

fn bin(op: &str, a: f64, b: f64) -> f64 {
    let truth = |x: bool| {
        if a.is_nan() || b.is_nan() {
            f64::NAN
        } else {
            f64::from(u8::from(x))
        }
    };
    match op {
        "+" => a + b,
        "-" => a - b,
        "*" => a * b,
        "/" => a / b,
        "%" => a.rem_euclid(b),
        "^" => a.powf(b),
        "<" => truth(a < b),
        "<=" => truth(a <= b),
        ">" => truth(a > b),
        ">=" => truth(a >= b),
        "==" => truth(a == b),
        _ => truth(a != b),
    }
}

/// How a field is read between two of its samples.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Between {
    /// On a straight line.
    Line,
    /// On a line that takes the short way round, for an angle; the number is
    /// a full turn in the field's unit.
    Turn(f64),
    /// The value of the sample before: there is no mode 3½ between 3 and 4.
    Step,
    /// The same, and also after the last sample: logged when it changes, so
    /// it is still true.
    Hold,
}

/// DataFlash messages ArduPilot writes when something changes, not over and over.
const ON_CHANGE: [&str; 2] = ["MODE", "ARM"];

/// Telemetry fields that hold a mode, a state or a count, by message ("" for any).
const TLOG_STATES: [(&str, &str); 8] = [
    ("HEARTBEAT", ""),
    ("EXTENDED_SYS_STATE", ""),
    ("MISSION_CURRENT", ""),
    ("MISSION_ITEM_REACHED", ""),
    ("", "fix_type"),
    ("", "satellites_visible"),
    ("", "base_mode"),
    ("", "custom_mode"),
];

/// Angles that go round: headings, courses, bearings and roll, as logged by
/// ArduPilot (`ATT.Yaw`, `GPS.GCrs`), PX4 and MAVLink (`VFR_HUD.heading`).
const ROUND: [&str; 21] = [
    "yaw",
    "desyaw",
    "roll",
    "desroll",
    "nav_roll",
    "gcrs",
    "hdg",
    "heading",
    "crs",
    "course",
    "cog",
    "cog_rad",
    "navbrg",
    "targbrg",
    "brg",
    "direction",
    "nav_bearing",
    "target_bearing",
    "yaw_body",
    "roll_body",
    "true_heading",
];

/// A full turn in centidegrees.
const CDEG_TURN: f64 = 36_000.0;

/// A full turn in the unit of `field`, or None when it isn't an angle that
/// goes round. `plain` is what a heading without a unit is in: degrees in a
/// DataFlash log, radians in a ULog, unknown in a telemetry log.
fn full_turn(msg: &str, field: &str, unit: Option<&str>, plain: Option<f64>) -> Option<f64> {
    // `current.yaw` and `q_yaw[0]` by their own name.
    let name = field.rsplit('.').next().unwrap_or(field);
    let name = name.split('[').next().unwrap_or(name);
    if !ROUND.iter().any(|r| name.eq_ignore_ascii_case(r)) {
        return None;
    }
    match unit.map(str::to_ascii_lowercase).as_deref() {
        Some("deg" | "degrees" | "°" | "degheading") => Some(360.0),
        Some("cdeg" | "centideg") => Some(CDEG_TURN),
        Some("rad") => Some(std::f64::consts::TAU),
        Some(_) => None,
        // How fast it turns, under the angle's name (vehicle_rates_setpoint.yaw).
        None if msg.to_ascii_lowercase().contains("rate") => None,
        None => plain,
    }
}

/// Whether a field is a set of flags by its name, whatever its size: the
/// bits between two samples' bits mean nothing.
fn is_flags(field: &str) -> bool {
    let f = field.to_ascii_lowercase();
    // XKF4's filter status and timeouts, SYS_STATUS's sensors.
    matches!(field, "SS" | "TS")
        || ["flag", "mask", "onboard_control_sensors"]
            .iter()
            .any(|w| f.contains(w))
}

/// Between the angles `a` and `b`, `k` of the way (0..1) the short way round.
/// Stays on the scale the two are on: 0..turn, or ± half a turn.
fn turn_between(a: f64, b: f64, k: f64, turn: f64) -> f64 {
    let half = turn / 2.0;
    let d = (b - a + half).rem_euclid(turn) - half;
    let v = a + d * k;
    let lo = if a < 0.0 || b < 0.0 { -half } else { 0.0 };
    if (lo..=lo + turn).contains(&v) {
        v
    } else {
        (v - lo).rem_euclid(turn) + lo
    }
}

/// `col` read at the times `t` (ascending): its own samples, and between them
/// as `how` says. NaN before the first and (but for [`Between::Hold`]) after
/// the last.
fn resample(col: &Column, t: &[f64], how: Between) -> Vec<f64> {
    // MAVLink's "heading unknown" in centidegrees: a gap, as on the graph.
    let known = |v: f64| match how {
        Between::Turn(CDEG_TURN) if v == f64::from(u16::MAX) => f64::NAN,
        _ => v,
    };
    let mut out = Vec::with_capacity(t.len());
    let mut j = 0;
    for &x in t {
        while j < col.t.len() && col.t[j] < x {
            j += 1;
        }
        // col.t[j] is the first sample at or after x.
        let v = if j < col.t.len() && col.t[j] == x {
            // Several samples at one time: the last of them.
            let mut k = j;
            while k + 1 < col.t.len() && col.t[k + 1] == x {
                k += 1;
            }
            known(col.v[k])
        } else if j == 0 {
            f64::NAN
        } else if how == Between::Hold {
            col.v[j - 1]
        } else if j >= col.t.len() {
            f64::NAN
        } else {
            let (t0, t1) = (col.t[j - 1], col.t[j]);
            let (v0, v1) = (known(col.v[j - 1]), known(col.v[j]));
            let k = (x - t0) / (t1 - t0);
            match how {
                Between::Turn(turn) => turn_between(v0, v1, k, turn),
                Between::Step | Between::Hold => v0,
                Between::Line => v0 + (v1 - v0) * k,
            }
        };
        out.push(v);
    }
    out
}

struct Eval<'a> {
    t: &'a [f64],
    fields: &'a [Vec<f64>],
    params: &'a [Vec<f64>],
}

impl Eval<'_> {
    fn run(&self, n: &Node) -> Val {
        match n {
            Node::Num(v) => Val::One(*v),
            Node::Time => Val::Many(self.t.to_vec()),
            Node::Field(i) => Val::Many(self.fields[*i].clone()),
            Node::Param(i) => Val::Many(self.params[*i].clone()),
            Node::Neg(a) => self.run(a).map(|v| -v),
            Node::Bin(op, a, b) => self.zip(self.run(a), self.run(b), |x, y| bin(op, x, y)),
            Node::Call(f, args) => self.call(*f, args),
        }
    }

    fn zip(&self, a: Val, b: Val, f: impl Fn(f64, f64) -> f64) -> Val {
        match (a, b) {
            (Val::One(x), Val::One(y)) => Val::One(f(x, y)),
            (a, b) => Val::Many((0..self.t.len()).map(|i| f(a.at(i), b.at(i))).collect()),
        }
    }

    fn fold(&self, args: &[Node], f: impl Fn(f64, f64) -> f64 + Copy) -> Val {
        let mut it = args.iter().map(|a| self.run(a));
        let first = it.next().unwrap_or(Val::One(f64::NAN));
        it.fold(first, |acc, v| self.zip(acc, v, f))
    }

    fn call(&self, f: Func, args: &[Node]) -> Val {
        use Func::*;
        let one = |g: fn(f64) -> f64| self.run(&args[0]).map(g);
        let t = self.t;
        match f {
            Abs => one(f64::abs),
            Sqrt => one(f64::sqrt),
            Exp => one(f64::exp),
            Ln => one(f64::ln),
            Log10 => one(f64::log10),
            Floor => one(f64::floor),
            Ceil => one(f64::ceil),
            Round => one(f64::round),
            Sign => one(|v| if v == 0.0 { 0.0 } else { v.signum() }),
            Sin => one(f64::sin),
            Cos => one(f64::cos),
            Tan => one(f64::tan),
            Asin => one(f64::asin),
            Acos => one(f64::acos),
            Atan => one(f64::atan),
            Deg => one(f64::to_degrees),
            Rad => one(f64::to_radians),
            Wrap180 => one(|v| wrap(v, -180.0)),
            Wrap360 => one(|v| wrap(v, 0.0)),
            Atan2 => self.zip(self.run(&args[0]), self.run(&args[1]), f64::atan2),
            Min => self.fold(args, f64::min),
            Max => self.fold(args, f64::max),
            // hypot(a, b, c) is the length of (a, b, c).
            Hypot => self.fold(args, f64::hypot),
            Clamp => {
                let (x, lo, hi) = (self.run(&args[0]), self.run(&args[1]), self.run(&args[2]));
                let low = self.zip(x, lo, f64::max);
                self.zip(low, hi, f64::min)
            }
            If => {
                let (c, a, b) = (self.run(&args[0]), self.run(&args[1]), self.run(&args[2]));
                Val::Many(
                    (0..t.len())
                        .map(|i| match c.at(i) {
                            x if x.is_nan() => f64::NAN,
                            x if x != 0.0 => a.at(i),
                            _ => b.at(i),
                        })
                        .collect(),
                )
            }
            Rate | Delta => {
                let v = self.run(&args[0]).many(t.len());
                let mut out = vec![f64::NAN; v.len()];
                // From the last sample that had a value, so a gap in the
                // data gives one slope across it, not a hole.
                let mut prev: Option<usize> = None;
                for i in 0..v.len() {
                    if v[i].is_nan() {
                        continue;
                    }
                    if let Some(p) = prev {
                        let dt = t[i] - t[p];
                        if f == Delta {
                            out[i] = v[i] - v[p];
                        } else if dt > 0.0 {
                            out[i] = (v[i] - v[p]) / dt;
                        }
                    }
                    prev = Some(i);
                }
                Val::Many(out)
            }
            Integ => {
                let v = self.run(&args[0]).many(t.len());
                let mut out = vec![f64::NAN; v.len()];
                let mut sum = 0.0;
                let mut prev: Option<usize> = None;
                for i in 0..v.len() {
                    if v[i].is_nan() {
                        continue;
                    }
                    if let Some(p) = prev {
                        sum += (v[i] + v[p]) / 2.0 * (t[i] - t[p]);
                    }
                    out[i] = sum;
                    prev = Some(i);
                }
                Val::Many(out)
            }
            Avg => {
                let v = self.run(&args[0]).many(t.len());
                let win = self.run(&args[1]);
                let mut out = vec![f64::NAN; v.len()];
                let (mut from, mut sum, mut n) = (0usize, 0.0, 0usize);
                for i in 0..v.len() {
                    if !v[i].is_nan() {
                        sum += v[i];
                        n += 1;
                    }
                    let w = win.at(i);
                    while from < i && t[i] - t[from] > w {
                        if !v[from].is_nan() {
                            sum -= v[from];
                            n -= 1;
                        }
                        from += 1;
                    }
                    if n > 0 && !v[i].is_nan() {
                        out[i] = sum / n as f64;
                    }
                }
                Val::Many(out)
            }
            Lowpass => {
                let v = self.run(&args[0]).many(t.len());
                let hz = self.run(&args[1]);
                let mut out = vec![f64::NAN; v.len()];
                let mut state: Option<(f64, f64)> = None;
                for i in 0..v.len() {
                    if v[i].is_nan() {
                        continue;
                    }
                    let y = match state {
                        Some((y, at)) if hz.at(i) > 0.0 => {
                            let rc = 1.0 / (std::f64::consts::TAU * hz.at(i));
                            let dt = (t[i] - at).max(0.0);
                            y + (v[i] - y) * dt / (rc + dt)
                        }
                        _ => v[i],
                    };
                    out[i] = y;
                    state = Some((y, t[i]));
                }
                Val::Many(out)
            }
        }
    }
}

/// How long before a parameter's change its old value is sampled once more.
const STEP_S: f64 = 1e-6;

impl ReviewLog {
    /// The key of the message a formula names: as written when the log has
    /// it, else the first instance of that name (`GPS` for `GPS[0]`).
    fn formula_key(&self, key: &str) -> Option<String> {
        if self.has(key) {
            return Some(key.to_string());
        }
        (!key.contains('[')).then(|| self.key(key, 0)).flatten()
    }

    /// How the field `field` of message `key` is read between its samples.
    fn between(&self, key: &str, field: &str) -> Between {
        let m = self.info().messages.iter().find(|m| m.key == key);
        let name = m.map_or(key, |m| m.name.as_str());
        let state = match &self.inner {
            Inner::Df(_) if ON_CHANGE.contains(&name) => return Between::Hold,
            Inner::Df(d) => d.is_byte(key, field),
            Inner::Ul(u) => u.is_byte(key, field),
            Inner::Tl(_) => TLOG_STATES
                .iter()
                .any(|(m, f)| (m.is_empty() || *m == name) && (f.is_empty() || *f == field)),
        };
        if state || is_flags(field) {
            return Between::Step;
        }
        let unit = m
            .and_then(|m| m.fields.iter().find(|f| f.name == field))
            .and_then(|f| f.unit.as_deref());
        let plain = match &self.inner {
            Inner::Df(_) => Some(360.0),
            Inner::Ul(_) => Some(std::f64::consts::TAU),
            Inner::Tl(_) => None,
        };
        full_turn(name, field, unit, plain).map_or(Between::Line, Between::Turn)
    }

    /// The columns a parsed formula reads, or the first one the log lacks.
    #[allow(clippy::type_complexity)]
    fn formula_columns(
        &self,
        p: &Parsed,
    ) -> Result<(Vec<(String, Arc<Column>, Between)>, Vec<Column>), FormulaError> {
        let mut fields = Vec::new();
        for (at, key, field) in &p.fields {
            let unknown = || FormulaError::UnknownField {
                at: *at,
                name: format!("{key}.{field}"),
            };
            let k = self.formula_key(key).ok_or_else(unknown)?;
            let col = self.column(&k, field).ok_or_else(unknown)?;
            let how = self.between(&k, field);
            fields.push((format!("{k}.{field}"), col, how));
        }
        let mut params = Vec::new();
        for (at, name) in &p.params {
            let col = self
                .param_column(name)
                .ok_or_else(|| FormulaError::UnknownParam {
                    at: *at,
                    name: name.clone(),
                })?;
            params.push(col);
        }
        if fields.is_empty() && params.is_empty() {
            return Err(FormulaError::NoField);
        }
        Ok((fields, params))
    }

    /// Check a formula against this log without working it out.
    pub fn formula_check(&self, src: &str) -> Result<FormulaInfo, FormulaError> {
        let p = parse(src)?;
        let (fields, _) = self.formula_columns(&p)?;
        Ok(FormulaInfo {
            fields: fields.into_iter().map(|f| f.0).collect(),
            params: p.params.into_iter().map(|p| p.1).collect(),
        })
    }

    /// A formula worked out on every sample.
    pub fn formula(&self, src: &str) -> Result<Column, FormulaError> {
        let p = parse(src)?;
        let (fields, params) = self.formula_columns(&p)?;
        // The times: those of the field logged most often; with parameters
        // only, each change, the moment before it (a parameter steps, a line
        // between two changes would show a ramp) and the end of the log.
        let t: Vec<f64> = match fields.iter().max_by_key(|f| f.1.t.len()) {
            Some(f) => f.1.t.clone(),
            None => {
                let mut t: Vec<f64> = params
                    .iter()
                    .flat_map(|c| c.t.iter().copied())
                    .flat_map(|c| [c - STEP_S, c])
                    .filter(|c| *c >= 0.0)
                    .collect();
                t.push(self.info().duration_s);
                t.sort_by(f64::total_cmp);
                t.dedup();
                t
            }
        };
        let fields: Vec<Vec<f64>> = fields.iter().map(|f| resample(&f.1, &t, f.2)).collect();
        let params: Vec<Vec<f64>> = params
            .iter()
            .map(|c| resample(c, &t, Between::Hold))
            .collect();
        let eval = Eval {
            t: &t,
            fields: &fields,
            params: &params,
        };
        let v = eval.run(&p.root).many(t.len());
        Ok(Column { t, v })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn value(src: &str) -> f64 {
        let p = parse(src).unwrap();
        let e = Eval {
            t: &[0.0],
            fields: &[],
            params: &[],
        };
        e.run(&p.root).at(0)
    }

    #[test]
    fn arithmetic_as_people_write_it() {
        assert_eq!(value("1 + 2 * 3"), 7.0);
        assert_eq!(value("(1 + 2) * 3"), 9.0);
        assert_eq!(value("-2^2"), -4.0);
        assert_eq!(value("2^-1"), 0.5);
        assert_eq!(value("2^3^2"), 512.0);
        assert_eq!(value("10 - 4 - 3"), 3.0);
        assert_eq!(value("7 % 4"), 3.0);
        assert_eq!(value("1.5e3 / 3"), 500.0);
        assert_eq!(value(".5 + .5"), 1.0);
        assert_eq!(value("3 > 2"), 1.0);
        assert_eq!(value("3 <= 2"), 0.0);
        assert_eq!(value("if(2 > 1, 10, 20)"), 10.0);
        assert_eq!(value("hypot(3, 4)"), 5.0);
        assert_eq!(value("hypot(2, 3, 6)"), 7.0);
        assert_eq!(value("max(1, 5, 3)"), 5.0);
        assert_eq!(value("clamp(12, 0, 10)"), 10.0);
        assert_eq!(value("wrap180(270)"), -90.0);
        assert_eq!(value("wrap360(-90)"), 270.0);
        assert!((value("deg(pi)") - 180.0).abs() < 1e-9);
        assert!((value("SQRT(2) × 2 ÷ 2") - 2f64.sqrt()).abs() < 1e-12);
    }

    #[test]
    fn fields_and_parameters_are_found() {
        let p = parse("ATT.DesRoll - ATT.Roll + GPS[1].Spd * $WPNAV_SPEED + ATT.Roll").unwrap();
        let names: Vec<String> = p
            .fields
            .iter()
            .map(|f| format!("{}.{}", f.1, f.2))
            .collect();
        assert_eq!(names, ["ATT.DesRoll", "ATT.Roll", "GPS[1].Spd"]);
        assert_eq!(p.params[0].1, "WPNAV_SPEED");
        let p = parse("actuator_motors.control[0] + NVF[batt_temp].Value").unwrap();
        assert_eq!(p.fields[0].2, "control[0]");
        assert_eq!(p.fields[1].1, "NVF[batt_temp]");
    }

    #[test]
    fn mistakes_say_where() {
        use FormulaError::*;
        assert!(matches!(parse("  ").err(), Some(Empty)));
        assert!(matches!(parse("1 +").err(), Some(Unexpected { at: 3, .. })));
        assert!(matches!(parse("(1 + 2").err(), Some(Unclosed { at: 0 })));
        assert!(matches!(
            parse("1 + * 2").err(),
            Some(Unexpected { at: 4, .. })
        ));
        assert!(matches!(
            parse("foo(1)").err(),
            Some(UnknownFunction { at: 0, .. })
        ));
        assert!(matches!(
            parse("2 + atan2(1)").err(),
            Some(Args { at: 4, .. })
        ));
        assert!(matches!(parse("1 2").err(), Some(Unexpected { at: 2, .. })));
        assert!(matches!(
            parse("ATT + 1").err(),
            Some(UnknownField { at: 0, .. })
        ));
        assert!(matches!(
            parse("1 # 2").err(),
            Some(Unexpected { at: 2, .. })
        ));
        assert!(matches!(parse("GPS[1 + 2").err(), Some(Unclosed { at: 3 })));
        assert!(matches!(parse(&"(".repeat(100)).err(), Some(TooLong)));
        assert!(matches!(parse(&"1+".repeat(300)).err(), Some(TooLong)));
    }

    #[test]
    fn lined_up_in_time() {
        let slow = Column {
            t: vec![0.0, 2.0, 4.0],
            v: vec![0.0, 20.0, 40.0],
        };
        let t = [0.0, 1.0, 2.0, 3.0, 4.0, 5.0];
        let got = resample(&slow, &t, Between::Line);
        assert_eq!(&got[..5], [0.0, 10.0, 20.0, 30.0, 40.0]);
        assert!(got[5].is_nan());
        // A parameter holds its value.
        let held = resample(&slow, &t, Between::Hold);
        assert_eq!(held, [0.0, 0.0, 20.0, 20.0, 40.0, 40.0]);
        assert!(resample(&slow, &[-1.0], Between::Hold)[0].is_nan());
        // A state too, but it isn't known after its last sample.
        let state = resample(&slow, &t, Between::Step);
        assert_eq!(&state[..5], [0.0, 0.0, 20.0, 20.0, 40.0]);
        assert!(state[5].is_nan());
    }

    #[test]
    fn angles_take_the_short_way() {
        let read = |v: [f64; 2], turn: f64| {
            let col = Column {
                t: vec![0.0, 1.0],
                v: v.to_vec(),
            };
            resample(&col, &[0.0, 0.25, 0.75, 1.0], Between::Turn(turn))
        };
        assert_eq!(read([358.0, 2.0], 360.0), [358.0, 359.0, 1.0, 2.0]);
        assert_eq!(read([2.0, 358.0], 360.0), [2.0, 1.0, 359.0, 358.0]);
        assert_eq!(read([10.0, 90.0], 360.0), [10.0, 30.0, 70.0, 90.0]);
        // On ±180, where a telemetry log can have them.
        assert_eq!(read([178.0, -178.0], 360.0), [178.0, 179.0, -179.0, -178.0]);
        assert_eq!(read([-2.0, 2.0], 360.0), [-2.0, -1.0, 1.0, 2.0]);
        // Centidegrees, where 65535 means unknown.
        assert_eq!(read([35_800.0, 200.0], CDEG_TURN)[1..3], [35_900.0, 100.0]);
        let gap = read([65_535.0, 200.0], CDEG_TURN);
        assert!(gap[..3].iter().all(|v| v.is_nan()) && gap[3] == 200.0);

        let tau = std::f64::consts::TAU;
        let turn = |msg, field, unit| full_turn(msg, field, unit, Some(tau));
        assert_eq!(turn("GPS", "GCrs", Some("degheading")), Some(360.0));
        assert_eq!(turn("GPS2_RAW", "cog", Some("cdeg")), Some(CDEG_TURN));
        assert_eq!(turn("vehicle_local_position", "heading", None), Some(tau));
        let triplet = "position_setpoint_triplet";
        assert_eq!(turn(triplet, "current.yaw", None), Some(tau));
        assert_eq!(turn("vehicle_rates_setpoint", "yaw", None), None);
        assert_eq!(turn("RATE", "Yaw", Some("deg/s")), None);
        assert_eq!(turn("ATT", "Pitch", Some("deg")), None);
        assert_eq!(turn("GPS", "Alt", Some("m")), None);
        assert_eq!(full_turn("X", "yaw", None, None), None);
        assert!(is_flags("Flags") && is_flags("SS") && !is_flags("GCrs"));
        assert!(is_flags("onboard_control_sensors_health"));
    }

    #[test]
    fn along_time() {
        let t = [0.0, 1.0, 2.0, 4.0];
        let x = vec![0.0, 2.0, 4.0, 4.0];
        let run = |src: &str| {
            let p = parse(src).unwrap();
            let e = Eval {
                t: &t,
                fields: std::slice::from_ref(&x),
                params: &[],
            };
            e.run(&p.root).many(4)
        };
        let r = run("rate(A.x)");
        assert!(r[0].is_nan());
        assert_eq!(&r[1..], [2.0, 2.0, 0.0]);
        assert_eq!(&run("delta(A.x)")[1..], [2.0, 2.0, 0.0]);
        // Trapezoids: 1, 3, then 2 s at 4.
        assert_eq!(run("integ(A.x)"), [0.0, 1.0, 4.0, 12.0]);
        assert_eq!(run("avg(A.x, 1)"), [0.0, 1.0, 3.0, 4.0]);
        assert_eq!(run("A.x * 2 + t"), [0.0, 5.0, 10.0, 12.0]);
        let l = run("lowpass(A.x, 1000)");
        assert!((l[3] - 4.0).abs() < 0.01 && l[0] == 0.0);
    }
}
