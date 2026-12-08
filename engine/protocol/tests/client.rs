use vocs_engine_protocol::*;

#[test]
fn client_goldens_round_trip() {
    let files =
        std::fs::read_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/golden/client")).unwrap();
    let mut counts = [0; 4];
    for file in files {
        let path = file.unwrap().path();
        let name = path.file_stem().unwrap().to_str().unwrap();
        let (op, case) = name.rsplit_once('.').unwrap();
        let line = std::fs::read_to_string(&path).unwrap();
        let encoded = match case {
            "request" => {
                counts[0] += 1;
                let request =
                    Request::decode(line.as_bytes()).unwrap_or_else(|e| panic!("{name}: {e:?}"));
                assert!(line.contains(&format!(
                    "\"op\":\"{}\"",
                    if op == "spec" { "turn.submit" } else { op }
                )));
                serde_json::to_string(&request)
            }
            "success" | "error" => {
                let reply =
                    Reply::decode(line.as_bytes()).unwrap_or_else(|e| panic!("{name}: {e:?}"));
                assert_eq!(
                    matches!(reply.result, ReplyBody::Error { .. }),
                    case == "error"
                );
                counts[if case == "error" { 2 } else { 1 }] += 1;
                serde_json::to_string(&reply)
            }
            "event" => {
                counts[3] += 1;
                serde_json::to_string(&EventLine::decode(line.as_bytes()).unwrap())
            }
            _ => panic!("unexpected golden file {name}"),
        }
        .unwrap();
        assert_eq!(line, encoded + "\n", "{name}");
    }
    assert_eq!(counts, [15, 21, 18, 1]);
}

#[test]
fn stop_worker_canonical_pins_the_writer_without_a_revision() {
    let request = Request::decode(include_bytes!(
        "golden/client/session.stop_worker.request.json"
    ))
    .expect("stop worker is a v1 mutation");
    assert_eq!(
        request.canonical().unwrap(),
        r#"{"v":1,"intent_id":"intent_42","op":"session.stop_worker","session_id":"s_01","controller_generation":3,"writer":2}"#,
    );
    let raw = String::from_utf8_lossy(include_bytes!(
        "golden/client/session.stop_worker.request.json"
    ));
    for invalid in [
        raw.replace(",\"writer\":2", ""),
        raw.replace("\"writer\":2", "\"writer\":2,\"expected_revision\":1"),
    ] {
        assert_eq!(
            Request::decode(invalid.as_bytes()),
            Err(ErrorCode::InvalidRequest)
        );
    }
}

