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
src/actions/service-status.ts  # Service settings, visible-key polling, opening the worst service
src/actions/next-event.ts      # Calendar addresses, visible-key polling, opening the calendar page
src/actions/pull-requests.ts   # Source settings, visible-key polling, opening a pull request
src/render.ts                  # Pure SVG key-face rendering and time formatting
src/metrics/windows.ts         # Local PowerShell/Get-Counter and nvidia-smi reader
src/metrics/types.ts           # Supported local system metric names
src/hc/status.ts               # Local HC status reader and Herdr terminal focus command
src/services/check.ts          # Unauthenticated GET of one user-entered URL
src/services/monitor.ts        # Shared per-URL check schedule and failure counting
src/services/status.ts         # Service settings parsing, slow/down rows, worst-service choice
src/calendar/address.ts        # The only accepted calendar host
src/calendar/fetch.ts          # Bounded download of one private iCal address
src/calendar/events.ts         # Occurrences of a period, expanded by node-ical
src/calendar/feed.ts           # Shared per-address fetch schedule and last content
src/calendar/face.ts           # Merge of the calendars, choice of the event to show and the texts of the key
src/pulls/types.ts             # Pull request, read outcome and source contracts
src/pulls/settings.ts          # Source settings parsing and list pages
src/pulls/command.ts           # Child process without a window, bounded, without a throwing error
src/pulls/github.ts            # GitHub searches through the gh CLI
src/pulls/forgejo.ts           # Forgejo API reads with the sign-in stored by git
src/pulls/monitor.ts           # Shared per-source read schedule and last result
src/pulls/face.ts              # Merge of the sources into the counts of the key
src/response-body.ts           # Response text up to a size limit
src/error-message.ts           # Error cause chain flattened, or reduced to a code, for logs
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
  ui/service-status.html       # Service labels, URLs and slow threshold
  ui/next-event.html           # Private iCal addresses, added and removed per key
  ui/pull-requests.html        # GitHub switch and Forgejo address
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
                  -> services
                  -> calendar
                  -> pulls
```

`src/usage/` must not depend on SDK/UI modules. `src/render.ts` is pure and must not read files or call SDK APIs. `src/plugin.ts` owns SDK connection and lifecycle wiring.

### Boundaries

- `WeeklyLimit` is the only action-level coordinator for settings, refresh cadence, and key updates.
- `SystemMonitor` is the Windows-only action-level coordinator for metric refresh and key/encoder updates.
- `HcAgentStatus` shares one local HC read across visible keys and renders the configured count per key.
  Each display mode cycles focus independently through its matching live sessions in Herdr.
  Presses queue in order; a press still queued after the last key disappears focuses nothing.
- `ServiceStatus` shares one `ServiceMonitor` across visible keys, so a URL is checked once per interval
  however many keys show it. The slow threshold is applied per key when rendering.
- `NextEvent` shares one `CalendarFeeds` across visible keys, so an address is fetched once per interval. The
  remaining time is computed locally on each tick, and an image is sent only when it changed.
- `PullRequests` shares one `PullMonitor` across visible keys, so GitHub and each Forgejo server are read once per
  interval. An image is sent only when it changed.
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
network error) falls back to the rollout-only reading. The only other network calls are the
service checks, the calendar download and the Forgejo reads described below. `npm run check:principles` enforces that:
`src/usage/codex-api.ts`, `src/services/check.ts`, `src/calendar/fetch.ts` and `src/pulls/forgejo.ts` are the only
source files allowed to open a network client. Only the first may hold the OAuth bearer token and only the last the
Forgejo credential. The fallback is no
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

Service Status requests the URLs entered in the Property Inspector; none ships by default. `src/services/check.ts`
sends a GET without credentials, cookies or custom headers, does not follow redirects, discards the body
unread and gives up after 10 seconds. It measures the time until the response headers arrive, including
connection setup and any proxy.

| Response | Result |
|----------|--------|
| 2xx, 3xx | Up. A redirect to a login page is a normal answer from a service behind sign-in. |
| 401, 403, 405, 429 | Up. The service is running but wants sign-in, another method or fewer requests. |
| Other 4xx | Failure. A 404 is what a front server returns when the application behind it is not deployed; a 407 comes from the proxy. |
| 5xx, timeout, DNS, connection or TLS error | Failure |

Each URL is checked every 60 seconds while a key showing it is visible. The first failure keeps the last answer,
dimmed; the second in a row shows `DOWN`. A URL without any answer yet shows `...`, even after its first
failure. Results older than five minutes, and all results on wake, are forgotten, so failures on either
side of a pause never add up to `DOWN`. The first failure of each run is logged with the host name only.

The checks use their own `EnvHttpProxyAgent` with the same `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` and
`allowH2: false` behaviour as the Codex request. An internal host the proxy cannot reach must be listed in
`NO_PROXY`; even `localhost` is proxied otherwise. The agent also trusts the operating system's certificate
store, because a service signed by a private CA would otherwise show as down while the browser opens it.

Next Event downloads the private iCal addresses of one or more Google calendars, entered in the Property
Inspector. Such an address is a secret: anyone holding it can read the calendar. Only
`https://calendar.google.com` is accepted, redirects are followed only within that host, and logs name the kind of failure without the address, the
underlying error message or any event content. A calendar is logged by its position in the inspector, such as
`calendar 2`. The addresses are stored in the key's Stream Deck settings: the first one in `url`, where versions
with a single calendar kept theirs, and the others in `more`. The optional names are for the inspector only. The
inspector offers at most ten calendars per key, because each is a download of up to 10 MB every five minutes.

