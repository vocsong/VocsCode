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

use support::{Temp, engine_binary, profile_parent};

/// The environment variable that holds the desktop app's appData root on this platform.
const APP_DATA: &str = if cfg!(windows) {
    "APPDATA"
} else {
    "XDG_CONFIG_HOME"
};
/// The home variable the guard derives a second appData root from.
const HOME: &str = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
/// Every variable the guard reads; each test sets only the ones it names.
const ROOT_VARS: [&str; 5] = [
    "APPDATA",
    "USERPROFILE",
    "XDG_CONFIG_HOME",
    "HOME",
    "VOCS_CODE_USER_DATA",
];

/// The appData root under a home directory, as the desktop app resolves it by default.
fn default_app_data(home: &Path) -> PathBuf {
    if cfg!(windows) {
        home.join("AppData").join("Roaming")
    } else {
        home.join(".config")
    }
}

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

struct Run {
    code: Option<i32>,
    stdout: Vec<u8>,
    stderr: String,
}

/// Run the engine with only the named profile-root variables set.
fn engine(env: &[(&str, &Path)], args: &[&str], state: &Path) -> Run {
    let mut command = Command::new(engine_binary());
    command
        .args(args)
        .arg("--state")
        .arg(state)
        .stdin(Stdio::null());
    for name in ROOT_VARS {
        command.env_remove(name);
    }
    for (name, value) in env {
        command.env(name, value);
    }
    let output = command.output().unwrap();
    Run {
        code: output.status.code(),
        stdout: output.stdout,
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    }
}

#[test]
fn state_inside_a_desktop_profile_is_refused_and_the_profile_is_untouched() {
    let temp = Temp::new(profile_parent());
    let app_data = temp.0.join("appdata");
    let env = [(APP_DATA, app_data.as_path())];
    // A real grant, so the client command reaches the state-directory check.
    let grant = temp.0.join("grant.json");
    let init = engine(&env, &["init"], &temp.0.join("owner-state"));
    assert_eq!(init.code, Some(0), "{}", init.stderr);
    fs::write(&grant, &init.stdout).unwrap();
    for name in ["Vocs Code", "Vocs Code (Dev)"] {
        let profile = desktop_fixture(&app_data, name);
        let before = tree(&profile);
        for state in [profile.clone(), profile.join("engine-state")] {
            let run = engine(&env, &["init"], &state);
            assert_eq!(run.code, Some(2), "{name}: {}", run.stderr);
            assert!(
                run.stderr.contains("desktop profile"),
                "{name}: {}",
                run.stderr
            );
            let run = engine(
                &env,
                &["info", "--grant-file", grant.to_str().unwrap()],
                &state,
            );
            assert_eq!(run.code, Some(2), "{name}: {}", run.stderr);
            assert!(
                run.stderr.contains("desktop profile"),
                "{name}: a client command is refused by the same check: {}",
                run.stderr
            );
        }
        assert_eq!(tree(&profile), before, "{name}: profile changed");
        assert!(!profile.join("engine-state").exists());
    }
}

#[test]
fn an_overridden_desktop_profile_is_refused_too() {
    let temp = Temp::new(profile_parent());
    let profile = desktop_fixture(&temp.0, "custom-desktop-profile");
    let app_data = temp.0.join("appdata");
    let env = [
        (APP_DATA, app_data.as_path()),
        ("VOCS_CODE_USER_DATA", profile.as_path()),
    ];
    // A real grant, so the client command reaches the state-directory check.
    let grant = temp.0.join("grant.json");
    let init = engine(&env, &["init"], &temp.0.join("owner-state"));
    assert_eq!(init.code, Some(0), "{}", init.stderr);
    fs::write(&grant, &init.stdout).unwrap();
    let before = tree(&profile);
    let run = engine(&env, &["init"], &profile.join("state"));
    assert_eq!(run.code, Some(2), "{}", run.stderr);
    assert!(run.stderr.contains("desktop profile"), "{}", run.stderr);
    let run = engine(
        &env,
        &["info", "--grant-file", grant.to_str().unwrap()],
        &profile.join("state"),
    );
    assert_eq!(run.code, Some(2), "{}", run.stderr);
    assert!(
        run.stderr.contains("desktop profile"),
        "a client command is refused by the same check: {}",
        run.stderr
    );
    assert_eq!(tree(&profile), before);
}

