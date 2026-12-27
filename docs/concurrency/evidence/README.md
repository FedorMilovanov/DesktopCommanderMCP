# Wave VII evidence

See the [main Wave VII report](../../concurrency-wave7.md) for scope, reproduction and limitations.

- `summary.json`: compact machine-readable phase latency, throughput, queue, fairness, resource and fault summaries; raw/gzip byte sizes and SHA-256 hashes. Host data is recorded once per run; full resource summaries remain in the gzip archives.
- `*.json.gz`: gzip-compressed raw lab output, including per-request timestamps and selected events. Expand with `gzip -dc <file>`. The raw data is synthetic and contains no credentials or production identifiers.
- `matrix`: stdio/remote read and mixed plus remote recovery at 1, 2, 5, 10, 20, 50, 100 clients (three rounds).
- `claim`: direct doorbell vs recovery at 10, 20, 50, 100 with an 8 ms fake PostgREST claim RTT (two rounds).
- `faults`: process lifecycle, stalled result/claim, lost acknowledgement, single-client loss and simultaneous reconnects; plus the adversarial fairness case when present.
- `independent`: separate real stdio MCP process/profile per logical client at 1, 2 and 5.
- `endurance`: 15-minute low-rate synthetic run (1,792 requests, zero errors); not production.
- `build.log.gz` and `tests.log.gz`: optional captured build and focused runner logs. The build log includes TypeScript diagnostics; exit status is recorded in the main report. The runner log includes six passing modules.
- `full-tests.log.gz` and `full-suite-results.json.gz`: optional full Linux runner log and machine-readable report. The current run passed 286 modules, zero failures and 36 precondition skips (including Windows/PowerShell/Chrome checks); see the summary for exact skip reasons.
- `windows-probe.json.gz`: optional signed Bridge #794 read-only aggregate Windows probe; the summary includes public issue/comment metadata and signature result when supplied. No Commander process was observed at sampling time; this is not a Windows harness certification.

Regenerate from lab outputs in one directory:

```bash
npm run lab:concurrency:evidence -- --input /tmp/dc-evidence --out docs/concurrency/evidence
```

The packager expects `dc-concurrency-matrix.json`, `dc-concurrency-claim.json`, `dc-concurrency-faults.json`, `dc-concurrency-independent.json`, and `dc-concurrency-endurance.json`. Missing runs are omitted, not fabricated; rerunning in the same output removes only its known generated archive for a missing input. It does not delete unrelated files. It also detects `dc-concurrency-build.log`, `dc-concurrency-tests.log`, `dc-concurrency-full-tests.log`, `dc-concurrency-full-reports/results.json`, `dc-concurrency-windows.json`, and `dc-concurrency-windows-result.json` in the input directory; explicit overrides are `--build`, `--tests`, `--full-tests`, `--full-report`, `--windows` and `--windows-result`. The current Windows files were taken from Bridge issue #794's signed stdout and result metadata.
