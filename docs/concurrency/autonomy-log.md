# Autonomy observations — Wave VII

## Counting rule

One autonomous tool cycle = one assistant tool-dispatch message. A shell command containing `&&`, multiple Git commands, or `multi_tool_use.parallel` with several tools is still one dispatch cycle. Commands inside that cycle are not counted as autonomy cycles. This is a conservative observation, not a claim about ChatGPT's internal limit.

## Observed in this Arena session

- At least 100 tool-dispatch cycles were observed through the endurance launch (manual lower-bound tally). The exact Arena/ChatGPT limit is not exposed; no automatic agent stop was observed in this window.
- GitHub-only read: target main/PR/branch/workflow APIs succeeded; direct target Git push returned 403 and `gh pr comment` returned `Resource not accessible by integration`. This is an access/permission boundary, not evidence that Commander caused an agent stop.
- Commander-only: real stdio plus RemoteChannel/MCPDevice/fake PostgREST lab executed in isolation; 1–100 logical clients and 1/2/5 separate stdio processes were measured. The full latest-main Linux suite (`f614b21c`) passed 286/286 modules, with 36 precondition skips; this is separate from Windows and production certification.
- Commander+GitHub: source inspection and local commits succeeded; target publication is routed through signed Windows Bridge because direct writes are denied. Publication is only claimed after remote tip verification.
- Bridge-only: #774 signed result was a wrapper failure (PowerShell `$args` collision); corrected #792 was submitted, then #798 for the lab checkpoint. #794 is a read-only Windows resource probe. #818/#819 failed closed because target main advanced to #13 (`f614b21c`); the branch was synchronized and #833 published the merge. #834 failed in the Windows lab before the matrix; the preload path was changed from a filesystem path to a `file:` URL and stderr capture was added. #847/#849 were stale policy rejections and did not execute. #871 published `fd6b3ce0` and ran 35/35 matrix combinations plus process/faults/fairness successfully, but its wrapper misclassified an empty errors object. #884 corrected that check and completed exit 0: direct 5/5, focused 6/6, 2,820/2,820 requests; it verified the already-published tip without repushing. #894 then published the documentation-only Windows evidence commit and independently verified the exact remote tip.
- Multiple agents: latest main and #9/#11/#12/#13 history were inspected. MAX COMMANDER owns architecture/integration; RELIABILITY GRANDMASTER owns F1. #13's optional result-retry journal was merged from upstream, not implemented here; no competing F1 fix was implemented.

## Reproducible comparison protocol (not yet run across real agent sessions)

Record one JSON line per tool-dispatch cycle:

```json
{"mode":"github|commander|commander+github|bridge|multi-agent","cycle":1,"commands_in_cycle":1,"last_ack":"ok|missing|timeout|error","result_delivery":"received|missing|reconciled","stop_reason":"explicit|tool_error|timeout|rate_limit|transport|unknown|none","evidence":"issue/PR/commit/log"}
```

Use the same task, repository revision, time budget and safety boundaries for each mode. Count cycles, not shell commands. If an acknowledgement is missing, reconcile the exact task ID/nonce or remote branch tip before rerunning anything. Separate ChatGPT/agent-loop limits, MCP transport, Desktop Commander execution, Arena Bridge, network and resource contention; do not attribute a stop to Commander without a causal trace.
