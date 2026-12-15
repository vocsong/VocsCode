use vocs_engine_protocol::{ErrorCode, MAX_LINE_BYTES, worker::*};

#[test]
fn shared_worker_golden_lines_round_trip() {
    let mut files = std::fs::read_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/golden/worker"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect::<Vec<_>>();
    files.sort();
    assert_eq!(files.len(), 17);
    for (index, path) in files.into_iter().enumerate() {
        let bytes = std::fs::read(path).unwrap();
        let encoded = if index < 6 || index == 15 {
            encode_engine(&decode_engine(&bytes).unwrap()).unwrap()
        } else {
            encode_worker(&decode_worker(&bytes).unwrap()).unwrap()
        };
        assert_eq!(bytes, encoded);
    }
}

#[test]
fn doctor_validation_checks_both_envelopes_and_route_fields() {
    let request = include_str!("golden/worker/16-doctor.json");
    let reply = include_str!("golden/worker/17-doctor.result.json");
    for line in [
        request.replace(r#""cwd":"C:\\state\\probe""#, r#""cwd":"probe""#),
        request.replace(r#"C:\\tools\\claude.exe"#, "claude.exe"),
        request.replace("claude-code", "pi"),
        request.replace(
            r#""route":"claude-code""#,
            r#""route":"claude-code","extra":true"#,
        ),
        request.replace(r#""cwd":"#, r#""extra":true,"cwd":"#),
    ] {
        assert_eq!(
            decode_engine(line.as_bytes()),
            Err(ErrorCode::InvalidRequest)
        );
    }
    assert_eq!(decode_engine(b"{\"v\":1,\"type\":\"doctor\",\"cwd\":\"/probe\",\"routes\":[{\"route\":\"claude-code\"}]}\n"), Err(ErrorCode::InvalidRequest));
    for line in [
        reply.replace("route_verified", "authenticated"),
        reply.replace("claude-code", "pi"),
        reply.replace("subscription", "claude.ai"),
        reply.replace(r#","auth":null"#, ""),
        reply.replace(r#""detail":null"#, r#""detail":null,"email":null"#),
        reply.replace(r#""routes":"#, r#""extra":true,"routes":"#),
    ] {
        assert_eq!(
            decode_worker(line.as_bytes()),
            Err(ErrorCode::InvalidRequest)
        );
    }
    let EngineMessage::Doctor { cwd, routes } = decode_engine(request.as_bytes()).unwrap() else {
        panic!("expected doctor")
    };
    let WorkerMessage::DoctorResult { routes: results } = decode_worker(reply.as_bytes()).unwrap()
    else {
        panic!("expected doctor result")
    };
    let too_many = EngineMessage::Doctor {
        cwd,
        routes: vec![routes[0].clone(); 9],
    };
    let too_many_results = WorkerMessage::DoctorResult {
        routes: vec![results[0].clone(); 9],
    };
    assert_eq!(encode_engine(&too_many), Err(ErrorCode::InvalidRequest));
    assert_eq!(
        encode_worker(&too_many_results),
        Err(ErrorCode::InvalidRequest)
    );
    let unchecked = |msg: serde_json::Value| {
        let mut line = serde_json::json!({"v":1});
        line.as_object_mut()
            .unwrap()
            .extend(msg.as_object().unwrap().clone());
        format!("{line}\n")
    };
    assert_eq!(
        decode_engine(unchecked(serde_json::to_value(too_many).unwrap()).as_bytes()),
        Err(ErrorCode::InvalidRequest)
    );
    assert_eq!(
        decode_worker(unchecked(serde_json::to_value(too_many_results).unwrap()).as_bytes()),
        Err(ErrorCode::InvalidRequest)
    );
}

#[test]
fn doctor_exchanges_only_one_ordered_result_without_a_session() {
    let mut decoder = EngineDecoder::default();
    let request = include_bytes!("golden/worker/16-doctor.json");
    let reply = decode_worker(include_bytes!("golden/worker/17-doctor.result.json")).unwrap();
    let start = include_bytes!("golden/worker/01-start.json");
    assert_eq!(decoder.observe(&reply), Err(ErrorCode::InvalidRequest));
    decoder.decode(request).unwrap();
    assert_eq!(decoder.decode(request), Err(ErrorCode::InvalidRequest));
    assert_eq!(decoder.decode(start), Err(ErrorCode::InvalidRequest));
    let WorkerMessage::DoctorResult { mut routes } = reply.clone() else {
        unreachable!()
    };
    routes.reverse();
    assert_eq!(
        decoder.observe(&WorkerMessage::DoctorResult { routes }),
        Err(ErrorCode::InvalidRequest)
    );
    decoder.observe(&reply).unwrap();
    assert_eq!(decoder.observe(&reply), Err(ErrorCode::InvalidRequest));
    let mut session = EngineDecoder::default();
    session.decode(start).unwrap();
    assert_eq!(session.decode(request), Err(ErrorCode::InvalidRequest));
}

#[test]
fn worker_requires_one_start_before_any_other_message() {
    let mut decoder = EngineDecoder::default();
    let start = include_bytes!("golden/worker/01-start.json");
    let stop = include_bytes!("golden/worker/06-stop.json");
    assert_eq!(decoder.decode(stop), Err(ErrorCode::InvalidRequest));
    assert!(matches!(decoder.decode(start), Ok(EngineMessage::Start(_))));
    assert_eq!(decoder.decode(start), Err(ErrorCode::InvalidRequest));
    assert_eq!(decoder.decode(stop), Ok(EngineMessage::Stop {}));
}

#[test]
fn worker_validation_is_strict() {
    assert_eq!(
        decode_engine(b"{\"v\":2,\"type\":\"stop\"}\n"),
        Err(ErrorCode::UnsupportedProtocol)
    );
    let invalid: &[&[u8]] = &[
        b"{\"v\":1,\"type\":\"never\"}\n",
        b"{\"type\":\"stop\",\"v\":1}\n",
        b"{\"v\":1,\"type\":\"stop\",\"unexpected\":true}\n",
        b"{\"v\":1,\"type\":\"turn\",\"attempt_id\":\"r\",\"input\":{\"text\":\"hi\",\"extra\":0}}\n",
        b"{\"v\":1,\"type\":\"turn\",\"input\":{\"text\":\"\"}}\n",
        b"{\"v\":1,\"type\":\"stop\"}",
        b"\n",
    ];
    for line in invalid {
        assert_eq!(decode_engine(line), Err(ErrorCode::InvalidRequest));
    }
    assert_eq!(
        decode_engine(&vec![b' '; MAX_LINE_BYTES + 1]),
        Err(ErrorCode::InvalidRequest)
    );
    for line in [
        "{\"v\":1,\"type\":\"turn.finished\",\"attempt_id\":\"r\",\"outcome\":\"completed\"}\n",
        "{\"v\":1,\"type\":\"event\",\"event\":[]}\n",
        "{\"v\":1,\"type\":\"fatal\",\"code\":\"NOT_FOUND\",\"message\":\"a\"}\n",
    ] {
        assert_eq!(
            decode_worker(line.as_bytes()),
            Err(ErrorCode::InvalidRequest)
        );
    }
}

#[test]
fn worker_line_limit_counts_the_required_newline() {
    let mut line = br#"{"v":1,"type":"stop"}"#.to_vec();
    line.resize(MAX_LINE_BYTES - 1, b' ');
    line.push(b'\n');
    assert_eq!(decode_engine(&line), Ok(EngineMessage::Stop {}));
    line.insert(line.len() - 1, b' ');
    assert_eq!(decode_engine(&line), Err(ErrorCode::InvalidRequest));
}

#[test]
fn encoding_rejects_invalid_engine_messages() {
    let EngineMessage::Start(mut start) =
        decode_engine(include_bytes!("golden/worker/01-start.json")).unwrap()
    else {
        panic!("expected start")
    };
    let path = start.session.workspace.take();
    assert_eq!(
        encode_engine(&EngineMessage::Start(start.clone())),
        Err(ErrorCode::InvalidRequest)
    );
    start.session.kind = vocs_engine_protocol::SessionKind::Bot;
    start.session.workspace = path;
    assert_eq!(
        encode_engine(&EngineMessage::Start(start)),
        Err(ErrorCode::InvalidRequest)
    );
    let mut turn = decode_engine(include_bytes!("golden/worker/03-turn.json")).unwrap();
    let EngineMessage::Turn { input, .. } = &mut turn else {
        panic!("expected turn")
    };
    input.text.clear();
    assert_eq!(encode_engine(&turn), Err(ErrorCode::InvalidRequest));
}

#[test]
fn worker_ordering_waits_for_ready_and_matches_each_finish() {
    let mut decoder = EngineDecoder::default();
    let start = include_bytes!("golden/worker/01-start.json");
    let turn = include_bytes!("golden/worker/03-turn.json");
    let ready = decode_worker(include_bytes!("golden/worker/07-ready.json")).unwrap();
    let finished = decode_worker(include_bytes!("golden/worker/12-turn.finished.json")).unwrap();
    let decision = include_bytes!("golden/worker/04-approval.decision.json");
    let stop = include_bytes!("golden/worker/06-stop.json");
    decoder.decode(start).unwrap();
    assert_eq!(decoder.decode(turn), Err(ErrorCode::InvalidRequest));
    assert_eq!(decoder.decode(decision), Err(ErrorCode::InvalidRequest));
    decoder.decode(stop).unwrap();
    decoder.observe(&ready).unwrap();
    assert_eq!(decoder.observe(&ready), Err(ErrorCode::InvalidRequest));
    decoder.decode(turn).unwrap();
    assert_eq!(decoder.decode(turn), Err(ErrorCode::InvalidRequest));
    let wrong = WorkerMessage::TurnFinished {
        attempt_id: "other".into(),
        outcome: Finish::Completed,
        reason: None,
    };
    assert_eq!(decoder.observe(&wrong), Err(ErrorCode::InvalidRequest));
    decoder.observe(&finished).unwrap();
    assert_eq!(decoder.observe(&finished), Err(ErrorCode::InvalidRequest));
    let next = br#"{"v":1,"type":"turn","attempt_id":"r_03","input":{"text":"next"}}"#;
    decoder.decode(&[next.as_slice(), b"\n"].concat()).unwrap();
}
