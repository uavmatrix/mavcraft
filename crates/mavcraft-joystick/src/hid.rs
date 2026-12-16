//! Every other joystick on Windows, read as a raw HID device.
//!
//! Flight sticks, throttles, pedals, RC transmitters in USB joystick mode
//! (EdgeTX, OpenTX, Radiomaster, FrSky), PlayStation pads and anything else that
//! describes itself as a HID joystick, gamepad or multi-axis controller. Reading
//! the device's own reports needs no window or focus, unlike
//! Windows.Gaming.Input, which listed devices but gave MavCraft no readings.
//! Xbox-type pads are left to XInput ([`crate::xinput`]).
//!
//! The decoding helpers are plain code, tested on every platform; the device
//! access is Windows only.

/// HID usage pages and usages we read.
pub const PAGE_GENERIC_DESKTOP: u16 = 0x01;
pub const PAGE_SIMULATION: u16 = 0x02;
pub const PAGE_BUTTON: u16 = 0x09;
pub const USAGE_JOYSTICK: u16 = 0x04;
pub const USAGE_GAMEPAD: u16 = 0x05;
pub const USAGE_MULTI_AXIS: u16 = 0x08;
pub const USAGE_HAT: u16 = 0x39;

/// True for a top-level collection that is a game controller.
pub fn is_game_controller(page: u16, usage: u16) -> bool {
    page == PAGE_GENERIC_DESKTOP
        && matches!(usage, USAGE_JOYSTICK | USAGE_GAMEPAD | USAGE_MULTI_AXIS)
}

/// Windows marks the HID side of an XInput pad with `IG_` in its path; XInput
/// reads those.
pub fn is_xinput_path(path: &str) -> bool {
    path.to_ascii_lowercase().contains("ig_")
}

/// The name of a value we show as an axis, or `None` to skip it.
pub fn axis_name(page: u16, usage: u16) -> Option<&'static str> {
    Some(match (page, usage) {
        (PAGE_GENERIC_DESKTOP, 0x30) => "X",
        (PAGE_GENERIC_DESKTOP, 0x31) => "Y",
        (PAGE_GENERIC_DESKTOP, 0x32) => "Z",
        (PAGE_GENERIC_DESKTOP, 0x33) => "Rx",
        (PAGE_GENERIC_DESKTOP, 0x34) => "Ry",
        (PAGE_GENERIC_DESKTOP, 0x35) => "Rz",
        (PAGE_GENERIC_DESKTOP, 0x36) => "Slider",
        (PAGE_GENERIC_DESKTOP, 0x37) => "Dial",
        (PAGE_GENERIC_DESKTOP, 0x38) => "Wheel",
        (PAGE_SIMULATION, 0xBA) => "Rudder",
        (PAGE_SIMULATION, 0xBB) => "Throttle",
        (PAGE_SIMULATION, 0xC4) => "Accelerator",
        (PAGE_SIMULATION, 0xC5) => "Brake",
        (PAGE_SIMULATION, 0xC8) => "Steering",
        _ => return None,
    })
}

/// The value range a field really has. Some descriptors give a max below the
/// min (a 16-bit 0..65535 written as signed); those count as unsigned, full width.
pub fn logical_range(bits: u16, min: i32, max: i32) -> (i64, i64) {
    if max > min {
        (min as i64, max as i64)
    } else {
        let bits = bits.clamp(1, 32) as u32;
        (0, (1i64 << bits) - 1)
    }
}

/// A raw field value as the logical value (sign-extended where the range is signed).
pub fn logical_value(raw: u32, bits: u16, min: i32, max: i32) -> i64 {
    let (lo, _) = logical_range(bits, min, max);
    let bits = bits.clamp(1, 32) as u32;
    if lo < 0 && bits < 32 && raw & (1 << (bits - 1)) != 0 {
        raw as i64 - (1i64 << bits)
    } else if lo < 0 && bits == 32 {
        raw as i32 as i64
    } else {
        raw as i64
    }
}

