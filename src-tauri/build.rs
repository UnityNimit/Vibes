fn main() {
    println!("cargo:rerun-if-changed=google-oauth.local.json");
    println!("cargo:rerun-if-changed=google-oauth.json");
    for env_key in [
        "VIBES_GOOGLE_DESKTOP_CLIENT_ID",
        "VIBES_GOOGLE_DESKTOP_CLIENT_SECRET",
        "VIBES_GOOGLE_WEB_CLIENT_ID",
        "VIBES_GOOGLE_ANDROID_CLIENT_ID",
        "VIBES_GOOGLE_IOS_CLIENT_ID",
        "VIBES_SOCIAL_API_URL",
    ] {
        println!("cargo:rerun-if-env-changed={}", env_key);
    }

    let local = std::path::Path::new("google-oauth.local.json");
    let fallback = std::path::Path::new("google-oauth.json");
    let chosen = if local.exists() { local } else { fallback };

    let out_dir = std::env::var("OUT_DIR").expect("OUT_DIR not set");
    let dest = std::path::Path::new(&out_dir).join("embedded_google_oauth.json");
    let contents = std::fs::read_to_string(chosen).unwrap_or_else(|_| "{}".to_string());
    std::fs::write(dest, contents).expect("Failed to write embedded_google_oauth.json");

    tauri_build::build()
}
