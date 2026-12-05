// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(target_os = "linux")]
fn configure_linux_env() {
    use std::path::{Path, PathBuf};

    // Guard against WebKitGTK DMA-BUF compositor hangs/crashes on Ubuntu 24.04 / NVIDIA / Wayland
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none()
        && std::env::var_os("WEBKIT_DMABUF_RENDERER_FORCE_SHM").is_none()
    {
        unsafe {
            std::env::set_var("WEBKIT_DMABUF_RENDERER_FORCE_SHM", "1");
        }
    }

    if let Some(appdir) = std::env::var_os("APPDIR").map(PathBuf::from) {
        // Keep AppImage GStreamer registry isolated so stale ~/.cache/gstreamer-1.0 never hides bundled plugins
        if std::env::var_os("GST_REGISTRY_1_0").is_none() {
            let reg_dir = std::env::var_os("XDG_RUNTIME_DIR")
                .map(PathBuf::from)
                .unwrap_or_else(std::env::temp_dir);
            unsafe {
                std::env::set_var("GST_REGISTRY_1_0", reg_dir.join("vibes-gst-registry.bin"));
            }
        }

        // Work around Tauri AppRun exporting empty/missing bundled GST_PLUGIN_SYSTEM_PATH_1_0
        let has_bundled_sink = [
            appdir.join("usr/lib/gstreamer-1.0"),
            appdir.join("usr/lib/x86_64-linux-gnu/gstreamer-1.0"),
        ]
        .iter()
        .any(|p| p.join("libgstautodetect.so").exists());

        if !has_bundled_sink {
            let host_paths: Vec<&str> = [
                "/usr/lib/x86_64-linux-gnu/gstreamer-1.0",
                "/usr/lib/aarch64-linux-gnu/gstreamer-1.0",
                "/usr/lib64/gstreamer-1.0",
                "/usr/lib/gstreamer-1.0",
            ]
            .into_iter()
            .filter(|p| Path::new(p).is_dir())
            .collect();

            if !host_paths.is_empty() {
                unsafe {
                    std::env::set_var("GST_PLUGIN_SYSTEM_PATH_1_0", host_paths.join(":"));
                }
            }
        }
    }
}

fn main() {
    #[cfg(target_os = "linux")]
    configure_linux_env();

    #[cfg(target_os = "windows")]
    {
        unsafe {
            std::env::set_var(
                "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
                "--autoplay-policy=no-user-gesture-required --disable-features=PreloadMediaEngagementData",
            );
        }
    }
    tauri_app_lib::run()
}
