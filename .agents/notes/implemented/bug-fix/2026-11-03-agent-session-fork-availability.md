# Agent Note: Agent session fork availability before the click

Status: implemented

English | [中文](2026-11-03-agent-session-fork-availability.zh.md)

## Problem

Issue #23361 exposed Fork entries that could be clicked but were certain to fail: the `legacy_history`, `history_changed`, and `not_turn_boundary` guards only explained the failure after the click. The old `src/renderer/pages/agents/messages/agentSessionFork.ts` implementation determined availability from message role and status alone.

## Decision

The read-only main-process probe returns enabled, disabled with an existing reason, or unknown. Each `ai.agent.session.fork_availability` request accepts up to 200 candidates, deduplicates them in input order and reuses the real fork's `prepareForkSource` and `prepareForkGroup`.

Claude skips blank JSONL lines and compares two reads of the committed prefix, allowing suffix appends. When a `content-replacement` precedes an earlier inherited checkpoint, the SDK moves it to the tail and the inherited prefix loses that record. The probe checks for `history_changed` first, then returns `unsupported_checkpoint` in this case.

`pi-durable` validates checkpoints with `DurableForkCheckpointSchema` and requires a common backend and conversation. The probe opens the store with `openDurableStorage(store, 'ro')`, checks `storage.conversation` and uses conversation-scoped `storage.entry` to verify visibility of the selection and its ancestors. A missing bound store file or conversation yields `history_missing`. An invisible entry or one beyond the selection yields `history_changed`. Unresolved candidates remain unknown when the store is temporarily unreadable.

The renderer revalidates on events with a three-second request deadline. Unknown stays clickable without a disabled reason. The real fork reports failures on click. Failed message menu commands and dialog submissions trigger a fresh probe unless cancelled. The real fork contract, failure reasons, persistence and publication remain unchanged.

## Alternatives considered

- Adding availability to the message DataApi response crosses the data layer's read-only SQLite boundary.
- Adding `dryRun` to `ai.agent.session.fork` changes the existing contract.
- Computing availability from public message anchors in the renderer cannot work: `publicMessageData` removes the anchor, and committed-prefix validation needs the native file.
- Polling every five seconds repeatedly rereads whole files at an unacceptable cost.
- Disabling every unknown would let a probe outage block forks that could succeed.
- A native menu explanation line is deferred; the presentation limitation is described below.

## Consequences

Within a batch, Claude normally reads each file twice. Pi shares a read-only store per backend and caches entry visibility per conversation. Requests do not share a cache.

Without user interaction, external repairs are not reflected automatically. The next focus, message event, or new page triggers revalidation.

With `menu.presentation_mode=native`, menu conversion drops the description: the native menu shows a disabled item without its reason, while the cherry menu shows the actual tooltip.

## Verification

- Regression — The shared IPC schema suite (`src/shared/ipc/schemas/__tests__/ai.test.ts`) passes 34 tests.
- Regression — The six main suites pass 124 tests across IPC, source preparation, driver registration, Claude probing and execution, and `src/main/ai/runtime/piDurable/__tests__/piForkAvailability.test.ts`. Claude cases cover five blank-line layouts, replacement order and missing ancestors.
- Regression — The three renderer suites under `src/renderer/pages/agents/messages/__tests__/` covering Fork decisions, revalidation and the message adapter pass 59 tests. The dialog and message menu action suites pass 49 tests, including failure and cancellation paths.
- Regression — On macOS, `tests/e2e/smoke/agentSessionForkAvailability.test.ts` creates a child session, moves the durable database and forces a workspace copy failure. Without a focus event, the Cherry menu disables Fork and shows the missing-history tooltip. Restoring the file and refocusing enables Fork again.
