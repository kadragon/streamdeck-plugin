# Runbook

## Quick Start

### Prerequisites

- Node.js 24 for the Stream Deck package (`node --version`)
- npm (`npm --version`)
- Stream Deck CLI available as `streamdeck` for linking/validation
- Bash and `jq` for the Claude status-line wrapper and harness scripts
- Windows 10 or later for the System Monitor action
- NVIDIA driver with `nvidia-smi.exe` available on PATH for GPU readings

### Setup

```bash
npm install
npm test
npm run check
streamdeck link com.kadragon.aiusage.sdPlugin
```

Configure Claude Code's status line to call:

```text
bash /c/dev/stream-deck-plugin/scripts/statusline-usage-snapshot.sh
```

The wrapper writes `claude.json` and `claude-history.jsonl` to `~/.claude/ai-usage`, or to `$CLAUDE_CONFIG_DIR/ai-usage` when that variable is set, then forwards stdin to the latest `claude-hud` plugin when available.

### System Monitor

The **System Monitor** action is Windows-only and is hidden on macOS. Choose CPU, GPU, RAM, disk, network,
GPU memory, or GPU power in its Property Inspector. GPU metrics use the selected NVIDIA GPU index. The
CPU temperature (shown on the CPU key) and the GPU temperature tint the key background; the
other metrics use a neutral metric background. CPU utilization, RAM, disk, and network values come from
locale-independent CIM performance classes. CPU temperature prefers the true package sensor published by
LibreHardwareMonitor or OpenHardwareMonitor over WMI; with neither running it falls back to
`MSAcpi_ThermalZoneTemperature` (plus a `Get-Counter` fallback), which is a chassis sensor rather than
the CPU package. Neither monitor is bundled — install and run one to get the package reading. NVIDIA utilization, temperature, memory, and
power come from:

```text
nvidia-smi.exe --query-gpu=index,utilization.gpu,temperature.gpu,memory.used,memory.total,power.draw --format=csv,noheader,nounits
```

The key refreshes when it appears and on system wake. Set **Refresh** to 10–120 seconds (default 15).
All visible monitor keys and dials share the shortest interval. Hiding the fastest one lets the others
return to their own shortest interval. If PowerShell counters, `nvidia-smi.exe`, or an individual reading is unavailable or
invalid, that field shows `--` rather than zero. A gauge under the value shows how full the metric is;
a missing reading draws no fill at all, so it can never be read as a low value. On CPU and GPU the
measured temperature is shown as a value and also tints the key background: green below 60 C, amber
from 60 through 79.9 C, and red at 80 C or higher. A GPU index other than 0 is named in the header.

