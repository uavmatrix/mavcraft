fn main() {
    // Stamp the short git hash into the build, shown next to the version.
    let hash = std::process::Command::new("git")
        .args(["rev-parse", "--short=8", "HEAD"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    println!("cargo:rustc-env=MAVCRAFT_GIT_HASH={hash}");
    println!("cargo:rerun-if-changed=../../.git/HEAD");
    println!("cargo:rerun-if-changed=../../.git/refs/heads");
    // The build for Google Play (google-play.yml); gen/android/app/build.gradle.kts
    // and vite.config.ts read the same variable.
    println!("cargo:rustc-check-cfg=cfg(google_play)");
    println!("cargo:rerun-if-env-changed=MAVCRAFT_GOOGLE_PLAY");
    if std::env::var("MAVCRAFT_GOOGLE_PLAY").as_deref() == Ok("true") {
        println!("cargo:rustc-cfg=google_play");
    }
    tauri_build::build()
}
