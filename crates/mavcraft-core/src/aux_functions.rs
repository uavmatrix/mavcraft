//! Which ArduPilot vehicles have each RC aux function (RCn_OPTION), for
//! MAV_CMD_DO_AUX_FUNCTION. Mirrors `app/src/lib/apFunctions.ts` (a UI test
//! checks the two agree). Letters: C copter, P plane, R rover/boat, S sub,
//! B blimp, T tracker, * every vehicle.

use crate::autopilot::{Firmware, VehicleClass};

pub const AUX_VEHICLES: &[(u16, &str)] = &[
    (0, "BCPRS"),    // Do Nothing
    (2, "C"),        // FLIP Mode
    (3, "C"),        // Simple Mode
    (4, "CPR"),      // RTL
    (5, "C"),        // Save Trim
    (7, "CR"),       // Save WP
    (9, "CPRS"),     // Camera Trigger
    (10, "C"),       // RangeFinder Enable
    (11, "CPRS"),    // Fence Enable
    (13, "C"),       // Super Simple Mode
    (14, "C"),       // Acro Trainer
    (15, "C"),       // Sprayer Enable
    (16, "CPR"),     // AUTO Mode
    (17, "C"),       // AUTOTUNE Mode
    (18, "BC"),      // LAND Mode
    (19, "CR"),      // Gripper
    (21, "C"),       // Parachute Enable
    (22, "CP"),      // Parachute Release
    (23, "C"),       // Parachute 3pos
    (24, "CPRS"),    // Auto Mission Reset
    (25, "C"),       // AttCon Feed Forward
    (26, "C"),       // AttCon Accel Limits
    (27, "CPRS"),    // Retract Mount1
    (28, "CPRS"),    // Relay1 On/Off
    (29, "CP"),      // Landing Gear
    (30, "CPR"),     // Lost Copter Sound
    (31, "CPRS"),    // Motor Emergency Stop
    (32, "C"),       // Motor Interlock
    (33, "C"),       // BRAKE Mode
    (34, "CPRS"),    // Relay2 On/Off
    (35, "CPRS"),    // Relay3 On/Off
    (36, "CPRS"),    // Relay4 On/Off
    (37, "C"),       // THROW Mode
    (38, "CP"),      // ADSB Avoidance Enable
    (39, "C"),       // PrecLoiter Enable
    (40, "CR"),      // Proximity Avoidance Enable
    (42, "CR"),      // SMARTRTL Mode
    (43, "CP"),      // InvertedFlight Enable
    (44, "C"),       // Winch Enable
    (45, "C"),       // Winch Control
    (46, "BCPRS"),   // RC Override Enable
    (47, "C"),       // User Function 1
    (48, "C"),       // User Function 2
    (49, "C"),       // User Function 3
    (50, "R"),       // LearnCruise Speed
    (51, "PR"),      // MANUAL Mode
    (52, "CPR"),     // ACRO Mode
    (53, "R"),       // STEERING Mode
    (54, "R"),       // HOLD Mode
    (55, "CPR"),     // GUIDED Mode
    (56, "CPR"),     // LOITER Mode
    (57, "CR"),      // FOLLOW Mode
    (58, "CPRS"),    // Clear Waypoints
    (59, "R"),       // Simple Mode
    (60, "C"),       // ZigZag Mode
    (61, "C"),       // ZigZag SaveWP
    (62, "CPRS"),    // Compass Learn
    (63, "R"),       // Sailboat Tack
    (64, "P"),       // Reverse Throttle
    (65, "BCPRS"),   // GPS Disable
    (66, "CPRS"),    // Relay5 On/Off
    (67, "CPRS"),    // Relay6 On/Off
    (68, "C"),       // STABILIZE Mode
    (69, "C"),       // POSHOLD Mode
    (70, "C"),       // ALTHOLD Mode
    (71, "C"),       // FLOWHOLD Mode
    (72, "CPR"),     // CIRCLE Mode
    (73, "C"),       // DRIFT Mode
    (74, "R"),       // Sailboat motoring 3pos
    (75, "C"),       // SurfaceTrackingUpDown
    (76, "C"),       // STANDBY Mode
    (77, "P"),       // TAKEOFF Mode
    (78, "CPRS"),    // RunCam Control
    (79, "CPRS"),    // RunCam OSD Control
    (80, "CR"),      // VisOdom Align
    (81, "BCPRS"),   // Disarm
    (82, "P"),       // QAssist 3pos
    (83, "C"),       // ZigZag Auto
    (84, "CP"),      // AirMode
    (85, "CP"),      // Generator
    (86, "P"),       // Non Auto Terrain Follow Disable
    (87, "P"),       // Crow Select
    (88, "P"),       // Soaring Enable
    (89, "P"),       // Landing Flare
    (90, "BCPRS"),   // EKF Source Set
    (91, "P"),       // Airspeed Ratio Calibration
    (92, "P"),       // FBWA Mode
    (94, "CPRS"),    // VTX Power
    (95, "P"),       // FBWA taildragger takeoff mode
    (96, "P"),       // Trigger re-reading of mode switch
    (97, "R"),       // Windvane home heading direction offset
    (98, "P"),       // TRAINING Mode
    (99, "C"),       // AUTO RTL
    (100, "BCPRS"),  // KillIMU1
    (101, "BCPRS"),  // KillIMU2
    (102, "CPRS"),   // Camera Mode Toggle
    (103, "BCPRST"), // EKF lane switch attempt
    (104, "BCPRST"), // EKF yaw reset
    (105, "CPRS"),   // GPS Disable Yaw
    (106, "PR"),     // Disable Airspeed Use
    (107, "P"),      // Enable FW Autotune
    (108, "P"),      // QRTL Mode
    (109, "CP"),     // use Custom Controller
    (110, "BCPRS"),  // KillIMU3
    (111, "BCPRS"),  // Loweheiser starter
    (112, "BCPRST"), // SwitchExternalAHRS
    (113, "CPRS"),   // Retract Mount2
    (150, "P"),      // CRUISE Mode
    (151, "C"),      // TURTLE Mode
    (152, "C"),      // SIMPLE heading reset
    (153, "BCPRS"),  // ArmDisarm
    (154, "CP"),     // ArmDisarm with AirMode
    (155, "PR"),     // Set steering trim to current servo and RC
    (156, "R"),      // Torqeedo Clear Err
    (157, "P"),      // Force-enable Glide failsafe action
    (158, "CP"),     // Optflow Calibration
    (159, "C"),      // Force IS_Flying
    (160, "P"),      // Weathervane Enable
    (161, "C"),      // Turbine Start(heli)
    (162, "CPR"),    // FFT Tune
    (163, "CPRS"),   // Mount Yaw Lock
    (164, "BCPRS"),  // Pause Stream Logging
    (165, "CPRS"),   // Arm/Emergency Motor Stop
    (166, "BCPRS"),  // Camera Record Video
    (167, "BCPRS"),  // Camera Zoom
    (168, "BCPRS"),  // Camera Manual Focus
    (169, "BCPRS"),  // Camera Auto Focus
    (170, "P"),      // QSTABILIZE Mode
    (171, "BCPR"),   // Calibrate Compasses
    (172, "BCPR"),   // Battery MPPT Enable
    (173, "P"),      // Plane AUTO Mode Landing Abort
    (174, "BCPRS"),  // Camera Image Tracking
    (175, "BCPRS"),  // Camera Lens
    (176, "P"),      // Quadplane Fwd Throttle Override enable
    (177, "BCPRS"),  // Mount LRF enable
    (178, "C"),      // FlightMode Pause/Resume
    (179, "P"),      // ICEngine start / stop
    (180, "CP"),     // Test autotuned gains after tune is complete
    (181, "P"),      // QuickTune
    (182, "C"),      // AHRS AutoTrim
    (183, "P"),      // AUTOLAND mode
    (184, "P"),      // System ID Chirp
    (185, "BCPRS"),  // Mount Roll/Pitch Lock
    (186, "BCPRS"),  // Mount POI Lock
    (187, "BCPRS"),  // EKF Reset
    (201, "R"),      // Roll
    (202, "R"),      // Pitch
    (207, "R"),      // MainSail
    (208, "PR"),     // Flap
    (209, "P"),      // VTOL Forward Throttle
    (210, "P"),      // Airbrakes
    (211, "R"),      // Walking Height
    (212, "CPRS"),   // Mount1 Roll
    (213, "CPRS"),   // Mount1 Pitch
    (214, "CPRS"),   // Mount1 Yaw
    (215, "CPRS"),   // Mount2 Roll
    (216, "CPRS"),   // Mount2 Pitch
    (217, "CPRS"),   // Mount2 Yaw
    (218, "BCPRS"),  // Loweheiser throttle
    (219, "C"),      // Transmitter Tuning
    (300, "*"),      // Scripting1
    (301, "*"),      // Scripting2
    (302, "*"),      // Scripting3
    (303, "*"),      // Scripting4
    (304, "*"),      // Scripting5
    (305, "*"),      // Scripting6
    (306, "*"),      // Scripting7
    (307, "*"),      // Scripting8
    (308, "*"),      // Scripting9
    (309, "*"),      // Scripting10
    (310, "*"),      // Scripting11
    (311, "*"),      // Scripting12
    (312, "*"),      // Scripting13
    (313, "*"),      // Scripting14
    (314, "*"),      // Scripting15
    (315, "*"),      // Scripting16
    (316, "*"),      // Stop-Restart Scripting
];