/// A raw axis value scaled to -1..1 across its logical range.
pub fn scale(raw: u32, bits: u16, min: i32, max: i32) -> f32 {
    let (lo, hi) = logical_range(bits, min, max);
    let v = logical_value(raw, bits, min, max);
    let t = (v - lo) as f64 / (hi - lo) as f64;
    ((t * 2.0 - 1.0) as f32).clamp(-1.0, 1.0)
}

/// A hat switch as (x, y): right and up are +1, centred (0, 0).
/// Handles 8-way (8 positions) and 4-way (4 positions) hats; anything outside
/// the range is the centre.
pub fn hat(raw: u32, bits: u16, min: i32, max: i32) -> (f32, f32) {
    const X: [f32; 8] = [0.0, 1.0, 1.0, 1.0, 0.0, -1.0, -1.0, -1.0];
    const Y: [f32; 8] = [1.0, 1.0, 0.0, -1.0, -1.0, -1.0, 0.0, 1.0];
    let (lo, hi) = logical_range(bits, min, max);
    let v = logical_value(raw, bits, min, max);
    if v < lo || v > hi {
        return (0.0, 0.0);
    }
    let pos = (v - lo) as usize;
    let dir = match hi - lo + 1 {
        8 => pos,
        4 => pos * 2,
        _ => return (0.0, 0.0),
    };
    if dir > 7 {
        return (0.0, 0.0);
    }
    (X[dir], Y[dir])
}

/// The name for a device Windows gave none.
pub fn fallback_name(vendor: u16, product: u16) -> String {
    format!("USB joystick {vendor:04X}:{product:04X}")
}

/// The device key: vendor and product, numbered later for a second of the same.
pub fn key(vendor: u16, product: u16) -> String {
    format!("hid:{vendor:04x}:{product:04x}")
}

#[cfg(windows)]
pub use self::sys::Hid;

/// Elsewhere gilrs reads every joystick; this finds none.
#[cfg(not(windows))]
#[derive(Default)]
pub struct Hid;

#[cfg(not(windows))]
impl Hid {
    pub fn new() -> Self {
        Hid
    }
    pub fn poll(&mut self) {}
    pub fn ids(&self) -> Vec<(u16, u16)> {
        Vec::new()
    }
    pub fn devices(&self) -> Vec<crate::xinput::Found> {
        Vec::new()
    }
}

