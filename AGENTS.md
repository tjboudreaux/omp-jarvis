# AGENTS.md

Briefing for AI agents working in this repo.

## Build & Test

No build/bundle step — omp loads `src/extension.ts` directly via Bun/TypeScript.
There is exactly one package, at the repository root.

```sh
bun install          # first time / after a dependency change
bun test             # full suite (should stay green: 100+ tests)
bun run check:types  # tsc --noEmit
```

Both `bun test` and `bun run check:types` must pass before any commit that
touches `src/` or `test/`. `test/loader.integration.test.ts` loads the real
`@oh-my-pi/pi-coding-agent` extension loader against `src/extension.ts` — it
is the one test that proves the manifest/factory shape actually satisfies the
installed package, not just our own assumptions.

## Architecture

`@oh-my-pi/voice-extension` — a conversational speech-to-speech extension for
omp. The realtime model (OpenAI Realtime API) is a **conversational host and
supervisor**; the spoken conversation lives *outside* omp's plan/do turn loop
and only feeds the coding agent complete, self-contained instructions when the
user actually wants work done.

- `src/extension.ts` — the `/voice` command surface and `pi.on(...)` event
  wiring (the omp `ExtensionAPI` entry point).
- `src/state.ts` — `VoiceController`: the session state machine
  (`off/connecting/listening/hearing/thinking/speaking`), lifecycle
  (start/stop/reload), barge-in, and the built-in-TTS/lock/echo-guard logic
  that composes everything below. This is the file to read first.
- `src/realtime/` — the OpenAI Realtime WebSocket client (GA
  `session.audio.*` shape), protocol frame builders, and the host persona +
  bridge tool schemas.
- `src/audio/` — per-OS capture/playback device command matrices, a spawn
  seam for restart-safe subprocess lifecycle with backend-death fallback, and
  the truncation clock used for exact barge-in accounting.
- `src/bridge/` — the delegation orchestrator: routes realtime tool calls to
  omp's coding agent, does incremental sentence-chunk relay so long answers
  are heard before the turn ends, and voices blocking states (ask, plan
  proposals, tool approvals) immediately.
- `src/ptt.ts` / `src/lock.ts` / `src/ui/widget.ts` / `src/config.ts` — push-
  to-talk key handling, the cross-session voice lock (one mic/speaker per
  machine), pure HUD renderers, and layered config resolution.

## Conventions & Patterns

- **Tabs, double quotes, trailing commas** — match `.prettierrc.json` exactly;
  do not reformat existing files to spaces.
- **Dependency injection over module mocking.** `AudioCapture`/`AudioPlayback`
  take an injectable spawn function; `PushToTalk` takes injectable key
  predicates. Tests use these seams (see `test/audio-lifecycle.test.ts`,
  `test/ptt.test.ts`) rather than `bun:test`'s `mock.module`, which risks
  leaking a fake module into other test files sharing the same process.
- **Never fabricate verification.** If something needs a mic/speaker/API key/
  human voice to prove, it goes in README's "Requires manual verification"
  list, not the automated-test bullets — don't claim CI coverage that the
  committed test suite doesn't actually exercise.
- **The realtime host never pretends to control what it can't.** It cannot
  approve plans or switch omp modes; when blocked on those, it says so and
  points at the terminal rather than faking control (see `src/bridge/
  delegate.ts`'s plan-proposal and tool-approval handling).
- **Every playback-affecting change gets an audible or measured check**, not
  just a unit test — several bugs this session (drain-window truncation,
  ffmpeg buffering, response-conflict silences) were only found by actually
  listening. Prefer a real device/loader smoke over trusting a mock.

## Security

- Never commit `.env`, real API keys, or lockfile-embedded credentials — see
  `.env.example` for the one runtime secret this project reads
  (`OPENAI_API_KEY`).
- `speech.enabled` and the cross-session voice lock are both **in-memory /
  self-healing** by design (see `src/state.ts` `#restoreTts`,
  `src/lock.ts`) — never persist a stale lock or setting override past
  process exit.

## Git Workflow

- Conventional-commit-style subjects (`feat(voice): …`, `fix: …`,
  `test(voice): …`, `docs: …`, `refactor: …`, `chore: …`).
- Keep commits independently buildable — `bun test` and `bun run
  check:types` should pass at every commit on `main`, not just at HEAD.
- Readiness/scaffold work belongs on a `readiness/fixes`-style branch first
  (never scaffold directly onto `main`); merge once reviewed.
