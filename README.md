# batch-runner-mcp

Run several bash steps in one MCP call, and know whether each one actually did what you wanted.

A zero exit code only proves a command ran. With `omega_batch`, every step can carry an `expect` assertion (`contains` / `notContains` / `regex`). Each step is reported as `ok`, `FAIL (process)` or `FAIL (expectation)`, with exit code, signal, timeout and stderr kept separate. Steps skipped after a failure are listed as `(halted)` instead of silently disappearing.

Zero npm dependencies. Node >= 20. Works with any MCP host that speaks stdio (Claude Code, opencode, Claude Desktop, ...).

## Install

Claude Code:

```bash
claude mcp add batch-runner -- npx -y github:Birdywen/batch-runner-mcp
```

Generic JSON config (`mcpServers`):

```json
{ "batch-runner": { "command": "npx", "args": ["-y", "github:Birdywen/batch-runner-mcp"] } }
```

opencode (`opencode.json`, `mcp` section):

```json
{ "batch-runner": { "type": "local", "command": ["npx", "-y", "github:Birdywen/batch-runner-mcp"] } }
```

Then call `omega_health` once. The first line is the verdict (`HEALTHY` / `DEGRADED`); optional parts that are missing show as `[--]`.

## Example

```json
{ "steps": [
  { "label": "build", "command_line": "npm run build", "expect": { "contains": ["compiled successfully"] } },
  { "label": "smoke", "command_line": "node dist/cli.js --version", "env": { "NO_COLOR": "1" }, "expect": { "regex": "^\\d+\\.\\d+" } }
], "stopOnError": true }
```

`omega_batch` waits for the verdict (up to `waitMs`, default 45s) and answers in the same call. Success is one line:

```
batch job-xxxx: success 2/2 (3.1s): build | smoke
```

A failure shows the exit code and the **tail** of the output, where errors are:

```
batch job-xxxx: failed 1/2 (0.4s)
  [FAIL] 1. build (process)
      exit=2
      src/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.
  [--] 2. (halted) -- stopOnError
```

- `expect` is checked against the **full** output. Output over 4000 chars goes to an `artifact://` ref.
- Waiting for a condition: `"until": {"every": "30s", "timeout": "10m", "failExit": [2], "failRegex": "fatal"}` reruns the step's own `command_line` until it passes (exit 0 plus `expect`). `failExit` / `failRegex` stop at once, and so does a check that cannot run (exit 126/127). Defaults: every 10s, timeout 10m (max 6h). The verdict says how many polls it took.
- Progress: when the host sends a `progressToken`, each finished step and each poll is reported with `notifications/progress`. Claude Code moves a call to the background after 120s, so for that client a batch still running at 110s answers early with the steps that already finished (only if there are any); `OMEGA_PARTIAL_MS` changes the moment for any host, `0` turns it off.
- `show` output is included for failed, partial and still-running batches too, not only on success.
- Still running after `waitMs`: the reply has the job id; `omega_batch_status {id, waitMs}` picks it up. `cancel: true` kills the running step's process group. A cancelled batch is reported as `[cancelled]`, not as a failure (and not as a pass: `forge-wait` still exits 1).
- Long jobs: submit with `waitMs: 0`, then run `node bin/forge-wait.mjs <jobId>` as a host background command; it exits with the verdict (0 = pass), waking the agent without polling. Raise the wait cap for hosts with long tool timeouts via `OMEGA_MAX_WAIT_MS` / `OMEGA_DEFAULT_WAIT_MS`; the tool descriptions state the configured values. Job files are written atomically, so `forge-wait` never reads half a file.
- `cleanup: true` on the batch stops whatever the steps left running in the background (e.g. `nohup next dev &`) when the job ends; the verdict line says `[cleanup: stopped background processes of N step(s)]`. Off by default, because some steps start services on purpose.
- `omega_edit` misses say where the text nearly matched: `matches ignoring whitespace at line 12 (indent: you have "   ", file has "  ")`, or the line where it diverges, so the edit can be fixed without re-reading the file. A failed call also returns a retry id: `omega_edit {"retry":"retry-…","fix":{"6":{"oldString":"…"}}}` sends only the wrong edit again and re-verifies all of them.
- Output is never cut silently: lines are clipped to keep the context small (300 chars; 1000 with `show: "all"`), but a clipped line ends in `... [+N chars]` and the step header says where the whole text is. A failed batch with more than 9500 chars of output is returned as a normal result starting with `NOT A PASS`, because Claude Code cuts the middle out of long error results.
- Regexes accept a leading `(?i)`, `(?s)` or `(?m)`. Step commands are not in argv, so `pgrep -f` / `pkill -f` do not match the step itself.
- Job state is on disk after every step; after a restart an unfinished job reads as `interrupted`.
- `format: "json"` gives structured per-step fields; `verbose: true` adds output.

## Tools

Nine tools, about 1.8k tokens of schema in total.

| Tool | What it does |
|---|---|
| `omega_batch` | Bash steps with expect checks; verdict in one call |
| `omega_batch_status` | Wait for / cancel a batch that outlived `waitMs` |
| `omega_read` | Many files in one call: slices, regex-filtered lines, outlines |
| `omega_grep` | path:line search (rg, `grep -E` fallback) |
| `omega_edit` | Multi-file exact-string edits, all-or-nothing; short summary + undo id; `undo:"<id>"` rolls back |
| `vfs_local_write` | Atomic file write without shell quoting |
| `omega_sqlite` | Read-only SQL on any sqlite file |
| `artifact` | Long output: regex lines with context, a slice, or the last 80 lines |
| `omega_health` | Self-check |

`omega_flow` (multi-step tool composition, see `OMEGA-FLOW.md`) is off by default; set `OMEGA_FLOW=1` to advertise it.

## Configuration

Everything works with defaults. Common overrides:

| Variable | Default / meaning |
|---|---|
| `OMEGA_ARTIFACT_DIR` | `~/.omega-mcp/artifacts` |
| `OMEGA_JOB_DIR` | `/tmp/omega-jobs` — batch job state |
| `OMEGA_SNAP_DIR` | `/tmp/omega-snaps` — omega_edit undo snapshots |
| `OMEGA_MCP_LOG` | `/tmp/omega-mcp.log` |
| `OMEGA_INLINE_LIMIT` | 20000 — output kept inline before spilling to an artifact |
| `OMEGA_DEFAULT_TIMEOUT` | 120000 ms per step |
| `OMEGA_CWD` | default working directory (home if unset) |
| `OMEGA_FLOW=1` | advertise omega_flow (limits: see `OMEGA-FLOW.md`) |
| `OMEGA_FORCE_GREP` | `1` pins omega_grep to the grep fallback |

Batch shells get `/opt/homebrew/bin` and `/usr/local/bin` prepended to PATH; a per-step `env.PATH` still wins.

## Development

```bash
npm test
```

The MCP server loads code once at startup: restart the host after changing it.

omega_grep keeps rg and the grep fallback in step: the fallback uses ERE (so `a|b` works) and passes exactly one matcher flag (GNU grep rejects `-E -F`). `OMEGA_GREP_TRACE=1` dumps the argv so the suite can assert on it.
