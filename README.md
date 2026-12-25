# Stream Deck plugin

A personal Stream Deck plugin bundling the keys I use while working with terminal AI agents. Almost
everything is read from local files or native local commands; the single exception is the Codex usage
endpoint below, called with your own local credentials.

| Action | What the key does |
| --- | --- |
| **Weekly Limit** | Shows how much of the weekly rate-limit allowance Claude Code or Codex CLI has consumed |
| **System Monitor** | Shows local Windows CPU, RAM, disk, network, NVIDIA GPU, memory, and power metrics |
| **HC Agent Status** | Shows running and input-waiting HC agents |
| **Break Timer** | Counts down a work interval and shows when to take a break, without interrupting work |

## System Monitor (Windows)

The **System Monitor** action is Windows-only and hidden on macOS. Choose CPU, GPU, RAM, disk, network,
GPU memory, or GPU power in the action's Property Inspector. GPU metrics use the selected NVIDIA GPU
index. Each key shows the metric name, the reading, and a gauge of how full that metric is; a missing
reading shows `--` with no gauge fill, so it is never mistaken for a low value. The CPU temperature
(shown on the CPU key) and the GPU package temperature are displayed as a value and also tint the
background.

On Stream Deck+ the action also runs on a dial: rotating changes the metric, and pushing the dial or
tapping the touch strip forces an immediate reading. The CPU key uses the true package sensor
when LibreHardwareMonitor or OpenHardwareMonitor is running, and otherwise falls back to the ACPI
thermal zone, which reflects chassis heat rather than the package. CPU utilization, RAM, disk, and network come from local Windows CIM
performance classes without an API. NVIDIA metrics come from:

```text
nvidia-smi.exe --query-gpu=index,utilization.gpu,temperature.gpu,memory.used,memory.total,power.draw --format=csv,noheader,nounits
```

The NVIDIA driver must provide `nvidia-smi.exe` on PATH. The key refreshes every fifteen seconds and
refreshes again after system wake. Missing counters, an unavailable `nvidia-smi.exe`, and invalid
readings show `--`; they are never displayed as zero. Available temperatures tint the background green
below 60 C, amber from 60 through 79.9 C, and red at 80 C or higher.

## Weekly Limit — where the numbers come from

| Source | Origin | Freshness |
| --- | --- | --- |
| Codex CLI | `GET https://chatgpt.com/backend-api/wham/usage` (the request the Codex CLI itself polls), authorised with `~/.codex/auth.json`; falls back to `~/.codex/sessions/**/rollout-*.jsonl` → last `token_count` event's `rate_limits` window whose `window_minutes` is closest to 10080 (7 days) | Live, or as of the last Codex turn when the endpoint is unavailable |
| Claude Code | `~/.claude/ai-usage/claude.json`, or the same file under the key's **Claude directory** (+ `claude-history.jsonl`), written by `scripts/statusline-usage-snapshot.sh` | As of the last status-line render |

The Codex key therefore keeps refreshing even while you are not running Codex; the rollout files are
still read, because they carry the observation history the burn-rate estimate needs. The access token in
`auth.json` expires after about ten days — once it has, the plugin skips the request entirely and shows
the rollout-only reading until running `codex` once makes the CLI renew it.

Behind a corporate or campus proxy the request still gets through: it goes out via undici's
`EnvHttpProxyAgent`, which honours `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY`. Node's own `fetch`
ignores those variables unless the process is launched with `NODE_USE_ENV_PROXY=1`, which Stream Deck
does not do, so without the agent every request would simply time out into the rollout fallback.

Claude Code does not persist rate-limit percentages anywhere. It pushes them to the status line on
stdin and nowhere else, so `scripts/statusline-usage-snapshot.sh` wraps the status line: it tees the
payload into a JSON snapshot and then forwards it untouched to the real status line command
(claude-hud). Without that wrapper the Claude key shows `no data`.

### Claude Code with `CLAUDE_CONFIG_DIR`