An address is fetched every five minutes while a key showing it is visible, and at once on wake. The first two
failures in a row are retried after a minute. A download may take 20 seconds and 10 MB after decompression. The
same kind of `EnvHttpProxyAgent` as for the service checks applies the proxy variables, `allowH2: false` and the
operating system's certificates.

`node-ical` parses the feed and expands recurring events. It reads feeds leniently, so `src/calendar/events.ts`
adds the checks that keep a partial result from passing as a free day: the text must be a whole `VCALENDAR`, and
an entry with an unreadable date or rule, an unknown time zone or an `RDATE` (which the library ignores) marks
the content as incomplete. The library's warnings quote event content and are therefore muted.

The events of all calendars of a key are merged before one is chosen. Copies of an event in several calendars
share its UID and original start. A copy in a calendar that is not up to date is dropped when an up-to-date one has
the event as well, because it may have moved since. Between up-to-date copies the usual choice decides.

| Situation | Key |
|-----------|-----|
| An event is running | `NOW`, its title and when it ends |
| The next event starts within ten minutes | That event in amber, even while another one is running |
| Several events are running | The one that started last, so an event spanning days does not hide a meeting in it |
| Several events start together | The one that ends first |
| An event to show, but for any calendar the latest fetch failed, no answer has come yet (at first or after a wake), the content is older than ten minutes or the address is invalid | The event, dimmed and with an amber dot; the last content of a calendar is used for up to a day |
| Nothing left, content of every calendar complete and current | `NO EVENTS` |
| Nothing to show and for any calendar the latest fetch failed or the content is incomplete | `ERROR` |
| Otherwise nothing to show and for any calendar no answer yet, or a fetch after a wake still running | `...` |
| Otherwise nothing to show and any address invalid | `URL?` |

The `겹침` badge says that the shown event shares time with another one in what is left of today. It is claimed
only when the content of every calendar is complete and current; its absence therefore does not prove free time.
Events that only touch do not count, nor do copies: the same UID and original start, or the same title and times
for one copied by hand. When up-to-date copies of the other event disagree about its time, all of them must overlap.
A copy counts as disagreeing when it lies outside the 48 hours read or is all-day: `readCalendar` keeps no time for
it, only the answer to whether the calendar has that occurrence, so it can never be shown.

"Today" is the machine's local calendar day. All-day and cancelled events are left out.

Pull Requests counts the open pull requests that wait for the user, each once:

| Source | Counted |
|--------|---------|
| GitHub | Authored by the user, waiting for a review by the user or one of the user's teams, or opened by anyone in a repository the user owns |
| Forgejo | Authored by the user or waiting for the user's review |

Pull requests in archived repositories are left out. So are drafts, the user's own included: a draft asks nobody
for anything until it is marked ready, so its failing CI is no reason to turn the key red.

GitHub is read by the installed `gh` CLI with one GraphQL request, so the plugin never sees a GitHub token. Each of its
three searches returns at most 100 pull requests; more than that counts as an incomplete answer.

Forgejo is one server whose https address is entered in the Property Inspector; a path such as `/forgejo` is kept.
`src/pulls/forgejo.ts` runs `git-credential-wincred.exe get` from `git --exec-path` for exactly that host. That helper
only reads the Windows credential store. `git credential fill` is not used because it can open a prompt, and for lack
of an equivalent, Forgejo is not supported on macOS. The stored value goes into a Basic `Authorization` header, which
Forgejo accepts for passwords and tokens alike. It is read anew for every read, stays in local variables, and is never logged
or passed as an argument. All requests are GETs, and a redirect counts as a failure, so the header reaches no other
host. Two searches of up to 150 entries each are followed by two requests per pull request, for its head commit and
draft state and for the commit's combined status. `warning` counts as passed. An answer may
have 5 MB after decompression. The same kind of `EnvHttpProxyAgent` as for the
service checks applies the proxy variables, `allowH2: false` and the operating system's certificates.

Each source is read every two minutes while a key showing it is visible, and at once on wake. The first two failures in
a row are retried after 30 seconds. A `gh` or `git` command may take 20 seconds, the Forgejo requests of one read 30
seconds together. The last result of a failing source is used for up to an hour.

| Situation | Key |
|-----------|-----|
| Pull requests are waiting | Their number, and how many have failed or running CI. Red with a failure, otherwise amber while CI runs |
| The same, but a source failed, answered incompletely, has not answered yet (at first or after a wake) or has an invalid address, or its result is older than four minutes | The known pull requests, dimmed and with an amber dot |
| Nothing is waiting, and every source has just said so completely | `0` |
| Nothing to show and a source failed or answered incompletely | `ERROR` |
| Otherwise nothing to show and a source has no current answer yet | `...` |
| Otherwise nothing to show and the Forgejo address is invalid | `URL?` |

Logs name the source and the kind of failure, with `not signed in` apart from all others, and never a host, repository,
title or message of `gh`, `git` or the server.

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