On Stream Deck+, the action uses its own dial layout: turn the dial to change the displayed metric
(two detents per step, wrapping in both directions, persisted to the action's settings), and push the
dial or tap the touch strip to take a fresh reading immediately instead of waiting out the interval.

### HC Agent Status

Add **HC Agent Status** twice to show both counts. In each key's Property Inspector, set **Show**
to **Running** or **Waiting**. Existing keys default to Running. Running counts live HC sessions
reporting `working`; Waiting counts live `blocked`, `idle`, and `done` sessions. Press either key to
focus a matching session in the running Herdr app. Repeated presses cycle through that key's sessions;
quick presses queue, each advancing one session.
The keys refresh every five seconds while visible,
on wake and when pressed. A failed read displays `--`.

Install Herdr Core and make `hc` available on the Stream Deck process's PATH. Terminal focus also
requires `herdr-app` on PATH. On Windows, the standard per-user installations of both commands work.
Run `hc ls --json` to verify the local CLI and see the terminal list the key reads.

### Service Status

Add **Service Status** and enter up to three services in its Property Inspector: a short label and a full
`http://` or `https://` URL each. **Slow above (ms)** sets when a response counts as slow (200–5000, default
1000). A key without a URL shows `SET UP`; an entry that is not a full http(s) URL, or that contains a user
name or password, shows `URL?`. A URL is saved, and first requested, when you press Enter or leave its field,
so a half-typed address is never contacted.

Each row is green (up), amber (slow) or red (`DOWN`), with the response time in milliseconds. Press the key
to open the first service that is down, otherwise the slowest slow one, otherwise the first.
`docs/architecture.md` → *Data Access* lists which HTTP statuses count as up.

### Next Event

Add **Next Event** and paste the calendar's **Secret address in iCal format**, found on the web under Google
Calendar → Settings → the calendar → *Integrate calendar*. Treat it like a password: anyone holding it can read the
calendar. If it leaks, reset it on the same page. The field is masked, and the address is saved when you press
Enter or leave the field.

**Add calendar** adds up to ten calendars to one key, and **Remove** takes one away. Since the addresses are masked, an
optional name helps to tell them apart; it is shown only in the inspector.

The key shows today's next event of all its calendars with its start and the time left, amber from ten minutes
before the start, and `NOW` with the end time while it runs. `겹침` marks an overlap with another event today; no
badge does not mean the time is free. Press it to open Google Calendar. `SET UP` means no
address, `URL?` that an address is not `https://calendar.google.com/...`; the inspector marks which one.
`docs/architecture.md` → *Data Access* lists the other states.

### Pull Requests

Add **Pull Requests** to count the open pull requests that wait for you: your own, those waiting for your review, and on
GitHub also those others opened in your repositories. Drafts and archived repositories are left out.

- **GitHub** (on by default) needs the `gh` CLI signed in: `gh auth login`.
- **Forgejo URL** is optional, https only and works on Windows. It uses the sign-in git has stored for that host in the
  Windows credential store, which exists once you have pushed or fetched over https there. It is saved when you press
  Enter or leave the field.

Press the key to open the first pull request with failed CI, otherwise the first one, otherwise the list of pull requests.
`docs/architecture.md` → *Data Access* lists what the key shows in each state.

### Verify

- `npm run typecheck` exits 0.
- `npm test` exits 0.
- `npm run build` creates `com.kadragon.aiusage.sdPlugin/bin/plugin.js`.
- `npm run check:package` exits 0 after the build and confirms the generated package entry point and metadata,
  and runs `streamdeck validate` over the package — the only check that rejects a custom encoder layout
  whose item rects overlap, which would otherwise stop the dial from loading at runtime.
- `streamdeck link` installs the package; press a configured key after the corresponding source has produced local data.

## Build and Check

| Command | Purpose |
|---------|---------|
| `npm run typecheck` | TypeScript check without emitting |
| `npm test` | Focused usage, metrics, and rendering tests |
| `npm run build` | Rollup production bundle |
| `npm run check:principles` | Golden-principle structural checks with agent-readable fixes |
| `npm run check:package` | Manifest, generated package output, and `streamdeck validate` (incl. custom layouts) |
| `npm run check` | Typecheck, principle checks, and build |
| `npm run watch` | Watch/rebuild and restart the linked plugin |
| `streamdeck validate` | Remote Stream Deck package validation; requires network access |

## Tests

The product test suite uses Node's test runner through `tsx`. It covers reader validation, reset-aware
burn rate, local metric parsing/sampling, service checks, calendar downloads and Forgejo reads against a localhost server, calendar recurrence, no-data rendering, and the harness check. Run `npm test` before
changing reader or burn-rate behavior.

## Harness Operations

| Command | Purpose |
|---------|---------|
| `bash scripts/validate-harness.sh` | Structural harness validation and maturity report |
| `bash tools/sweep.sh` | Manual five-check harness sweep |
| `bash tools/sweep.sh --quick` | Principle check only |
| `bash scripts/sync-claude-md.sh` | Repair the pure `CLAUDE.md` pointer |
| `bash scripts/symlink-guard.sh` | Repair `.agents/skills` |
| `bash scripts/check-context-size.sh` | Warn on an oversized always-loaded instruction file |

## Deployment

There is no automated publish/deploy workflow. Build and link the local `.sdPlugin` directory with Stream Deck CLI. Run `streamdeck validate` only when network access to Elgato is available.

## Common Failures

### Claude key shows `no data`

**Cause:** The status-line wrapper has not received a payload with `seven_day.used_percentage`, `jq` is unavailable, or Claude Code runs with a `CLAUDE_CONFIG_DIR` that differs from the key's **Claude directory**.

**Fix:** Run Claude Code once with the wrapper configured; install/verify `jq`; inspect `~/.claude/ai-usage/claude.json`. With `CLAUDE_CONFIG_DIR` set, enter the same value as the key's **Claude directory** and inspect `ai-usage/claude.json` under it.

### Service Status shows `DOWN` but the browser opens the page

**Cause:** The Stream Deck process uses a proxy that cannot reach the host, the URL itself answers 404 or 5xx, or the
browser uses a proxy script the plugin does not read.

**Fix:** Find `service check failed for` in the plugin log for the reason. For an internal host, add it to `NO_PROXY`
in the environment Stream Deck starts with, then restart the Stream Deck app.

### Next Event shows `ERROR` or an amber dot

**Cause:** At least one calendar could not be downloaded or read completely, or its address is invalid.

**Fix:** Find `calendar N not up to date:` in the plugin log; N is its position in the Property
Inspector. `HTTP 404` or a response that is not a calendar means the address is wrong or was reset: copy it again. `timed out` or a code such as `ENOTFOUND` points to the network or proxy.
`some entries could not be read` means an event uses something the plugin does not support, such as `RDATE`; the
others are still shown.

### Pull Requests shows `ERROR` or an amber dot

**Cause:** GitHub or the Forgejo server could not be read completely.

**Fix:** Find `pull requests not up to date:` in the plugin log.

| Reason | Fix |
|--------|-----|
| `GitHub ... not signed in` | Run `gh auth login` |
| `Forgejo ... not signed in` | Run `git fetch` in a repository of that server over https and sign in, so that git stores a valid sign-in |
| `the gh command was not found` | Install the GitHub CLI |
| `timed out` or a code such as `ENOTFOUND` | Check the network; add a server the proxy cannot reach to `NO_PROXY` in the environment Stream Deck starts with |
| `some pull requests could not be read` | More are waiting than one read covers, or the account may not read a part of them |

### Reading is stale

**Cause:** The source tool has not written a fresh observation for six hours.

**Fix:** Run the source tool and let its reader produce a new observation. Stale means old data, not zero usage.

### Build output is missing

**Cause:** `npm run build` was not run or `node_modules` is absent.

**Fix:** Run `npm install`, then `npm run check`; do not hand-edit `com.kadragon.aiusage.sdPlugin/bin/`.

### Harness validation warns about executable line endings

**Cause:** A shell/Python file was saved with CRLF.

**Fix:** Preserve the `.gitattributes` LF rule and convert the file before committing.

### Windows Git shows unrelated line-ending changes

**Cause:** `core.autocrlf=true` can rewrite existing repository text files while a feature is being staged.

**Fix:** Set `git config core.autocrlf false` in the repository, then review with
`git diff --ignore-space-at-eol` before committing.

## Sweep Trigger Policy

Manual, by default: run `bash tools/sweep.sh` between features or after a harness change. CI runs `npm run check` and the generated package-output check on pushes to `main` and pull requests; `npm test` there also runs harness validation on a copy of the repository. The full sweep remains a manual maintenance operation.

## Scratchpad Convention

Intermediate artifacts live in the session scratchpad directory (path given in the system prompt).
Naming: `{phase:02d}_{agent}_{artifact}.{ext}`

Ephemeral — gone at session end, no cross-session resume.

Separate mechanism: delegation-gate evidence files live in `.claude/tmp/` (gitignored, session_id-stamped — see `references/enforcement-template.md`).
