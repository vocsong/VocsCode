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
            encode(&decode_engine(&bytes).unwrap()).unwrap()
        } else {
            encode(&decode_worker(&bytes).unwrap()).unwrap()
        };
        assert_eq!(bytes, encoded);
    }
}

#[test]
fn worker_validation_is_strict() {
    assert_eq!(
        decode_engine(b"{\"v\":2,\"type\":\"stop\"}\n"),
        Err(ErrorCode::UnsupportedProtocol)
    );
    let invalid: &[&[u8]] = &[
        b"{\"v\":1,\"type\":\"never\"}\n",
        b"{\"v\":1,\"type\":\"stop\",\"unexpected\":true}\n",
        b"{\"v\":1,\"type\":\"turn\",\"input\":{\"text\":\"hi\",\"extra\":0}}\n",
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
        "{\"v\":1,\"type\":\"turn.finished\",\"outcome\":\"completed\"}\n",
        "{\"v\":1,\"type\":\"event\",\"event\":[]}\n",
        "{\"v\":1,\"type\":\"fatal\",\"code\":\"NOT_FOUND\",\"message\":\"a\"}\n",
    ] {
        assert_eq!(
            decode_worker(line.as_bytes()),
            Err(ErrorCode::InvalidRequest)
        );
    }
}