#[cfg(windows)]
mod sys {
    use super::*;
    use crate::input::{RawDevice, RawInput};
    use crate::xinput::Found;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    use windows_sys::Win32::Devices::DeviceAndDriverInstallation::{
        SetupDiDestroyDeviceInfoList, SetupDiEnumDeviceInterfaces, SetupDiGetClassDevsW,
        SetupDiGetDeviceInterfaceDetailW, DIGCF_DEVICEINTERFACE, DIGCF_PRESENT, HDEVINFO,
        SP_DEVICE_INTERFACE_DATA, SP_DEVICE_INTERFACE_DETAIL_DATA_W,
    };
    use windows_sys::Win32::Devices::HumanInterfaceDevice::{
        HidD_FreePreparsedData, HidD_GetAttributes, HidD_GetHidGuid, HidD_GetPreparsedData,
        HidD_GetProductString, HidP_GetButtonCaps, HidP_GetCaps, HidP_GetUsageValue,
        HidP_GetUsages, HidP_GetValueCaps, HidP_Input, HIDD_ATTRIBUTES, HIDP_BUTTON_CAPS,
        HIDP_CAPS, HIDP_STATUS_SUCCESS, HIDP_VALUE_CAPS, PHIDP_PREPARSED_DATA,
    };
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_IO_PENDING, GENERIC_READ, HANDLE, INVALID_HANDLE_VALUE,
        WAIT_OBJECT_0,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, ReadFile, FILE_FLAG_OVERLAPPED, FILE_SHARE_READ, FILE_SHARE_WRITE,
        OPEN_EXISTING,
    };
    use windows_sys::Win32::System::Threading::{CreateEventW, WaitForSingleObject};
    use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};

    /// How often to look for newly plugged devices.
    const SCAN_EVERY: Duration = Duration::from_secs(2);

    /// A value field we read.
    struct Value {
        page: u16,
        usage: u16,
        link: u16,
        report: u8,
        bits: u16,
        min: i32,
        max: i32,
        /// Index into the axes (a hat fills two).
        axis: usize,
        hat: bool,
    }

    /// A button we read.
    struct Button {
        page: u16,
        usage: u16,
        report: u8,
    }

    struct Layout {
        values: Vec<Value>,
        buttons: Vec<Button>,
        /// Distinct (page, link collection) pairs that carry buttons.
        button_pages: Vec<(u16, u16)>,
        report_len: usize,
        uses_report_ids: bool,
    }

    /// One opened device, read on its own thread.
    struct Open {
        path: String,
        vendor: u16,
        product: u16,
        name: String,
        state: Arc<Mutex<(Vec<RawInput>, Vec<RawInput>)>>,
        alive: Arc<AtomicBool>,
        stop: Arc<AtomicBool>,
    }

    impl Drop for Open {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
        }
    }

    /// The HID joysticks, and which device paths could not be read.
    #[derive(Default)]
    pub struct Hid {
        open: Vec<Open>,
        /// Paths we tried and could not use, so they are not retried every scan.
        skipped: HashMap<String, Instant>,
        scanned: Option<Instant>,
    }

    impl Hid {
        pub fn new() -> Self {
            Self::default()
        }

        /// Drop unplugged devices and, every couple of seconds, open new ones.
        pub fn poll(&mut self) {
            self.open.retain(|o| o.alive.load(Ordering::SeqCst));
            if self.scanned.is_some_and(|t| t.elapsed() < SCAN_EVERY) {
                return;
            }
            self.scanned = Some(Instant::now());
            // A path that failed is tried again after a while (it may be busy).
            self.skipped
                .retain(|_, t| t.elapsed() < Duration::from_secs(30));
            for path in paths() {
                if is_xinput_path(&path)
                    || self.open.iter().any(|o| o.path == path)
                    || self.skipped.contains_key(&path)
                {
                    continue;
                }
                match open(&path) {
                    Some(o) => {
                        log::info!(
                            "joystick: reading {} ({:04x}:{:04x}) as HID",
                            o.name,
                            o.vendor,
                            o.product
                        );
                        self.open.push(o);
                    }
                    None => {
                        self.skipped.insert(path, Instant::now());
                    }
                }
            }
        }

        /// Vendor and product ids of the devices read here.
        pub fn ids(&self) -> Vec<(u16, u16)> {
            self.open.iter().map(|o| (o.vendor, o.product)).collect()
        }

        pub fn devices(&self) -> Vec<Found> {
            self.open
                .iter()
                .map(|o| {
                    let (axes, buttons) = o.state.lock().unwrap().clone();
                    Found {
                        base_key: key(o.vendor, o.product),
                        device: RawDevice {
                            key: String::new(),
                            name: o.name.clone(),
                            axes,
                            buttons,
                            gamepad: None,
                            needs_focus: false,
                        },
                    }
                })
                .collect()
        }
    }

    fn wide(s: &[u16]) -> String {
        let end = s.iter().position(|c| *c == 0).unwrap_or(s.len());
        String::from_utf16_lossy(&s[..end])
    }

    /// Paths of every present HID interface.
    fn paths() -> Vec<String> {
        let mut out = Vec::new();
        unsafe {
            let mut guid = std::mem::zeroed();
            HidD_GetHidGuid(&mut guid);
            let set = SetupDiGetClassDevsW(
                &guid,
                std::ptr::null(),
                std::ptr::null_mut(),
                DIGCF_PRESENT | DIGCF_DEVICEINTERFACE,
            );
            if set == INVALID_HANDLE_VALUE as HDEVINFO {
                return out;
            }
            let mut i = 0;
            loop {
                let mut data: SP_DEVICE_INTERFACE_DATA = std::mem::zeroed();
                data.cbSize = std::mem::size_of::<SP_DEVICE_INTERFACE_DATA>() as u32;
                if SetupDiEnumDeviceInterfaces(set, std::ptr::null(), &guid, i, &mut data) == 0 {
                    break;
                }
                i += 1;
                let mut need = 0u32;
                SetupDiGetDeviceInterfaceDetailW(
                    set,
                    &data,
                    std::ptr::null_mut(),
                    0,
                    &mut need,
                    std::ptr::null_mut(),
                );
                if need == 0 {
                    continue;
                }
                // u32 words keep the buffer aligned for the struct.
                let mut buf = vec![0u32; (need as usize).div_ceil(4) + 1];
                let detail = buf.as_mut_ptr() as *mut SP_DEVICE_INTERFACE_DETAIL_DATA_W;
                (*detail).cbSize = std::mem::size_of::<SP_DEVICE_INTERFACE_DETAIL_DATA_W>() as u32;
                if SetupDiGetDeviceInterfaceDetailW(
                    set,
                    &data,
                    detail,
                    need,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                ) == 0
                {
                    continue;
                }
                let start = std::ptr::addr_of!((*detail).DevicePath) as *const u16;
                let max = (need as usize - 4) / 2;
                let s = std::slice::from_raw_parts(start, max);
                out.push(wide(s));
            }
            SetupDiDestroyDeviceInfoList(set);
        }
        out
    }

    struct Handle(HANDLE);
    // SAFETY: a file handle can be used from any thread.
    unsafe impl Send for Handle {}
    impl Drop for Handle {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }

    struct Preparsed(PHIDP_PREPARSED_DATA);
    unsafe impl Send for Preparsed {}
    impl Drop for Preparsed {
        fn drop(&mut self) {
            unsafe { HidD_FreePreparsedData(self.0) };
        }
    }

    /// Open a path if it is a game controller, and start reading it.
    fn open(path: &str) -> Option<Open> {
        let wpath: Vec<u16> = path.encode_utf16().chain(Some(0)).collect();
        // SAFETY: plain Win32 calls on handles and buffers we own.
        unsafe {
            let h = CreateFileW(
                wpath.as_ptr(),
                GENERIC_READ,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                std::ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_OVERLAPPED,
                std::ptr::null_mut(),
            );
            if h == INVALID_HANDLE_VALUE {
                return None;
            }
            let h = Handle(h);
            let mut pp: PHIDP_PREPARSED_DATA = 0;
            if !HidD_GetPreparsedData(h.0, &mut pp) {
                return None;
            }
            let pp = Preparsed(pp);
            let mut caps: HIDP_CAPS = std::mem::zeroed();
            if HidP_GetCaps(pp.0, &mut caps) != HIDP_STATUS_SUCCESS {
                return None;
            }
            if !is_game_controller(caps.UsagePage, caps.Usage) {
                return None;
            }
            let mut attr: HIDD_ATTRIBUTES = std::mem::zeroed();
            attr.Size = std::mem::size_of::<HIDD_ATTRIBUTES>() as u32;
            HidD_GetAttributes(h.0, &mut attr);
            let mut name_buf = [0u16; 128];
            let name = if HidD_GetProductString(
                h.0,
                name_buf.as_mut_ptr() as *mut _,
                (name_buf.len() * 2) as u32,
            ) {
                wide(&name_buf).trim().to_string()
            } else {
                String::new()
            };
            let name = if name.is_empty() {
                fallback_name(attr.VendorID, attr.ProductID)
            } else {
                name
            };
            let (layout, axes, buttons) = layout(pp.0, &caps)?;
            let state = Arc::new(Mutex::new((axes, buttons)));
            let alive = Arc::new(AtomicBool::new(true));
            let stop = Arc::new(AtomicBool::new(false));
            let (st, al, sp) = (state.clone(), alive.clone(), stop.clone());
            let label = name.clone();
            std::thread::Builder::new()
                .name("joystick-hid".into())
                .spawn(move || {
                    read_loop(&h, &pp, &layout, &st, &sp);
                    log::info!("joystick: {label} stopped reporting");
                    al.store(false, Ordering::SeqCst);
                })
                .ok()?;
            Some(Open {
                path: path.to_string(),
                vendor: attr.VendorID,
                product: attr.ProductID,
                name,
                state,
                alive,
                stop,
            })
        }
    }

    /// The device's axes and buttons from its descriptor.
    unsafe fn layout(
        pp: PHIDP_PREPARSED_DATA,
        caps: &HIDP_CAPS,
    ) -> Option<(Layout, Vec<RawInput>, Vec<RawInput>)> {
        let mut values = Vec::new();
        let mut axes: Vec<RawInput> = Vec::new();
        let mut n = caps.NumberInputValueCaps;
        if n > 0 {
            let mut vc: Vec<HIDP_VALUE_CAPS> = (0..n).map(|_| std::mem::zeroed()).collect();
            if HidP_GetValueCaps(HidP_Input, vc.as_mut_ptr(), &mut n, pp) == HIDP_STATUS_SUCCESS {
                vc.truncate(n as usize);
                for c in &vc {
                    let (lo, hi) = if c.IsRange {
                        (c.Anonymous.Range.UsageMin, c.Anonymous.Range.UsageMax)
                    } else {
                        (c.Anonymous.NotRange.Usage, c.Anonymous.NotRange.Usage)
                    };
                    for usage in lo..=hi {
                        let hat = c.UsagePage == PAGE_GENERIC_DESKTOP && usage == USAGE_HAT;
                        let label = if hat {
                            "Hat"
                        } else {
                            match axis_name(c.UsagePage, usage) {
                                Some(l) => l,
                                None => continue,
                            }
                        };
                        let first = axes.len();
                        let mut push = |label: String, value: f32| {
                            let id = format!("a{}", axes.len());
                            axes.push(RawInput { id, label, value });
                        };
                        if hat {
                            push(format!("{label}X"), 0.0);
                            push(format!("{label}Y"), 0.0);
                        } else {
                            push(label.to_string(), 0.0);
                        }
                        values.push(Value {
                            page: c.UsagePage,
                            usage,
                            link: c.LinkCollection,
                            report: c.ReportID,
                            bits: c.BitSize,
                            min: c.LogicalMin,
                            max: c.LogicalMax,
                            axis: first,
                            hat,
                        });
                    }
                }
            }
        }
        let mut buttons_l = Vec::new();
        let mut buttons: Vec<RawInput> = Vec::new();
        let mut button_pages: Vec<(u16, u16)> = Vec::new();
        let mut n = caps.NumberInputButtonCaps;
        if n > 0 {
            let mut bc: Vec<HIDP_BUTTON_CAPS> = (0..n).map(|_| std::mem::zeroed()).collect();
            if HidP_GetButtonCaps(HidP_Input, bc.as_mut_ptr(), &mut n, pp) == HIDP_STATUS_SUCCESS {
                bc.truncate(n as usize);
                for c in &bc {
                    if c.UsagePage != PAGE_BUTTON {
                        continue;
                    }
                    let (lo, hi) = if c.IsRange {
                        (c.Anonymous.Range.UsageMin, c.Anonymous.Range.UsageMax)
                    } else {
                        (c.Anonymous.NotRange.Usage, c.Anonymous.NotRange.Usage)
                    };
                    if !button_pages.contains(&(c.UsagePage, c.LinkCollection)) {
                        button_pages.push((c.UsagePage, c.LinkCollection));
                    }
                    for usage in lo..=hi.min(lo.saturating_add(127)) {
                        if buttons_l
                            .iter()
                            .any(|b: &Button| b.page == c.UsagePage && b.usage == usage)
                        {
                            continue;
                        }
                        buttons.push(RawInput {
                            id: format!("b{}", buttons.len()),
                            label: String::new(),
                            value: 0.0,
                        });
                        buttons_l.push(Button {
                            page: c.UsagePage,
                            usage,
                            report: c.ReportID,
                        });
                    }
                }
            }
        }
        if axes.is_empty() && buttons.is_empty() {
            return None;
        }
        let uses_report_ids =
            values.iter().any(|v| v.report != 0) || buttons_l.iter().any(|b| b.report != 0);
        Some((
            Layout {
                values,
                buttons: buttons_l,
                button_pages,
                report_len: caps.InputReportByteLength as usize,
                uses_report_ids,
            },
            axes,
            buttons,
        ))
    }

    /// Read reports until the device goes away or we are told to stop.
    fn read_loop(
        h: &Handle,
        pp: &Preparsed,
        l: &Layout,
        state: &Mutex<(Vec<RawInput>, Vec<RawInput>)>,
        stop: &AtomicBool,
    ) {
        let mut buf = vec![0u8; l.report_len.max(1)];
        let mut pressed = vec![0u16; l.buttons.len().max(1)];
        // SAFETY: the OVERLAPPED and buffer outlive every read; a pending read
        // is cancelled and waited for before they are dropped.
        unsafe {
            let event = CreateEventW(std::ptr::null(), 1, 0, std::ptr::null());
            if event.is_null() {
                return;
            }
            let event = Handle(event);
            loop {
                let mut ov: OVERLAPPED = std::mem::zeroed();
                ov.hEvent = event.0;
                let mut got = 0u32;
                let ok = ReadFile(
                    h.0,
                    buf.as_mut_ptr(),
                    buf.len() as u32,
                    std::ptr::null_mut(),
                    &mut ov,
                );
                if ok == 0 && GetLastError() != ERROR_IO_PENDING {
                    return;
                }
                // Wait for the report, checking now and then whether to stop.
                loop {
                    if WaitForSingleObject(event.0, 250) == WAIT_OBJECT_0 {
                        break;
                    }
                    if stop.load(Ordering::SeqCst) {
                        CancelIoEx(h.0, &ov);
                        GetOverlappedResult(h.0, &ov, &mut got, 1);
                        return;
                    }
                }
                if GetOverlappedResult(h.0, &ov, &mut got, 0) == 0 {
                    return;
                }
                if stop.load(Ordering::SeqCst) {
                    return;
                }
                let report = &mut buf[..got as usize];
                if report.is_empty() {
                    continue;
                }
                decode(pp.0, l, report, &mut pressed, state);
            }
        }
    }

    unsafe fn decode(
        pp: PHIDP_PREPARSED_DATA,
        l: &Layout,
        report: &mut [u8],
        pressed: &mut [u16],
        state: &Mutex<(Vec<RawInput>, Vec<RawInput>)>,
    ) {
        let id = if l.uses_report_ids { report[0] } else { 0 };
        let mut st = state.lock().unwrap();
        let (axes, buttons) = &mut *st;
        for v in &l.values {
            if v.report != id {
                continue;
            }
            let mut raw = 0u32;
            if HidP_GetUsageValue(
                HidP_Input,
                v.page,
                v.link,
                v.usage,
                &mut raw,
                pp,
                report.as_ptr(),
                report.len() as u32,
            ) != HIDP_STATUS_SUCCESS
            {
                continue;
            }
            if v.hat {
                let (x, y) = hat(raw, v.bits, v.min, v.max);
                axes[v.axis].value = x;
                axes[v.axis + 1].value = y;
            } else {
                axes[v.axis].value = scale(raw, v.bits, v.min, v.max);
            }
        }
        if l.buttons.iter().any(|b| b.report == id) {
            let mut down: Vec<u16> = Vec::new();
            for &(page, link) in &l.button_pages {
                let mut len = pressed.len() as u32;
                if HidP_GetUsages(
                    HidP_Input,
                    page,
                    link,
                    pressed.as_mut_ptr(),
                    &mut len,
                    pp,
                    report.as_mut_ptr(),
                    report.len() as u32,
                ) == HIDP_STATUS_SUCCESS
                {
                    down.extend_from_slice(&pressed[..len as usize]);
                }
            }
            for (i, b) in l.buttons.iter().enumerate() {
                if b.report == id {
                    buttons[i].value = if down.contains(&b.usage) { 1.0 } else { 0.0 };
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scales_unsigned_and_signed_ranges() {
        // 11-bit 0..2047 (EdgeTX transmitters).
        assert_eq!(scale(0, 11, 0, 2047), -1.0);
        assert_eq!(scale(2047, 11, 0, 2047), 1.0);
        assert!(scale(1024, 11, 0, 2047).abs() < 0.001);
        // 8-bit 0..255 (PlayStation pads, cheap pads).
        assert!(scale(128, 8, 0, 255).abs() < 0.01);
        // Signed 16-bit -32768..32767, the raw field is two's complement.
        assert_eq!(scale(0x8000, 16, -32768, 32767), -1.0);
        assert_eq!(scale(0x7fff, 16, -32768, 32767), 1.0);
        assert!(scale(0, 16, -32768, 32767).abs() < 0.001);
        // Signed 8-bit -127..127.
        assert_eq!(scale(0x81, 8, -127, 127), -1.0);
    }

    #[test]
    fn a_broken_max_counts_as_unsigned_full_width() {
        // 0..65535 written as LogicalMax -1.
        assert_eq!(scale(0, 16, 0, -1), -1.0);
        assert_eq!(scale(65535, 16, 0, -1), 1.0);
    }

    #[test]
    fn hats() {
        // 8-way, 0..7, null outside.
        assert_eq!(hat(0, 4, 0, 7), (0.0, 1.0));
        assert_eq!(hat(2, 4, 0, 7), (1.0, 0.0));
        assert_eq!(hat(5, 4, 0, 7), (-1.0, -1.0));
        assert_eq!(hat(8, 4, 0, 7), (0.0, 0.0));
        assert_eq!(hat(15, 4, 0, 7), (0.0, 0.0));
        // 8-way, 1..8 with 0 as centre.
        assert_eq!(hat(1, 4, 1, 8), (0.0, 1.0));
        assert_eq!(hat(0, 4, 1, 8), (0.0, 0.0));
        // 4-way.
        assert_eq!(hat(1, 2, 0, 3), (1.0, 0.0));
        assert_eq!(hat(3, 2, 0, 3), (-1.0, 0.0));
    }

    #[test]
    fn which_devices() {
        assert!(is_game_controller(1, 4));
        assert!(is_game_controller(1, 5));
        assert!(is_game_controller(1, 8));
        assert!(!is_game_controller(1, 2)); // mouse
        assert!(!is_game_controller(1, 6)); // keyboard
        assert!(is_xinput_path(r"\\?\hid#vid_045e&pid_028e&ig_00#7&1a2b"));
        assert!(!is_xinput_path(r"\\?\hid#vid_1209&pid_4f54#7&1a2b"));
        assert_eq!(axis_name(1, 0x35), Some("Rz"));
        assert_eq!(axis_name(2, 0xBB), Some("Throttle"));
        assert_eq!(axis_name(1, 0x39), None);
        assert_eq!(axis_name(0xff00, 1), None);
    }

    #[test]
    fn names_and_keys() {
        assert_eq!(fallback_name(0x1209, 0x4f54), "USB joystick 1209:4F54");
        assert_eq!(key(0x1209, 0x4f54), "hid:1209:4f54");
    }
}
