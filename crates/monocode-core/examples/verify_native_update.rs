//! Offline publication check with the actual client verifier and embedded key.
use monocode_core::app_update::{verify_feed, Config};
use std::{collections::BTreeSet, env, fs, path::PathBuf};

const DEFAULT_TARGETS: &[&str] = &[
    "darwin-aarch64-app",
    "darwin-x86_64-app",
    "windows-x86_64-nsis",
    "linux-x86_64-appimage",
    "linux-x86_64-deb",
    "linux-x86_64-rpm",
];

fn verify() -> Result<(), String> {
    let directory = PathBuf::from(
        env::args_os()
            .nth(1)
            .ok_or("Expected an artifact directory")?,
    );
    let key = env::var("TAURI_UPDATER_PUBKEY").map_err(|_| "Missing update public key")?;
    let expected =
        env::var("MONOCODE_NATIVE_VERSION").map_err(|_| "Missing native release version")?;
    let expected_targets: BTreeSet<String> = env::var("MONOCODE_NATIVE_TARGETS")
        .map(|targets| {
            targets
                .split(',')
                .map(str::trim)
                .filter(|target| !target.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_else(|_| {
            DEFAULT_TARGETS
                .iter()
                .map(|target| target.to_string())
                .collect()
        });
    let config = Config::new(
        "https://offline.example.test/native-preview/latest.json",
        &key,
        "0.0.0-0",
    )?;
    let feed = fs::read(directory.join("latest.json")).map_err(|e| e.to_string())?;
    let mut verified = BTreeSet::new();
    for file in fs::read_dir(&directory).map_err(|e| e.to_string())? {
        let file = file.map_err(|e| e.to_string())?;
        let name = file.file_name().to_string_lossy().to_string();
        if !name.starts_with("artifacts-") || !name.ends_with(".json") {
            continue;
        }
        let records: Vec<serde_json::Value> =
            serde_json::from_slice(&fs::read(file.path()).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
        for record in records {
            let Some(target) = record["target"].as_str() else {
                continue;
            };
            if !expected_targets.contains(target) || !verified.insert(target.to_owned()) {
                return Err(format!(
                    "Unexpected or duplicate native update target: {target}"
                ));
            }
            let filename = record["filename"]
                .as_str()
                .ok_or("Missing package filename")?;
            if std::path::Path::new(filename)
                .file_name()
                .and_then(|n| n.to_str())
                != Some(filename)
                || filename.contains('\\')
            {
                return Err("Invalid package filename".into());
            }
            let update = verify_feed(&feed, &config, target)?
                .ok_or("No native preview update in the signed feed")?;
            if update.version.to_string() != expected {
                return Err("Signed feed version does not match the native release".into());
            }
            update.verify_file(&directory.join(filename))?;
        }
    }
    if verified != expected_targets {
        return Err(format!(
            "Expected targets {expected_targets:?}, verified {verified:?}"
        ));
    }
    println!("Verified the signed native feed and all selected updater packages with the client verifier.");
    Ok(())
}

fn verify_current_feed(path: PathBuf) -> Result<(), String> {
    let key = env::var("TAURI_UPDATER_PUBKEY").map_err(|_| "Missing update public key")?;
    let config = Config::new("https://offline.example.test/latest.json", &key, "0.0.0")?;
    let feed = fs::read(path).map_err(|e| e.to_string())?;
    let update = verify_feed(&feed, &config, "darwin-aarch64-app")?
        .ok_or("The signed feed does not contain a newer native update")?;
    println!("{}", update.version);
    Ok(())
}

fn main() {
    let mut args = env::args_os().skip(1);
    let result = if args.next().is_some_and(|arg| arg == "--feed-only") {
        args.next()
            .map(PathBuf::from)
            .ok_or_else(|| "Expected a signed feed path".to_owned())
            .and_then(verify_current_feed)
    } else {
        verify()
    };
    if let Err(error) = result {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
