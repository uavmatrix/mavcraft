//! Closing the main window quits the app and ends every link. While a vehicle
//! is armed that can set off its GCS failsafe, so the window asks first, as
//! its Disconnect button does.
//!
//! The question is the window's own. A window that doesn't get to show it (it
//! hangs, or the page crashed) must still close: then the next click goes through.

use std::sync::Mutex;
#[cfg(desktop)]
use std::time::Duration;
use std::time::Instant;

#[cfg(desktop)]
use tauri::Emitter;
use tauri::{AppHandle, Manager, State};

/// How long the window gets to show the question.
#[cfg(desktop)]
const ANSWER_IN: Duration = Duration::from_secs(2);

#[derive(Default)]
pub struct Quit(Mutex<Gate>);

#[derive(Default)]
struct Gate {
    /// When the window was asked to show the question; `None` once it shows.
    asked: Option<Instant>,
    /// The pilot said yes.
    #[cfg_attr(mobile, allow(dead_code))]
    confirmed: bool,
}

#[cfg(desktop)]
#[derive(Debug, PartialEq)]
enum Close {
    Go,
    Ask,
    /// The window was just asked to show the question.
    Wait,
}

#[cfg(desktop)]
impl Gate {
    fn on_close(&mut self, armed: bool, now: Instant) -> Close {
        if !armed || self.confirmed {
            return Close::Go;
        }
        match self.asked {
            Some(t) if now.duration_since(t) < ANSWER_IN => Close::Wait,
            Some(_) => Close::Go,
            None => {
                self.asked = Some(now);
                Close::Ask
            }
        }
    }
}

/// True while any live vehicle is armed, the one in use or another of the
/// fleet. A replayed log doesn't count.
pub fn any_armed(app: &AppHandle) -> bool {
    app.try_state::<crate::AppState>()
        .map(|s| !s.gcs.is_replaying() && s.gcs.fleet().iter().any(|v| v.armed))
        .unwrap_or(false)
}

/// The main window is about to close. False: it must stay open for now.
#[cfg(desktop)]
pub fn may_close(app: &AppHandle) -> bool {
    let armed = any_armed(app);
    let Some(quit) = app.try_state::<Quit>() else {
        return true;
    };
    let close = quit.0.lock().unwrap().on_close(armed, Instant::now());
    if close == Close::Ask {
        // It may be closed from the taskbar while minimized.
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.unminimize();
            let _ = main.set_focus();
        }
        let _ = app.emit_to("main", "quit-asked", ());
    }
    close == Close::Go
}

/// The question is on screen.
#[tauri::command]
pub fn quit_question_shown(quit: State<'_, Quit>) {
    quit.0.lock().unwrap().asked = None;
}

/// The pilot wants to close with a vehicle armed. (A phone closes apps itself.)
#[tauri::command]
pub fn quit_confirmed(app: AppHandle, quit: State<'_, Quit>) {
    quit.0.lock().unwrap().confirmed = true;
    #[cfg(desktop)]
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.close();
    }
    #[cfg(mobile)]
    let _ = app;
}

#[cfg(all(test, desktop))]
mod tests {
    use super::*;

    #[test]
    fn asks_while_armed_and_goes_when_confirmed() {
        let t = Instant::now();
        let mut g = Gate::default();
        assert_eq!(g.on_close(false, t), Close::Go);
        assert_eq!(g.on_close(true, t), Close::Ask);
        // The question shows, and the pilot cancels: the next click asks again.
        g.asked = None;
        assert_eq!(g.on_close(true, t + Duration::from_secs(60)), Close::Ask);
        g.confirmed = true;
        assert_eq!(g.on_close(true, t + Duration::from_secs(60)), Close::Go);
    }

    #[test]
    fn a_window_that_cannot_ask_still_closes() {
        let t = Instant::now();
        let mut g = Gate::default();
        assert_eq!(g.on_close(true, t), Close::Ask);
        // A double click is no answer.
        assert_eq!(
            g.on_close(true, t + Duration::from_millis(300)),
            Close::Wait
        );
        assert_eq!(g.on_close(true, t + Duration::from_secs(3)), Close::Go);
    }
}