The wrapper writes to `$CLAUDE_CONFIG_DIR/ai-usage`, or `~/.claude/ai-usage` when the variable is not
set. The Stream Deck app usually cannot see a variable set in a shell, so tell the key instead: set its
**Claude directory** to the same value as `CLAUDE_CONFIG_DIR`, without the `ai-usage` part. Use an
absolute path or one starting with `~`. On Windows write it as `C:\Users\me\.claude-work`, not the Git
Bash form `/c/Users/me/.claude-work`.

A blank setting reads `~/.claude/ai-usage` and Herdr's own Claude capture, whichever is newer. A key with
a directory reads only that directory: Herdr's capture does not say which account it belongs to. If you
run two accounts, set the directory on both keys, `~/.claude` for the default account, so neither key can
show the other account's value.

A reading older than six hours is marked stale — amber dot, amber caption, dimmed number — because it
means the tool itself has not run recently, not that usage is at zero. The caption wording keeps the
two durations apart: `in 3d 12h` counts down to the weekly reset, `4d 14h ago` is the age of the
reading. Past the alert threshold the number turns red while the label keeps the source's brand colour.

## Burn rate

When the recent rate of consumption would exhaust the allowance *before* the window resets, the caption
switches to that estimate in red — `out in 4h 20m` — because that is the case worth acting on. Otherwise
it stays on the reset countdown.

The estimate uses only samples since the last reset: a percentage that drops means the window rolled
over, and averaging across that boundary would understate the current rate. It is withheld unless the
samples span at least 10 minutes and rise by at least 0.5 points, so a flat or very short series
produces no projection rather than a wild one.

Codex needs no extra plumbing — a rollout records `rate_limits` on every turn, so the series is already
there; the live endpoint supplies the current percentage the series is projected forward from. Claude Code has only the transient status-line payload, so the wrapper appends one line to
`claude-history.jsonl` per *change* in the percentage (the status line renders far more often than the
number moves), trimming the file at 500 lines.

## Setup

```bash
npm install
npm run build
streamdeck link com.kadragon.aiusage.sdPlugin
```

Then point Claude Code's status line at the wrapper in `~/.claude/settings.json`:

```json
"statusLine": {
  "type": "command",
  "command": "bash /c/dev/stream-deck-plugin/scripts/statusline-usage-snapshot.sh"
}
```

The wrapper currently hard-codes claude-hud as the downstream status line; edit its last line if you
use a different one.

## Development

```bash
npm run watch   # rebuilds and restarts the plugin in Stream Deck
```

`streamdeck validate` needs network access to Elgato's servers and will fail behind a blocking proxy;
it is not required to run the plugin locally.

## Key configuration

Each key's Property Inspector exposes:

- **Source** — Claude Code or Codex CLI
- **Claude directory** — the `CLAUDE_CONFIG_DIR` of the account to show; blank reads `~/.claude` (Claude Code only)
- **Refresh** — how often the local files are re-read (15–600s, default 60s)
- **Alert at** — percentage at which the number turns red (50–100%, default 90%)
- **Usage page** — the URL a press opens; blank falls back to the default for the source

Pressing a key opens the usage page in the default browser. Keys refresh on their own interval, so a
press does not re-read. Defaults:

| Source | Usage page |
| --- | --- |
| Claude Code | `https://claude.ai/settings/usage` |
| Codex CLI | `https://chatgpt.com/?openaicom_referred=true#settings/Usage` |

Keys also refresh automatically when the machine wakes from sleep (`onSystemDidWakeUp`), since nothing
is read while it is asleep.

## HC Agent Status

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

## Break Timer

The **Break Timer** action counts down a work interval (1–180 whole minutes, default 25, set in the
Property Inspector). Press the key to start, press again to pause, and again to resume. When the time is
up the key turns green and shows `Take a break`; it does not blink, alert, lock the screen, or block
input, and the next interval starts only when you press the key. The countdown is anchored to an
absolute end time, so after the machine wakes from sleep the key shows the true remaining time — or the
break, if the end passed while asleep. Timer state is held in memory only: restarting the plugin or
changing the interval returns the key to `READY`. Nothing about keystrokes or app usage is recorded.
