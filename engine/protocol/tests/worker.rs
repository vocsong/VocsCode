use vocs_engine_protocol::{ErrorCode, MAX_LINE_BYTES, worker::*};

#[test]
fn shared_worker_golden_lines_round_trip() {
    let mut files = std::fs::read_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/golden/worker"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect::<Vec<_>>();
    files.sort();
    assert_eq!(files.len(), 15);
    for (index, path) in files.into_iter().enumerate() {
        let bytes = std::fs::read(path).unwrap();
        let encoded = if index < 6 {
            encode_engine(&decode_engine(&bytes).unwrap()).unwrap()
        } else {
            encode_worker(&decode_worker(&bytes).unwrap()).unwrap()
        };
        assert_eq!(bytes, encoded);
    }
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
