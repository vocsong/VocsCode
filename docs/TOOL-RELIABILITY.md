# Tool reliability

- Tool labels retain each harness's spelling (`Read`, `read`, `read_file`), and casing alone does not explain error rates. Different models, prompts, tool schemas, workloads and permissions can all affect the comparison, so compare the same model and workload across harnesses; these numbers are not evidence of a measured reduction in model mistakes.
- Pi extensions remain trusted code; the Pi gate's checks are not an OS sandbox or exhaustive shell-command analysis.
- The native shell tool has no automatic mutation retry and no full-output spill file; commands needing complete logs should redirect explicitly.
- The native mutation checks reduce lost updates but are not filesystem compare-and-swap against external writers.
- Do not count excluded live suites as verification; inspect actual executed tests.

Pi's argument aliases and gate are held by `tests/pi-tool-compatibility.test.ts` and `tests/subagent-gate.test.ts`, and the native tools by `tests/native-tool-reliability.test.ts`. Verification commands are in [TESTING.md](TESTING.md).
