use std::collections::VecDeque;
use std::io::{BufRead, Read};
use vocs_engine_protocol::MAX_LINE_BYTES;
use vocs_engine_protocol::worker::{WorkerMessage, decode_worker};

use crate::OutputEnd;

pub(crate) fn read_message(reader: &mut impl BufRead) -> Result<WorkerMessage, OutputEnd> {
    let mut line = Vec::new();
    // Read one byte beyond the inclusive wire limit to distinguish overflow from bad JSON.
    match reader
        .take((MAX_LINE_BYTES + 1) as u64)
        .read_until(b'\n', &mut line)
    {
        Ok(0) => Err(OutputEnd::Eof),
        Ok(n) if n > MAX_LINE_BYTES => Err(OutputEnd::Oversized),
        Ok(_) => decode_worker(&line).map_err(OutputEnd::Protocol),
        Err(error) => Err(OutputEnd::Io(error.to_string())),
    }
}

pub(crate) fn append_tail(tail: &mut VecDeque<u8>, bytes: &[u8], capacity: usize) {
    let bytes = &bytes[bytes.len().saturating_sub(capacity)..];
    let discard = tail.len().saturating_sub(capacity - bytes.len());
    tail.drain(..discard);
    tail.extend(bytes);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distinguishes_oversized_output_from_invalid_protocol() {
        let mut line = vec![b'x'; MAX_LINE_BYTES];
        line.push(b'\n');
        assert_eq!(read_message(&mut &line[..]), Err(OutputEnd::Oversized));
    }
}
