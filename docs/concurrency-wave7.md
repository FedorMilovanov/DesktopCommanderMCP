# Desktop Commander — concurrency & autonomy, Wave VII

## Scope and provenance

- Product: `FedorMilovanov/DesktopCommanderMCP`, not Arena Local Bridge. Bridge is only the Windows publication/access path.
- Baseline inspected: `main` `f614b21c253aef6e0ce789d7efa624df98a60071` (merge #13; exact tree `0cae06b51738601d6ca841bd9f35536a50d7c250`). #9/#12/#13 are merged; #11 is closed as integrated. #13 adds an optional on-disk result-retry journal; this lab constructs `RemoteChannel` without a journal path, so it remains synthetic and does not touch a real profile. The feature history remains `9bcfe28f4232d39449277f44e2197eed04bb823e`; synchronization merge `80bedf2831fd4f67642da7eeaf07568cce5fbc24` (exact `14ab1387` tree) and lab checkpoint `c823bd46e2edb4da4ceb110f7911dbd4c8e1705e` were pushed via signed Bridge #792/#798. The lab is additive; it does not alter production scheduling or F1.
- No production Supabase, no real shared profile, no external Git clone, no GPU, no stopping another user's process. Every MCP child gets its own temporary HOME/USERPROFILE. The fake PostgREST table exists only in memory. Parent and child telemetry are disabled; feature flags point at a dead loopback address. The real Git clone fixture is local and disposable.
- Linux sandbox: Node `22.22.3`, x64, two logical CPUs, 4 GiB total memory. These are synthetic results, not Windows or production certification.

## Reproduce

```bash
npm ci --ignore-scripts
npm run build
npm run test:concurrency
npm run lab:concurrency -- --mode stdio,remote --scenario read,mixed,recovery --clients 1,2,5,10,20,50,100 --rounds 3 --out /tmp/dc-matrix.json
npm run lab:concurrency -- --mode remote --scenario read,recovery --clients 10,20,50,100 --rounds 2 --claim-ms 8 --out /tmp/dc-claim.json
npm run lab:concurrency -- --mode remote --scenario process,faults,fairness --clients 1 --rounds 1 --out /tmp/dc-faults.json
npm run lab:concurrency -- --mode stdio --scenario read --clients 1,2,5 --rounds 3 --independent --out /tmp/dc-independent.json
npm run lab:concurrency -- --mode stdio --scenario mixed --clients 2 --duration 15m --interval-ms 1000 --out /tmp/dc-endurance.json
# Windows, read-only aggregate probe (does not attach to a shared Commander process):
powershell -NoProfile -File test/concurrency/windows-resource-probe.ps1
```

`--duration` accepts `15m`, `60m`, `4h`, `24h` (or `s`/`ms`). It defaults to two logical clients and 1 second between batches; at most 10 clients are allowed for endurance to bound evidence size. `--independent` starts a separate real stdio MCP process and temporary profile per logical client; it is intentionally capped at 10 processes in this lab (the 1–100 matrix multiplexes logical clients over one real stdio connection). The lab never opens a production backend. Run modes sequentially on a quiet host; do not compare results collected while other benchmarks or Windows jobs are running.

## What is measured

- `dispatch`: enqueue to `RemoteChannel.dispatchToolCall` (remote), or enqueue to SDK send (stdio). `execution`: actual `DesktopCommanderIntegration.callClientTool`/MCP response; `persistence`: actual `RemoteChannel.updateCallResult` to fake PostgREST terminal acknowledgement; `endToEnd`: enqueue to completion/persistence (remote) or MCP response (stdio). Stdio has no remote persistence phase (`null`). `get_tool_result` is not a Commander MCP tool in this checkout; the remote call row is the durable result boundary. An external client/Bridge may expose a separate result getter.
- P50/P95/P99/max are nearest-rank over completed calls; throughput is completed calls / measured wall time (startup/warmup excluded). Every level uses three rounds in the baseline; `claimMs=8` uses two rounds. The benchmark warms `list_sessions` and `read_file` before timing; cold startup is not misreported as request latency.
- Queue: `max` is harness enqueue-to-dispatch outstanding, `maxPending` is outstanding until completion, `maxPendingRows` is fake pending rows observed. These are harness measurements, not claims about a production queue. The product has no generic per-client/global admission queue in the inspected dispatch path.
- Fairness: Jain index over completed counts (equal expected work in matrix rounds), P95 per logical client, and `slowClients` when a client's P95 exceeds 3× the median. The separate adversarial case uses 100 requests from one synthetic client and 15 from five others. No infinite-load starvation claim is made.
- Resources: real MCP process RSS/heap, CPU ticks via Linux `/proc`, FD/socket counts and descendants; a preload samples event-loop timer lag and `monitorEventLoopDelay` in that MCP process, plus `getActiveResourcesInfo()` timers/pipes/sockets/processes and selected listener counts. The harness samples its own loop separately. Baseline/end samples are recorded even for short runs. Windows process/CPU/RAM/commit/disk/network checks are separate and read-only; no Commander event-loop instrumentation is attached to a shared Windows process. The 15-minute low-rate run sampled 8,989 times: server RSS max 162,590,720 B / last 141,725,696 B; FDs 25 max / 22 last; timers 4 max / 0 last; no descendants; MCP timer lag P95 0.814 ms (max 124.023 ms).

## Architecture observed

| Boundary | Current behavior | Consequence |
| --- | --- | --- |
| MCP stdio | One local child and SDK request IDs; the server dispatches async handlers, not a global serial request queue. | Independent `list_sessions`/`read_file` can finish while a shell process runs. This is not proof that arbitrary synchronous CPU/file operations are isolated. |
| Remote doorbell | `RemoteChannel.onDoorbell` claims a row with conditional REST PATCH, then `dispatchToolCall` starts the handler without awaiting execution. | Direct doorbells overlap. The claim has retry delays `0/500/1500/0` but no explicit claim-request deadline or global admission limit. |
| Remote recovery | `recoverPendingCalls` SELECTs up to 100, then `await`s each `onDoorbell` claim in a `for` loop. `sweepPendingCalls` has a single-flight guard and 20 s deadline; SELECT receives `AbortSignal`. | Claim RTT becomes head-of-line blocking for later rows. The 20 s deadline is not a claim deadline; a stalled claim can hold the scan. F1 ownership/telemetry hangs are separately owned by RELIABILITY GRANDMASTER. |
| MCPDevice handler | `seenCallIds` is bounded at 100; each claimed call is handed to `DesktopCommanderIntegration` and terminal result is persisted separately. | Local completion is not remote delivery. An acknowledgement loss must be reconciled; never rerun a potentially non-idempotent command merely because a result is missing. |
| Result persistence | `updateCallResult` uses compare-and-set and read-back for ambiguous writes; delayed retries are bounded and fenced by ownership. | Synthetic lost acknowledgement after commit was read back as `completed`; one execution only. A stalled result response did not block another call. |
| Process lifecycle | `TerminalManager` retains completed sessions (last 100), caps per-session buffer at 50 MiB, and `force_terminate` operates on an active session/process tree. | Completed output is readable after exit; an unknown/finished PID is not a command to rerun. Maps are PID-keyed: a new active session with a reused PID would take precedence over old completed output (static observation, not reproduced). Profile ownership separately checks OS process start time and has PID-reuse tests. |
| Singleton | `device-instance.ts` scopes the lock to the profile directory; ownership is checked at claim/recovery/result boundaries. | Do not introduce a global singleton: distinct profiles/devices must remain isolated. Existing singleton tests are not replaced by the concurrency lab. |

## Measured baseline (Linux, synthetic)

Full raw evidence is in `docs/concurrency/evidence/`. The baseline matrix has 35 combinations (stdio read/mixed, remote read/mixed/recovery at 1, 2, 5, 10, 20, 50, 100; three rounds). No errors were observed.

| Path / scenario | 1 P95 ms | 10 P95 ms | 20 P95 ms | 50 P95 ms | 100 P95 ms | 100 throughput/s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| stdio read | 19.362 | 53.419 | 78.020 | 131.663 | 208.726 | 508.271 |
| stdio mixed | 18.371 | 53.262 | 61.624 | 119.957 | 215.123 | 691.380 |
| remote read | 8.868 | 54.986 | 79.476 | 109.593 | 183.758 | 603.585 |
| remote mixed | 7.388 | 49.335 | 67.345 | 82.354 | 173.714 | 708.708 |
| remote recovery | 23.398 | 54.952 | 69.262 | 138.296 | 164.012 | 672.452 |

Observed knee: stdio read throughput grows only 14% from 50 to 100 (446.064 → 508.271/s) while P95 rises 131.663 → 208.726 ms. At 100, stdio read event-loop timer lag P95 was 129.488 ms; remote read 103.827 ms; mixed 110–122 ms. This is a saturation signal, not a production capacity limit. The MCP process had up to 201 timeout timers and 122 FDs at 100; FDs returned to 22–23 after the burst in several runs, while timer snapshots can still include SDK cleanup. The 15-minute low-rate run separately showed timers 4→0 and no RSS growth. Fairness Jain=1 and no slow client was observed in equal-work rounds.

### Windows confirmation (synthetic, isolated)

Signed Bridge #884 ran the same 35 combinations on Windows Node `22.23.4`, x64, 20 logical CPUs. All 2,820 requests succeeded; process, faults and fairness passed. These are isolated lab measurements, not production capacity.

| Path / scenario | 100 P95 ms | 100 throughput/s |
| --- | ---: | ---: |
| stdio read | 80.854 | 1,359.774 |
| stdio mixed | 58.988 | 1,962.122 |
| remote read | 78.614 | 1,449.154 |
| remote mixed | 54.543 | 1,954.675 |
| remote recovery | 77.963 | 1,459.674 |

### C1 — recovery serializes claim RTT (measured, separate from F1)

With an 8 ms fake PostgREST claim RTT, direct MQTT doorbells and recovery were compared on the same real MCP child and fake table:

| 100 calls | direct doorbells | recovery |
| --- | ---: | ---: |
| dispatch P95 | 20.115 ms | 807.935 ms |
| end-to-end P95 | 234.315 ms | 810.943 ms |
| throughput | 426.963/s | 117.720/s |
| max concurrent claims | 100 | 1 |

At 50: direct P95 140.419 ms vs recovery 405.464 ms; at 20: 60.682 vs 167.306 ms. Earlier runs (including #9 comment `8133336968`) measured 198–205 ms direct vs 795–807 ms recovery; the conclusion is stable. The product currently serializes claims in recovery; direct execution is already concurrent. Proposed for MAX COMMANDER: bounded claim workers (for example 8, not 100), a per-device cap and explicit overflow/backpressure; benchmark 1/4/8/16 before adoption. No production fix is included here because F1 and architecture/integration are owned separately; the lab supplies reproducible before evidence.

### Lifecycle and fault observations

- Long shell process vs diagnostics: independent `list_sessions`/file read completed in 6.855 ms while a 950 ms process was running; completed output remained readable (earlier runs measured 6.785–10.126 ms).
- Hung synthetic process: independent diagnostics succeeded; `force_terminate` ended the owned process tree (`Successfully initiated termination`).
- 1 MiB stdout vs a small file read: the read succeeded; 1,048,682 chars were returned from the completed process output (fixture output plus status text).
- Local Git clone vs file read: the disposable local clone completed and the independent read succeeded. No network clone was run.
- Long Node test vs status: an actual `node --test` fixture was active and `list_sessions` returned it. PowerShell was unavailable in this Linux sandbox (`ENOENT`); the separate signed Windows harness passed its PowerShell case (independent diagnostics 1.448 ms).
- Lost start acknowledgement simulation: a marker was written exactly once; `list_sessions` recovered the running PID and `read_process_output` read the marker. No blind rerun.
- Stalled result delivery: fake table committed then held the acknowledgement; another call completed before release; release confirmed the stalled result. Lost acknowledgement after commit: one execution, read-back `completed`, persistence `confirmed`.
- Fairness: 100 noisy calls and 15 quiet calls across five other synthetic clients completed; quiet P95 245.727 ms, noisy P95 242.571 ms (ratio 1.013). Earlier ratio was 1.006. This is a finite adversarial run, not an infinite-load fairness proof.
- Single-client network loss model: one synthetic caller stopped observing its response while its row completed; another agent completed; no rerun. This is not a real network drop or a claim about ChatGPT.
- Simultaneous reconnects: three concurrent recovery calls for 10 rows produced 10 completed rows, one execution each, and 30 claim attempts (CAS duplicates are expected; no duplicate tool execution).
- A stalled direct claim did not prevent another direct doorbell from completing; in recovery, the next row was held behind the stalled claim until release. This is additional evidence for RELIABILITY GRANDMASTER's F1 boundary, not a competing fix.

## Certification status

| Level | Scope | Status |
| --- | --- | --- |
| L1 functional | build + focused lab unit tests; real stdio and remote mock smoke | Linux build succeeded; six focused runner modules passed, zero skipped checks: `test-concurrency-lab.js`, `test-remote-device-single-instance.js` (16/16 internally), `test-remote-pending-recovery.js`, `test-remote-sweep-no-retry-flush.js`, `test-remote-result-write-disambiguation.js`, `test-start-process-post-resolve-concurrent.js`. Full suite on latest `f614b21c`: 286/286 modules passed, zero failures, 36 precondition skips (Windows/PowerShell/Chrome and similar), 722.4 s. The earlier `14ab1387` full run also passed 286/286 (711.7 s). |
| L2 concurrent | 1, 2, 5, 10, 20, 50, 100 synthetic logical clients | Completed on Linux; no errors in baseline. |
| L3 load | 8 ms claim RTT and 100 concurrent; direct vs recovery | Completed on Linux; not production load. |
| L4 leak/resources | short 100-client samples; timers/FDs/listeners/processes | 100-client burst and 15-minute low-rate samples recorded; no sustained high-rate leak certification. |
| L5 endurance | 15 min / 60 min / 4 h / 24 h | 15 min: 896 rounds / 1,792 requests, zero errors; P95 6.634 ms, P99 10.024 ms, max 29.205 ms; 8,989 samples (recorded on `14ab1387`; stdio is unaffected by #13's optional remote journal). 60 min/4 h/24 h not run. |
| L6 independent multi-user | separate MCP process/profile per synthetic client | 1/2/5 completed (P95 9.374/34.037/37.610 ms); 10 is supported but not run; 20+ separate processes are not safe on this 4 GiB host. |
| Windows | read-only probe and isolated exact-head harness | Signed #794 exit 0: 2.42–9.21% CPU, 4.594 GB free RAM, 397 established TCP connections; no Commander process observed. Signed #884 exit 0 on exact `fd6b3ce0`: build passed, direct lab 5/5, focused modules 6/6, 35 matrix combinations and 2,820/2,820 requests, process/faults/fairness passed (Node `22.23.4`, x64, 20 logical CPUs). The earlier #834 failure was a Windows `--import` path; #871 published the `file:` URL fix and ran successfully but its outer wrapper misclassified an empty errors object; #884 corrected that wrapper. [Raw signed evidence](concurrency/evidence/windows-harness/README.md). |
| Production | Supabase/real multi-user traffic | Not run; explicitly out of scope without agreement. |

## Autonomy research and coordination

- A tool cycle means one assistant tool-dispatch message; commands chained inside one shell call are not separate cycles. `multi_tool_use.parallel` is one dispatch cycle, even if it contains several independent tool calls. This avoids inflating autonomy counts.
- This Arena session has observed at least 100 tool-dispatch cycles while implementing and testing the lab; this is an observation, not a ChatGPT limit or a guarantee. No claim is made that Desktop Commander caused ChatGPT to stop.
- GitHub-only: read access to target main/PRs works; direct Git push from this sandbox returned 403. Publication through signed Windows Bridge verified exact remote tips: #792 exit 0 `80bedf28` (sync), #798 exit 0 `c823bd46` (lab), #833 exit 0 `24cf738b` (evidence and `f614b21c` synchronization), and #871 `fd6b3ce0` (Windows preload fix; publication succeeded although the outer validation later failed). #798/#833 also posted target PR #9 comments `8133336968`/`8136344626`. Do not rerun an uncertain publication without checking the exact issue/nonce and remote branch tip.
- Commander-only: real stdio and remote handler/persistence lab ran locally in isolation. Commander+GitHub: target inspection and publication coordination are separate; publication is claimed only after the remote branch tip is verified. Bridge-only: #794 signed exit 0 provided the read-only Windows aggregate probe. Multiple agents: #9/#11/#12/#13 history and comments were inspected; MAX COMMANDER owns architecture/integration, RELIABILITY GRANDMASTER owns F1, this branch does not duplicate F1. The first additional publication and Windows jobs (#819/#818) failed closed because main advanced to #13; the branch was synchronized to `f614b21c` before retrying.
- To compare modes reproducibly, record `mode`, `tool_cycle`, `commands_in_cycle` (informational only), `stop_reason` (`explicit`, `tool_error`, `timeout`, `rate_limit`, `transport`, `unknown`), `last_ack`, `result_delivery`, and `evidence_url`. Do not infer the cause of an agent stop from a missing result alone. See [autonomy observations and comparison protocol](concurrency/autonomy-log.md).

## Next actions

1. Signed publication, read-only probe and isolated Windows harness are verified. The Windows harness tested exact feature commit `fd6b3ce0`; documentation-only commits may advance the feature tip beyond it. `main` remains `f614b21c`. The Windows raw evidence is stored under `docs/concurrency/evidence/windows-harness/` and was published separately via signed Bridge #894.
2. 15-minute low-rate endurance completed (see above); if infrastructure is available, repeat 60 min/4 h/24 h separately on a quiet host.
3. C1 and the claim-stall observation were sent to target PR #9 comment `8133336968`; do not implement a competing F1 fix.
4. If MAX approves a bounded recovery scheduler, benchmark 1/4/8/16 workers with the same 8 ms RTT, explicit global cap/overflow behavior and before/after evidence. Keep profile singleton scope unchanged.
