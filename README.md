# @oh-my-pi/voice-extension

[![Ready Agent 1](https://github.com/tjboudreaux/omp-jarvis/actions/workflows/readiness.yml/badge.svg)](https://github.com/tjboudreaux/omp-jarvis/actions/workflows/readiness.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Bun](https://img.shields.io/badge/runtime-bun-fbf0df.svg)](https://bun.sh)

Conversational **speech-to-speech** for [omp](https://omp.sh). Talk to the omp
coding agent and hear natural spoken replies, with instant barge-in — while omp's
full coding brain (its own model + tools, LSP, subagents) does the real work.

The OpenAI Realtime model is the **conversational host + supervisor**: it chats
directly and, for any real engineering, calls a bridge tool that drives omp's
agent loop, narrates progress, and relays the result faithfully. It never codes
itself.

**Contents:** [Requirements](#requirements) · [Install](#install) ·
[Usage](#usage) · [Configuration](#configuration) ·
[Voice and omp's plan/do modes](#voice-and-omps-plando-modes) ·
[Barge-in & echo](#barge-in--echo-read-this) ·
[Verification status](#verification-status) ·
[Design review](#design-review-tui-widget) ·
[Contributing](#contributing) · [License](#license)

## Requirements

- **omp** ≥ 17 (provides `@oh-my-pi/pi-coding-agent` and `@oh-my-pi/pi-tui` at runtime).
- **ffmpeg** or **SoX** on `PATH` (microphone capture + audio playback). On
  Windows, **SoX** is required (uses its `waveaudio` device both directions).
- **OpenAI access**: `OPENAI_API_KEY` in the environment, or an OpenAI login
  configured in omp.
- **Headphones** for the default always-listening mode — see *Barge-in & echo*.

## Install

```sh
git clone https://github.com/tjboudreaux/omp-jarvis.git
cd omp-jarvis && bun install
# symlink into an omp extensions dir:
ln -s "$(pwd)" ~/.omp/agent/extensions/voice
# or project-scoped:
ln -s "$(pwd)" <your-repo>/.omp/extensions/voice
```

Then in omp run `/reload-plugins` (or restart). You should see the **Voice**
label and the `/voice` command.

## Usage

```
/voice on              Start the voice session
/voice off             Stop it
/voice status          Show current state
/voice mode vad|ptt    Always-listening (headphones) or push-to-talk
/voice voice <name>    Set the spoken voice (e.g. marin, cedar)
/voice model <id>      Set the realtime model
/voice keytest         Show what your keyboard sends for 10s (PTT debug)
/voice reload          Re-read voice.json / env and apply live
/voice help            Show help
```

Speak naturally. Small talk and clarifications are answered directly; a real
request ("add a docstring to the top function in utils.py") is delegated to omp,
whose tool activity is narrated and whose final answer is spoken back. Say
**"stop"** (or "cancel"/"abort") to abort a running coding task.

## Configuration

Config resolves from defaults ← `~/.omp/agent/voice.json` ← `<cwd>/.omp/voice.json`
← `OMP_VOICE_*` env. Example `voice.json`:

```json
{
  "model": "gpt-realtime-mini",
  "voice": "marin",
  "mode": "vad",
  "pttKey": "ctrl+space",
  "autostart": false,
  "vad": { "threshold": 0.5, "prefix_padding_ms": 300, "silence_duration_ms": 500 },
  "echoGuard": { "holdMs": 150 },
  "stopWords": ["stop", "cancel", "abort", "never mind"],
  "progress": { "minTurnMs": 4000, "cadenceMs": 8000, "earlyRelayChars": 240 },
  "earcons": { "enabled": true, "volume": 0.25 }
}
```

- **model** — default `gpt-realtime-mini` (cost/latency tier; the supervisor does
  not need flagship reasoning). Flagship: `gpt-realtime-2.1`.
- Env overrides: `OMP_VOICE_MODEL`, `OMP_VOICE_VOICE`, `OMP_VOICE_MODE`,
  `OMP_VOICE_PTT_KEY`, `OMP_VOICE_AUTOSTART`.
- **progress.earlyRelayChars** — long delegated answers are spoken
  incrementally: once this many unspoken characters end a complete sentence,
  that chunk is relayed immediately instead of waiting for the turn to finish
  (voice tracks text at ~one-sentence lag). `0` restores relay-at-end.

### Audio cues (earcons)

Short synthesized tones mark state changes so you never have to look at the
screen: a **rising two-tone** when the session is listening, a **tick** when
your turn is captured and the reply is being generated (VAD end-of-speech or
PTT release), a **falling two-tone** on `/voice off`, and a **low double-blip**
on errors/disconnects. Disable with `"earcons": { "enabled": false }` or tune
`volume` (0–1). Tones are suppressed while the assistant is speaking.

### Voice HUD placement

The voice HUD (badge line + coding progress + live transcripts) renders as one
block **directly below the input editor**, where nothing else in omp's layout
can interleave with it — chat text, ask dialogs, and loaders all render above
the editor. `/voice status` additionally reports the extension version and the
last measured speech-end → first-audio latency. The bottom stats strip
(session · cost · context%) is omp's built-in segment system with a closed
segment list; extensions cannot inject segments there.

Badge states — "listening" never means "hearing you"; each stage is distinct:

```
○ off · ◌ connecting · ● listening (mic open, hearing silence)
◉ hearing you (VAD capturing your speech) · ◆ thinking (turn committed,
reply generating — paired with the tick) · ▶ speaking
◇ push-to-talk / ◉ recording (PTT idle / key held)
```

### Multiple sessions & crashes

Voice is **exclusive per machine** (one mic, one speaker): `/voice on` takes a
pid lock at `~/.omp/agent/voice.lock` and a second omp session's `/voice on`
refuses, naming the holding pid. A hard-killed omp (SIGKILL) leaves a stale
lock, but the dead pid is detected and the lock is stolen on the next
`/voice on` — no manual cleanup. Orphaned audio subprocesses self-reap
(playback hits stdin EOF; capture hits SIGPIPE), and the in-memory
`speech.enabled` override dies with the process, so nothing persists wrongly.

### Built-in TTS

omp's built-in Kokoro narration (`speech.enabled`) is **automatically suppressed**
(in-memory, non-persisting) while voice is on, so only one voice speaks; it is
restored on `/voice off`. If that override can't take effect, `/voice on` refuses
with the exact setting to disable.

## Voice and omp's plan/do modes

The spoken conversation lives **outside** omp's turn loop. Chatting,
brainstorming, and status questions never create agent turns; only an explicit
request for work does. The host feeds omp context at the right moments:

- **`note_context`** — when you mention a durable fact or preference ("use
  tabs", "the bug is in checkout"), the host silently records it. Notes are
  automatically prepended to the next delegated instruction, so omp receives a
  self-contained task without you repeating yourself.
- **Steering** — talking while a task runs amends it (steered into the live
  turn), it does not queue a second task.

**Plan mode** (`/plan` in omp) is fully voice-aware:

- The badge shows a `· plan` chip while plan mode is active (detected from the
  session's effective system prompt each turn).
- Delegating in plan mode sets expectations aloud: the agent will *draft a
  plan*, not edit files.
- The moment the agent proposes a plan (its `xd://propose` write), the host
  announces the plan by title. The approve/refine review is a core terminal
  overlay — **approval and mode switching cannot be done by voice** (omp does
  not expose them to extensions); the host says so instead of pretending.
  Spoken change requests still work: they steer the planning turn and the
  agent re-proposes.
- When the delegated turn ends with a plan pending, the spoken relay reminds
  you the review is waiting in the terminal.
- Blocking states are always voiced immediately (bypassing the progress
  throttle): the `ask` tool waiting for input, and **tool-approval requests**
  ("omp needs your approval to run bash …") — silence is never unexplained.

## Barge-in & echo (read this)

- **Always-listening (`vad`) mode requires headphones.** With open-air speakers
  the assistant's own audio re-enters the mic and can self-trigger the voice
  detector — there is no acoustic echo cancellation in the subprocess audio path.
  `echoGuard.holdMs` is a best-effort mitigation, not a fix.
- **Push-to-talk (`ptt`) is the speakerphone-safe mode.** The mic is open only
  while the key is held; pressing the key also interrupts any current playback
  first. Under terminals with the Kitty keyboard protocol this is true
  hold-to-talk; elsewhere it is press-to-toggle (no key-release events exist).
- Interrupting by speaking silences the assistant instantly and trims server
  history to exactly what you heard (`conversation.item.truncate`). An in-flight
  coding turn keeps running in the background unless you say a stop-word.

## Verification status

Automated (run `bun test` + `bun run check:types`):

- Device command matrices per platform (incl. Windows SoX-only), 24 kHz s16le.
- Odd-byte frame alignment; capture/playback restart lifecycle & stale-stream
  rejection; playback truncation clock (snapshot-before-flush, drain window).
- Realtime protocol builders (GA `session.audio.*` shape, truncate rounding).
- Delegation bridge (delegate/amend/stop/status, throttled narration, faithful
  relay), stop-word matcher, config precedence/validation, PTT hold/toggle,
  cross-session lock, and `/voice reload` (re-reads config live; stops and
  restarts an active session exactly once, leaves an off session untouched).
- Widget renderers (`statusBadge`/`renderVoicePanel`): transport-state honesty
  (coding appended, never substituted), PTT idle-vs-recording distinction,
  badge/panel de-duplication, and display-width truncation via pi-tui's
  `truncateToWidth` (ASCII, CJK, ZWJ emoji, flags, keycaps). These assert the returned strings — **source-string
  snapshots, not a live terminal render.**
- **Real omp loader**: `loadExtensions()` (omp's actual extension loader, not
  a mocked `ExtensionAPI`) loads `src/extension.ts` with zero errors and
  registers `/voice`.

Requires manual verification (needs real audio hardware, a mic, speakers/
headphones, an API key, and a human voice — deliberately not part of the
committed automated suite, since gating CI on real audio devices is fragile
and non-portable):

1. **Playback backend spawn** (per platform): confirm the resolved device
   command (e.g. macOS `ffmpeg -f audiotoolbox`) actually spawns, accepts
   piped PCM, and stays alive — `src/audio/devices.ts` selection is unit
   tested, but opening the real audio device is not.
2. Symlink into a scratch repo's `.omp/extensions/`, `export OPENAI_API_KEY=…`, run `omp`.
3. `/voice on` → status/widget show `listening`; only one voice speaks.
4. Non-coding: "what can you do?" → short spoken reply.
5. Barge-in (**headphones**): talk over the reply → voice cuts <~200 ms; then ask
   "what did you just say?" → it reflects only what you actually heard.
6. Coding: "create hello.txt with 'hi from voice'" → tool cards run, file appears
   (`cat hello.txt`), result spoken. Say "stop" mid-task → the omp turn aborts.
7. `/voice mode ptt` → hold (Kitty) / toggle (non-Kitty) captures a turn; on open
   speakers it interrupts playback cleanly.
8. `/voice off` → no orphan `sox`/`ffmpeg`/`paplay` processes; widget cleared.

## Design review (TUI widget)

`src/ui/widget.ts` was reviewed under the paired Hallmark (anti-slop/restraint)
and Impeccable (UX/usability) disciplines, run as **two context-isolated
read-only passes** (independent subagents that did not see each other's
findings — assessment independence: satisfied). Both converged on: badge
dishonestly substituting transport state during coding, badge/panel summary
duplication, an uncapped tool phrase, filler copy, and (Impeccable) a PTT
"listening"-while-idle honesty gap and grapheme-cluster splitting. All were
fixed and are test-locked.

- **N/A (browser-only gates, not applicable to a terminal `string[]` surface):**
  HTML/DOM/ARIA/focus, CSS/OKLCH/`tokens.css`/contrast, fonts, 320–768 px
  breakpoints, motion/`prefers-reduced-motion`, page macrostructure. These were
  not fabricated.
- **Evidence gap:** rendering inside omp's *live* terminal (real widths, real
  redraw) is part of the manual protocol above — the automated widget tests
  assert the produced strings, not a live TUI paint.

## Contributing

Issues and PRs welcome — see [AGENTS.md](AGENTS.md) for the architecture,
conventions, and build/test/security expectations agents (and humans) are
held to in this repo, and [SECURITY.md](SECURITY.md) to report a
vulnerability privately. `.github/` has issue/PR templates; CI
([Ready Agent 1](.github/workflows/readiness.yml)) runs on every push and PR.

## License

[MIT](LICENSE) © 2026 Travis Boudreaux