#[test]
fn the_default_app_data_root_is_checked_even_when_app_data_points_elsewhere() {
    // The desktop app takes its appData root from the OS, not from the engine's environment.
    let temp = Temp::new(profile_parent());
    let home = temp.0.join("home");
    let profile = desktop_fixture(&default_app_data(&home), "Vocs Code");
    let before = tree(&profile);
    let elsewhere = temp.0.join("elsewhere");
    for env in [
        vec![(HOME, home.as_path())],
        vec![(HOME, home.as_path()), (APP_DATA, elsewhere.as_path())],
    ] {
        let run = engine(&env, &["init"], &profile.join("engine-state"));
        assert_eq!(run.code, Some(2), "{env:?}: {}", run.stderr);
        assert!(
            run.stderr.contains("inside a Vocs Code desktop profile"),
            "{env:?}: {}",
            run.stderr
        );
    }
    assert_eq!(tree(&profile), before);
}

#[test]
fn no_locatable_desktop_profile_root_fails_closed() {
    let temp = Temp::new(profile_parent());
    let state = temp.0.join("state");
    let run = engine(&[], &["init"], &state);
    assert_eq!(run.code, Some(2), "{}", run.stderr);
    assert!(
        run.stderr
            .contains("cannot tell whether the state directory"),
        "{}",
        run.stderr
    );
    assert!(
        !state.exists(),
        "nothing is created when the check cannot pass"
    );
}

#[test]
fn a_path_that_cannot_be_resolved_for_another_reason_fails_closed() {
    // Only a missing component may be compared unresolved; anything else must not be guessed at.
    let temp = Temp::new(profile_parent());
    let app_data = temp.0.join("appdata");
    let state = if cfg!(windows) {
        temp.0.join("bad<name").join("state") // ERROR_INVALID_NAME, not "not found"
    } else {
        let file = temp.0.join("file");
        fs::write(&file, b"").unwrap();
        file.join("state") // ENOTDIR, not "not found"
    };
    let run = engine(&[(APP_DATA, app_data.as_path())], &["init"], &state);
    assert_eq!(run.code, Some(2), "{}", run.stderr);
    assert!(
        run.stderr
            .contains("cannot tell whether the state directory"),
        "{}",
        run.stderr
    );
}

#[test]
fn a_sibling_directory_is_accepted_and_a_job_workspace_inside_any_profile_is_refused() {
    let temp = Temp::new(profile_parent());
    let app_data = temp.0.join("appdata");
    let custom = desktop_fixture(&temp.0, "custom-desktop-profile");
    let env = [
        (APP_DATA, app_data.as_path()),
        ("VOCS_CODE_USER_DATA", custom.as_path()),
    ];
    let profiles = [
        desktop_fixture(&app_data, "Vocs Code"),
        desktop_fixture(&app_data, "Vocs Code (Dev)"),
        custom.clone(),
    ];
    // Same parent, similar name: a prefix match on the text alone would wrongly refuse it.
    let state = app_data.join("Vocs Code Engine");
    let workspace = temp.0.join("workspace");
    fs::create_dir(&workspace).unwrap();
    let before: Vec<_> = profiles.iter().map(|profile| tree(profile)).collect();

    let run = engine(
        &env,
        &["init", "--workspace", workspace.to_str().unwrap()],
        &state,
    );
    assert_eq!(run.code, Some(0), "{}", run.stderr);
    for (index, profile) in profiles.iter().enumerate() {
        let refused = engine(
            &env,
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
        assert_eq!(refused.code, Some(2), "{}", refused.stderr);
        assert!(
            refused
                .stderr
                .contains("workspace is inside a Vocs Code desktop profile"),
            "{}: the refusal names the real reason: {}",
            profile.display(),
            refused.stderr
        );
        let nested = profile.join("sessions");
        let refused = engine(
            &env,
            &["init", "--workspace", nested.to_str().unwrap()],
            &temp.0.join(format!("second-state-{index}")),
        );
        assert_eq!(refused.code, Some(2), "{}", refused.stderr);
        assert!(
            refused
                .stderr
                .contains("workspace is inside a Vocs Code desktop profile"),
            "{}: init refuses it too: {}",
            profile.display(),
            refused.stderr
        );
        let second = temp.0.join(format!("second-state-{index}"));
        assert!(
            !second.join("engine.sqlite3").exists(),
            "no store is created"
        );
    }
    let after: Vec<_> = profiles.iter().map(|profile| tree(profile)).collect();
    assert_eq!(after, before);
}
