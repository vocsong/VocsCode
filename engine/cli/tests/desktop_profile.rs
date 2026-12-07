#![cfg(any(windows, target_os = "linux"))]
//! ENG-08: the engine never keeps state in, or runs a Job inside, a Vocs Code desktop profile, and
//! a refused command leaves the profile byte-for-byte unchanged.

#[allow(dead_code)] // The shared harness also supports the fixture-worker suite.
mod support;

use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

use support::{Temp, profile_parent};

const ENGINE: &str = env!("CARGO_BIN_EXE_vocs-engine");

/// The environment variable that holds the desktop app's appData root on this platform.
const APP_DATA: &str = if cfg!(windows) {
    "APPDATA"
} else {
    "XDG_CONFIG_HOME"
};

/// A fake desktop profile with the kind of content the app keeps there.
fn desktop_fixture(root: &Path, name: &str) -> PathBuf {
    let profile = root.join(name);
    fs::create_dir_all(profile.join("sessions").join("s_desktop")).unwrap();
    fs::write(profile.join("settings.json"), br#"{"theme":"zen"}"#).unwrap();
    fs::write(
        profile.join("sessions").join("s_desktop").join("meta.json"),
        br#"{"id":"s_desktop","title":"Legacy desktop session"}"#,
    )
    .unwrap();
    profile
}

fn tree(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut files = BTreeMap::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in fs::read_dir(&dir).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            if entry.file_type().unwrap().is_dir() {
                files.insert(path.strip_prefix(root).unwrap().to_path_buf(), Vec::new());
                stack.push(path);
            } else {
                files.insert(
                    path.strip_prefix(root).unwrap().to_path_buf(),
                    fs::read(&path).unwrap(),
                );
            }
        }
    }
    files
}

fn engine(env: &[(&str, &Path)], args: &[&str], state: &Path) -> (Option<i32>, String) {
    let mut command = Command::new(ENGINE);
    command
        .args(args)
        .arg("--state")
        .arg(state)
        .stdin(Stdio::null());
    for (name, value) in env {
        command.env(name, value);
    }
    command.env_remove(if cfg!(windows) {
        "XDG_CONFIG_HOME"
    } else {
        "APPDATA"
    });
    let output = command.output().unwrap();
    (
        output.status.code(),
        String::from_utf8_lossy(&output.stderr).into_owned(),
    )
}

#[test]
fn state_inside_a_desktop_profile_is_refused_and_the_profile_is_untouched() {
    let temp = Temp::new(profile_parent());
    let app_data = temp.0.join("appdata");
    for name in ["Vocs Code", "Vocs Code (Dev)"] {
        let profile = desktop_fixture(&app_data, name);
        let before = tree(&profile);
        for state in [profile.clone(), profile.join("engine-state")] {
            let (code, stderr) = engine(&[(APP_DATA, &app_data)], &["init"], &state);
            assert_eq!(code, Some(2), "{name}: {stderr}");
            assert!(stderr.contains("desktop profile"), "{name}: {stderr}");
            let (code, _) = engine(&[(APP_DATA, &app_data)], &["info"], &state);
            assert_eq!(code, Some(2), "{name}: a client command is refused too");
        }
        assert_eq!(tree(&profile), before, "{name}: profile changed");
        assert!(!profile.join("engine-state").exists());
    }
}

#[test]
fn an_overridden_desktop_profile_is_refused_too() {
    let temp = Temp::new(profile_parent());
    let profile = desktop_fixture(&temp.0, "custom-desktop-profile");
    let before = tree(&profile);
    let (code, stderr) = engine(
        &[("VOCS_CODE_USER_DATA", &profile)],
        &["init"],
        &profile.join("state"),
    );
    assert_eq!(code, Some(2), "{stderr}");
    assert!(stderr.contains("desktop profile"), "{stderr}");
    assert_eq!(tree(&profile), before);
}

#[test]
fn a_sibling_directory_is_accepted_and_a_job_inside_the_profile_is_refused() {
    let temp = Temp::new(profile_parent());
    let app_data = temp.0.join("appdata");
    let profile = desktop_fixture(&app_data, "Vocs Code");
    // Same parent, similar name: a prefix match on the text alone would wrongly refuse it.
    let state = app_data.join("Vocs Code Engine");
    let workspace = temp.0.join("workspace");
    fs::create_dir(&workspace).unwrap();
    let before = tree(&profile);

    let (code, stderr) = engine(
        &[(APP_DATA, &app_data)],
        &["init", "--workspace", workspace.to_str().unwrap()],
        &state,
    );
    assert_eq!(code, Some(0), "{stderr}");
    let refused = engine(
        &[(APP_DATA, &app_data)],
        &[
            "grant",
            "create",
            "--client-id",
            "job",
            "--workspace",
            profile.to_str().unwrap(),
            "--view",
        ],
        &state,
    );
    assert_eq!(
        refused.0,
        Some(2),
        "a workspace inside the desktop profile is refused: {}",
        refused.1
    );
    assert_eq!(tree(&profile), before);
}
