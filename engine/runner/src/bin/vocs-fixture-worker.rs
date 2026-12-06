fn main() -> std::io::Result<()> {
    let script = std::env::args()
        .nth(1)
        .ok_or_else(|| std::io::Error::other("expected a fixture script name"))?;
    vocs_engine_runner::fixture::run(&std::env::current_exe()?, &script)
}