/// Whether aux function `function` exists on this vehicle. Unknown functions
/// and unknown vehicles are refused, never sent on the chance they mean the same.
pub fn aux_allowed(fw: Firmware, class: VehicleClass, function: u16) -> bool {
    if fw != Firmware::ArduPilot {
        return false;
    }
    let letter = match class {
        VehicleClass::Copter => 'C',
        VehicleClass::Plane => 'P',
        VehicleClass::Rover | VehicleClass::Boat => 'R',
        VehicleClass::Sub => 'S',
        VehicleClass::Other => return false,
    };
    AUX_VEHICLES
        .iter()
        .find(|(v, _)| *v == function)
        .is_some_and(|(_, l)| *l == "*" || l.contains(letter))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The UI offers aux functions from its own copy (apFunctions.ts); the
    /// core refuses anything not in this one. They must be the same table.
    #[test]
    fn matches_the_ui_table() {
        let ts = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../app/src/lib/apFunctions.ts"
        ))
        .unwrap();
        let body = &ts[ts.find("export const AUX_FUNCTIONS").unwrap()..];
        let mut ui = Vec::new();
        for line in body.lines() {
            let l = line.trim();
            if let Some(rest) = l.strip_prefix('[') {
                let parts: Vec<&str> = rest.trim_end_matches("],").split(", ").collect();
                if parts.len() >= 3 {
                    if let Ok(v) = parts[0].parse::<u16>() {
                        let letters = parts[parts.len() - 1].trim_matches('"').to_string();
                        ui.push((v, letters));
                    }
                }
            }
        }
        let core: Vec<(u16, String)> = AUX_VEHICLES
            .iter()
            .map(|(v, l)| (*v, l.to_string()))
            .collect();
        assert_eq!(core, ui);
    }

    #[test]
    fn per_vehicle() {
        let ap = Firmware::ArduPilot;
        // FLIP is a Copter mode.
        assert!(aux_allowed(ap, VehicleClass::Copter, 2));
        assert!(!aux_allowed(ap, VehicleClass::Plane, 2));
        assert!(!aux_allowed(ap, VehicleClass::Rover, 2));
        // RTL exists on Copter, Plane and Rover, not Sub.
        for c in [
            VehicleClass::Copter,
            VehicleClass::Plane,
            VehicleClass::Rover,
            VehicleClass::Boat,
        ] {
            assert!(aux_allowed(ap, c, 4));
        }
        assert!(!aux_allowed(ap, VehicleClass::Sub, 4));
        // Scripting functions exist everywhere ArduPilot runs.
        assert!(aux_allowed(ap, VehicleClass::Sub, 300));
        // Unknown function, unknown vehicle, PX4: refused.
        assert!(!aux_allowed(ap, VehicleClass::Copter, 9999));
        assert!(!aux_allowed(ap, VehicleClass::Other, 4));
        assert!(!aux_allowed(Firmware::Px4, VehicleClass::Copter, 4));
        assert!(!aux_allowed(Firmware::Generic, VehicleClass::Copter, 4));
    }
}
