# Windows harness evidence — Wave VII

Signed Bridge [#884](https://github.com/FedorMilovanov/arena-local-bridge/issues/884), [comment `8148251776`](https://github.com/FedorMilovanov/arena-local-bridge/issues/884#issuecomment-8148251776), completed with exit 0 and a valid signature. The job verified that the feature tip was already published as `fd6b3ce02998be1ac6a59323fdd2a85304b97666`, tree `382c4179bccbee4b4d529d44f01acb0606bf9340`; it did not repush it. The lab is isolated: real MCP stdio in temporary profiles and an in-memory fake PostgREST table. No production backend or shared profile was used.

## Results

- Windows Node `v22.23.4`, x64, 20 logical CPUs, 34,062,127,104 B RAM.
- Build passed; direct `node --test` passed 5/5; the focused runner passed 6/6 modules, zero skipped checks, 16.2 s.
- Matrix: 35 combinations, 2,820 requests, 2,820 succeeded, zero error groups; 1/2/5/10/20/50/100 logical clients, three rounds.
- Process lifecycle, faults and fairness passed. Independent diagnostics completed in 10.563 ms while a process ran; PowerShell diagnostics completed in 1.448 ms. Lost-start marker count was exactly one, and 1,048,682 output characters were returned. Fairness quiet/noisy P95 ratio was 1.019.
- n=100 P95/throughput: stdio read `80.854 ms / 1,359.774/s`; stdio mixed `58.988 / 1,962.122`; fake remote read `78.614 / 1,449.154`; fake remote mixed `54.543 / 1,954.675`; fake remote recovery `77.963 / 1,459.674`.

The preceding signed [#871](https://github.com/FedorMilovanov/arena-local-bridge/issues/871) published `fd6b3ce0` and ran the same lab successfully, but its PowerShell wrapper wrongly classified an empty JSON `errors` object as nonempty. The raw #871 matrix independently showed 2,820/2,820 successes. #884 corrected the wrapper to use `@($entry.summary.errors.PSObject.Properties).Count` and reran the harness without repushing the feature branch.

## Files

- `windows-build.log.gz`: npm install and TypeScript build.
- `windows-direct.log.gz`: direct `node --test --test-reporter=spec test/test-concurrency-lab.js` (5/5).
- `windows-tests.log.gz`: six focused project test modules.
- `windows-lab.log.gz`: matrix and lifecycle/fault/fairness CLI output.
- `windows-matrix.json.gz`: raw 35-combination matrix, including per-request timings and resources.
- `windows-cases.json.gz`: raw lifecycle, faults and fairness results.
- `result.json`, `request.json`: Bridge metadata and request nonce; the signed stdout/stderr is available at the comment link above. `summary.json` records the independently calculated aggregate and artifact hashes.

Expand gzip files with `gzip -dc <file>`. The hashes in `summary.json` are SHA-256 of the exact gzip bytes uploaded to the Bridge repository and matched by the Bridge client.

## Reproduce on Windows

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm run build
node --test --test-reporter=spec test/test-concurrency-lab.js
node test/run-all-tests.js --no-build test-concurrency-lab.js test-remote-device-single-instance.js test-remote-pending-recovery.js test-remote-sweep-no-retry-flush.js test-remote-result-write-disambiguation.js test-start-process-post-resolve-concurrent.js
node test/concurrency/lab.js --mode stdio,remote --scenario read,mixed,recovery --clients 1,2,5,10,20,50,100 --rounds 3 --out windows-matrix.json
node test/concurrency/lab.js --mode remote --scenario process,faults,fairness --clients 1 --rounds 1 --out windows-cases.json
```
