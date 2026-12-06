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
    assert_eq!(counts, [14, 14, 17, 1]);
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