#[test]
fn rejects_bad_version_operations_and_fields() {
    assert_eq!(
        Request::decode(br#"{"v":2,"request_id":"r","op":"engine.info"}"#),
        Err(ErrorCode::UnsupportedProtocol)
    );
    for bytes in [
        br#"{"v":1,"request_id":"r","op":"never"}"#.as_slice(),
        br#"{"v":1,"request_id":"r","op":"engine.info","extra":123}"#,
        br#"{"v":1,"request_id":"r","op":"session.stop","session_id":"s","controller_generation":1}"#,
        br#"{"v":1,"request_id":"r","op":"engine.info","intent_id":null}"#,
        br#"{"v":1,"request_id":"r","op":"turn.submit","intent_id":"a","session_id":"s","controller_generation":1,"expected_revision":1,"input":{"text":"hi","extra":0}}"#,
    ] { assert_eq!(Request::decode(bytes), Err(ErrorCode::InvalidRequest)); }
    assert_eq!(
        Request::decode(&vec![b' '; MAX_LINE_BYTES + 1]),
        Err(ErrorCode::InvalidRequest)
    );
    assert_eq!(Reply::decode(br#"{"v":1,"request_id":"r","outcome":"error","code":"NOT_FOUND","message":"no","extra":0}"#), Err(ErrorCode::InvalidRequest));
    assert_eq!(
        EventLine::decode(br#"{"v":1,"session_id":"s","seq":1,"kind":"test","data":{},"extra":0}"#),
        Err(ErrorCode::InvalidRequest)
    );
}

#[test]
fn canonical_ignores_only_request_correlation_and_json_spelling() {
    let original = include_bytes!("golden/client/spec.request.json");
    let shuffled = br#"{"op":"turn.submit", "intent_id":"intent_42","input":{"text":"Run the offline fixture"},"session_id":"s_01","controller_generation":3,"expected_revision":12,"request_id":"another", "v":1}"#;
    let expected = r#"{"v":1,"intent_id":"intent_42","op":"turn.submit","session_id":"s_01","controller_generation":3,"expected_revision":12,"input":{"text":"Run the offline fixture"}}"#;
    assert_eq!(
        Request::decode(original).unwrap().canonical().unwrap(),
        expected
    );
    let mut other = Request::decode(shuffled).unwrap();
    assert_eq!(other.canonical().unwrap(), expected);
    other.body.intent_id = Some("another-intent".into());
    assert_ne!(other.canonical().unwrap(), expected);
}

#[test]
fn client_line_limit_counts_the_optional_newline() {
    let mut line = br#"{"v":1,"request_id":"r","op":"engine.info"}"#.to_vec();
    line.resize(MAX_LINE_BYTES - 1, b' ');
    line.push(b'\n');
    assert!(Request::decode(&line).is_ok());
    line.insert(line.len() - 1, b' ');
    assert_eq!(Request::decode(&line), Err(ErrorCode::InvalidRequest));
    line.pop();
    assert!(Request::decode(&line).is_ok());
    line.push(b' ');
    assert_eq!(Request::decode(&line), Err(ErrorCode::InvalidRequest));
}

#[test]
fn stop_attempt_is_part_of_canonical_request() {
    let request =
        Request::decode(include_bytes!("golden/client/session.stop.request.json")).unwrap();
    assert_eq!(
        request.canonical().unwrap(),
        r#"{"v":1,"intent_id":"intent_42","op":"session.stop","session_id":"s_01","controller_generation":3,"attempt_id":"r_02"}"#
    );
}

#[test]
fn request_id_limit_counts_characters_not_bytes() {
    let limit = vocs_engine_core::MAX_INTENT_CHARS;
    for (count, valid) in [(limit, true), (limit + 1, false)] {
        let id = "🦉".repeat(count);
        let line = format!(r#"{{"v":1,"request_id":"{id}","op":"engine.info"}}"#);
        let result = Request::decode(line.as_bytes());
        if valid {
            assert_eq!(
                result.unwrap().canonical().unwrap(),
                r#"{"v":1,"op":"engine.info"}"#
            );
        } else {
            assert_eq!(result, Err(ErrorCode::InvalidRequest));
        }
    }
}

#[test]
fn info_and_doctor_reject_invalid_nested_fields_and_check_order() {
    let info = include_str!("golden/client/engine.info.success.json");
    let doctor = include_str!("golden/client/runner.doctor.success.json");
    let routes = include_str!("golden/client/runner.doctor.routes.success.json");
    for invalid in [
        info.replace(r#""arch":"x86_64""#, r#""arch":"x86_64","extra":true"#),
        doctor.replace(r#""detail":null"#, r#""detail":null,"extra":true"#),
        doctor.replace(r#","detail":null"#, ""),
        doctor.replace("state_directory", "store"),
        doctor.replace("unknown", "runtime_missing"),
        routes.replace("route.antigravity", "harness"),
        routes.replace("api_key", "not_an_auth_route"),
        routes.replace("fresh", "stopped"),
        routes.replace(r#","checked_ms":1796600000000"#, ""),
    ] {
        assert_eq!(
            Reply::decode(invalid.as_bytes()),
            Err(ErrorCode::InvalidRequest)
        );
    }
    let mut reply = Reply::decode(doctor.as_bytes()).unwrap();
    let ReplyBody::Doctor { checks, .. } = &mut reply.result else {
        panic!("expected doctor")
    };
    checks.swap(0, 1);
    assert!(serde_json::to_string(&reply).is_err());
}

#[test]
fn doctor_codec_rejects_auth_on_the_five_local_checks() {
    let reply = Reply::decode(include_bytes!("golden/client/runner.doctor.success.json")).unwrap();
    for i in 0..5 {
        let mut unchecked = serde_json::to_value(&reply).unwrap();
        unchecked["checks"][i]["auth"] = "subscription".into();
        assert_eq!(
            Reply::decode(&serde_json::to_vec(&unchecked).unwrap()),
            Err(ErrorCode::InvalidRequest)
        );
        let mut invalid = reply.clone();
        let ReplyBody::Doctor { checks, .. } = &mut invalid.result else {
            unreachable!()
        };
        checks[i].auth = Some(worker::RouteAuth::Subscription);
        assert!(serde_json::to_string(&invalid).is_err());
    }
}

#[test]
fn doctor_codec_rejects_a_version_on_the_five_local_checks() {
    let reply = Reply::decode(include_bytes!("golden/client/runner.doctor.success.json")).unwrap();
    for i in 0..5 {
        let mut unchecked = serde_json::to_value(&reply).unwrap();
        unchecked["checks"][i]["version"] = "2.1.322".into();
        assert_eq!(
            Reply::decode(&serde_json::to_vec(&unchecked).unwrap()),
            Err(ErrorCode::InvalidRequest),
            "local check {i}"
        );
        let mut invalid = reply.clone();
        let ReplyBody::Doctor { checks, .. } = &mut invalid.result else {
            unreachable!()
        };
        checks[i].version = Some("2.1.322".into());
        assert!(serde_json::to_string(&invalid).is_err(), "local check {i}");
    }
}

#[test]
fn doctor_codec_allows_at_most_eight_route_checks() {
    let mut reply = Reply::decode(include_bytes!(
        "golden/client/runner.doctor.routes.success.json"
    ))
    .unwrap();
    let ReplyBody::Doctor { checks, .. } = &mut reply.result else {
        panic!("expected doctor")
    };
    let route = checks.last().unwrap().clone();
    checks.resize(13, route.clone());
    let mut unchecked = serde_json::to_value(&reply).unwrap();
    assert_eq!(
        Reply::decode(&serde_json::to_vec(&unchecked).unwrap()),
        Ok(reply.clone())
    );
    unchecked["checks"]
        .as_array_mut()
        .unwrap()
        .push(serde_json::to_value(&route).unwrap());
    assert_eq!(
        Reply::decode(&serde_json::to_vec(&unchecked).unwrap()),
        Err(ErrorCode::InvalidRequest)
    );
    let ReplyBody::Doctor { checks, .. } = &mut reply.result else {
        unreachable!()
    };
    checks.push(route);
    assert!(serde_json::to_string(&reply).is_err());
}

#[test]
fn core_errors_have_stable_wire_codes() {
    use vocs_engine_core::Error;
    for (error, wire) in [
        (Error::UnsupportedProtocol, "UNSUPPORTED_PROTOCOL"),
        (Error::NotAuthorized, "NOT_AUTHORIZED"),
        (Error::StaleController, "STALE_CONTROLLER"),
        (Error::RevisionConflict, "REVISION_CONFLICT"),
        (Error::IntentPayloadConflict, "INTENT_PAYLOAD_CONFLICT"),
        (Error::RunnerUnavailable, "RUNNER_UNAVAILABLE"),
        (Error::SignInRequired, "SIGN_IN_REQUIRED"),
        (Error::AuthRouteMismatch, "AUTH_ROUTE_MISMATCH"),
        (Error::AuthRouteUnknown, "AUTH_ROUTE_UNKNOWN"),
        (Error::RecoveryRequired, "RECOVERY_REQUIRED"),
        (Error::InvalidState, "INVALID_STATE"),
        (Error::InvalidApproval, "INVALID_APPROVAL"),
        (Error::StaleAttempt, "STALE_ATTEMPT"),
        (Error::NotFound, "NOT_FOUND"),
        (Error::InvalidRequest, "INVALID_REQUEST"),
        (Error::LimitExceeded, "LIMIT_EXCEEDED"),
        (Error::WorkspaceBusy, "WORKSPACE_BUSY"),
    ] {
        assert_eq!(
            serde_json::to_string(&ErrorCode::from(error)).unwrap(),
            format!("\"{wire}\"")
        );
    }
}
