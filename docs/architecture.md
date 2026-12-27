# Architecture

## Stack

| Layer | Technology |
|-------|------------|
| Language | TypeScript (`package.json` declares `^5.2.2`) |
| Runtime | Node.js 24 in the Stream Deck manifest |
| SDK | `@elgato/streamdeck` |
| Build | Rollup with TypeScript, Node resolution, CommonJS, and Terser |
| Packaging | Stream Deck `.sdPlugin` manifest and generated `bin/plugin.js` |
| CI | GitHub Actions (`.github/workflows/ci.yml`) |

## Source Layout

```text
src/plugin.ts                  # SDK registration and wake-up refresh
src/actions/weekly-limit.ts    # Settings, lifecycle, ticker, source selection
src/actions/system-metrics.ts  # Windows-only lifecycle, shared refresh interval, wake refresh
src/actions/hc-agent-status.ts # Visible-key polling and HC status rendering
src/render.ts                  # Pure SVG key-face rendering and time formatting
src/metrics/windows.ts         # Local PowerShell/Get-Counter and nvidia-smi reader
src/metrics/types.ts           # Supported local system metric names
src/hc/status.ts               # Local HC status reader and Herdr terminal focus command
src/usage/types.ts             # Reading/sample contracts and no-data error
src/usage/burn-rate.ts         # Reset-aware burn-rate projection
src/usage/claude.ts            # Claude snapshot/history file reader
src/usage/codex.ts             # Codex rollout file reader and cache
src/usage/codex-window.ts      # Weekly-window choice shared by the rollout and endpoint payloads
scripts/statusline-usage-snapshot.sh
                               # Claude status-line stdin -> local snapshot/history
com.kadragon.aiusage.sdPlugin/
  manifest.json                # Stream Deck package contract
  ui/weekly-limit.html         # Property Inspector settings
  ui/system-monitor.html       # Local system metric selector
  layouts/system-monitor.json  # Stream Deck+ dial feedback layout
  imgs/                        # Checked-in package artwork
  bin/                         # Generated build output; do not edit
```

## Layer Rules

### Dependency Direction

```text
plugin -> actions -> render
                  -> usage -> types
                  -> metrics
```

`src/usage/` must not depend on SDK/UI modules. `src/render.ts` is pure and must not read files or call SDK APIs. `src/plugin.ts` owns SDK connection and lifecycle wiring.

### Boundaries

- `WeeklyLimit` is the only action-level coordinator for settings, refresh cadence, and key updates.
- `SystemMonitor` is the Windows-only action-level coordinator for metric refresh and key/encoder updates.
- `HcAgentStatus` shares one local HC read across visible keys and renders the configured count per key.
  Each display mode cycles focus independently through its matching live sessions in Herdr.
  Presses queue in order; a press still queued after the last key disappears focuses nothing.
- Usage readers return `UsageReading`; invalid or missing local data becomes `NoUsageDataError`.
- `renderKey` accepts a `KeyFace` and returns an SVG data URI; user-controlled caption text is escaped.
- The Property Inspector sends settings through Stream Deck events; the ticker uses the latest event payload rather than polling IPC.
- `SystemMonitor` shares a sample and a ticker across visible keys and encoders. The shortest visible
  interval wins (10–120 seconds, default 15). Wake queues a fresh sample behind any running read.
  If no monitor is visible, the first one to return requests that sample.
- The System Monitor Property Inspector supplies the selected metric and GPU index through settings events; the ticker uses the latest event payload.
- `readWindowsMetrics` rejects non-Windows hosts and keeps missing or invalid metric fields undefined.
- System Monitor action metadata is Windows-only even though the package also supports macOS for other actions.

## Data Access

