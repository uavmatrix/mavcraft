# SITL frame defaults

ArduPilot's own SITL parameter files (`Tools/autotest/default_params/*.parm`
and `Tools/autotest/models/plane.parm`, from the Copter-4.6.3 tag), passed to
the simulator with `--defaults` for each frame. Which files a frame uses
follows ArduPilot's `Tools/autotest/pysim/vehicleinfo`. ArduPilot is GPLv3,
like this project. See `src/sitl.rs`.
