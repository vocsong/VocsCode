# Recorded output of other languages' checks

`recorded.json` holds what real tools gave on tiny sample projects on Windows, with folders and the computer's name taken out
and long entries shortened: pytest 9.0.2, Ruff 0.15.22, and Cargo, Clippy and rustfmt of Rust 1.99.1. The `-missing` entries
are what Python and Cargo say when mypy, cargo-mutants and Kani aren't installed.

Samples for mypy, Pyright, mutmut, CrossHair, cargo-mutants and Kani are in `tests/language-adapters.test.ts`. They were
written from those tools' documentation and source. The readers for them have not been tried with the real tool.
