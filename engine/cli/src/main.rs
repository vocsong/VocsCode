fn main() {
    if std::env::args_os().skip(1).eq(["--version"]) {
        println!("vocs-engine {}", env!("CARGO_PKG_VERSION"));
    } else {
        eprintln!("Usage: vocs-engine --version");
        std::process::exit(2);
    }
}