Claude uses the newest valid status-line observation from `~/.claude/ai-usage/claude.json` or Herdr's
`data/account-usage-claude.json` under `HERDR_APP_HOME` (default `~/.config/herdr-app`). Both sources use the wrapper's
`claude-history.jsonl` for burn-rate estimates. When the snapshot matches a history entry, later
entries in the same second are excluded. A key with a **Claude directory** (the value of
`CLAUDE_CONFIG_DIR`) reads only `ai-usage/` under that directory and never the Herdr file, because that file does
not identify its account. Codex data comes from
`~/.codex/sessions/**/rollout-*.jsonl` plus one usage-only endpoint — `GET
https://chatgpt.com/backend-api/wham/usage`, the same request the Codex CLI polls — authorised with the
user's own local credentials from `~/.codex/auth.json`. The endpoint supplies the current percentage and
reset time, the rollouts supply the burn-rate history, and any endpoint failure (expired token, non-200,
network error) falls back to the rollout-only reading. The plugin makes no other network calls, and
`npm run check:principles` enforces that: `src/usage/codex-api.ts` is the only source file allowed to
open a network client, because it is the only one holding the OAuth bearer token. The fallback is no
longer silent — the reader hands the reason (`no-credentials`, `http-error`, `network-error`,
`unreadable-body`, `invalid-body`) back to `src/actions/weekly-limit.ts`, which logs it through the
SDK logger once per live attempt, so `src/usage/` still imports nothing from `@elgato/streamdeck`.
Each stage of the request reports its own reason, and a `network-error` carries the flattened `cause`
chain, because `undici` reports every transport failure as the same `TypeError: fetch failed`.

That request is issued through `undici`'s `EnvHttpProxyAgent`, so it honours `HTTP_PROXY`, `HTTPS_PROXY`,
and `NO_PROXY`. Node's global `fetch` ignores those variables unless the process was started with
`NODE_USE_ENV_PROXY=1`, which a plugin cannot control; behind a proxy without the agent every request
times out and the reading silently degrades to rollouts only. The agent is created once per process,
because the endpoint is polled per refresh tick, and it pins HTTP/1.1 with `allowH2: false`: Rollup's
CommonJS interop breaks `undici`'s internal `node:http2` binding, so a bundled h2 request fails with
`http2.connect is not a function` and degrades to rollouts forever. That failure appears only in the
built bundle — running the source directly negotiates h2 successfully — so the test suite, which injects
its own transport, cannot observe it. `npm run check:principles` guards the option. `undici` is also why the manifest must pin Node.js 24 or
newer — its cache store imports `node:sqlite`, and an older runtime fails to load the bundle at all.

The shell wrapper creates the Claude files from status-line stdin and forwards the original payload to the configured status-line program.

HC agent status comes from the local Herdr Core CLI via `hc ls --json` with a bounded timeout.
The reader counts live terminal root statuses only. Unavailable or invalid output is kept distinct
from a valid list with zero matching statuses.

The System Monitor data path is Windows-only. CPU utilization, RAM, disk usage, and network throughput
come from local CIM classes (`Win32_PerfFormattedData_*`, `Win32_OperatingSystem`, `Win32_LogicalDisk`),
chosen over `Get-Counter` paths because counter names are localized. CPU temperature is read as a chain:
the real package sensor from the `root/LibreHardwareMonitor` (then `root/OpenHardwareMonitor`) `Sensor`
class when either provider is running, otherwise the ACPI chassis zone from `MSAcpi_ThermalZoneTemperature`
with a `Get-Counter` fallback. NVIDIA utilization, temperature, memory, and power come from
`nvidia-smi.exe`, with the selected GPU index retained in settings. The NVIDIA driver's utility must be
available on PATH. Missing counters, a missing NVIDIA utility, and invalid ranges leave only the affected
fields unavailable.

## Key Abstractions

1. `UsageReading` — current percentage, observation time, optional reset, and prior samples.
2. `currentWindowSamples` — drops samples before the latest percentage decrease, treating it as a reset boundary.
3. `WeeklyLimit` — maps source/settings/lifecycle events to refresh and rendering.
4. `KeyFace` — render-only state for source branding, stale data, danger threshold, and burn warning.
5. `SystemMetrics` — optional CPU/GPU utilization and temperature fields from local Windows sources.
6. `SystemMonitorFace` — render-only selected-utilization layout with unavailable placeholders and temperature-colored backgrounds.
