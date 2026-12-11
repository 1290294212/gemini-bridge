# Gemini Session Continuation Implementation Plan

> **For agentic workers:** Use the approved design, test-driven implementation, and independent review. Keep the core live probe in the main session; delegate only bounded review or independent modules with explicit contracts.

**Goal:** Reuse a verified Gemini consumer conversation for the same Antigravity conversation and send only history deltas when exact continuity can be established.

**Architecture:** A bounded in-memory cursor store validates static context and accepted host history. The adapter captures native continuation handles, uses a delta only on a verified hit, and commits after existing response validation. Host lifecycle operations invalidate state. Unsafe or stale continuation does not trigger an automatic generation retry.

**Tech Stack:** Node.js standard library, node:test, fixed vendored NativeDirectProvider, official Antigravity Sidecar.

## Chunk 1: Verify the transport

- [x] Run baseline `node --test test/*.test.mjs` (105 pass).
- [x] Execute a local synthetic three-turn consumer API probe, keeping tokens in memory and omitting nonces from later request payloads.
- [x] Require one remote conversation identity, valid tool arguments, retained first-turn memory and real wire/model completion.

## Chunk 2: Implement continuity

- [x] Write failing `test/continuation.test.mjs`: full seed, exact append hit, tool result delta, isolated accounts/CIDs, expiry, branch/edit mismatch, concurrent use, stale leases.
- [x] Implement `src/continuation.mjs` with finite bounds and no disk persistence.
- [x] Write failing adapter tests in `test/gemini.test.mjs` for captured handles, safe commits and one-generation failure behavior.
- [x] Integrate `captureContinuation`, `wireMessages`, `continuation.expectedConvId` into `src/gemini.mjs`, preserving full-body validation and exact tool identities.
- [x] Write failing host tests for CID forwarding and lifecycle invalidation; integrate only the required hooks into `src/host.mjs`.
- [x] Run focused then full regression.

## Chunk 3: Verify and release

- [x] Independent review of history continuity, account isolation, cancellation and stale response boundaries; fix material findings.
- [x] Official App synthetic read-only native tool workflow, verify continuation identity and actual incremental bytes without storing secrets.
- [x] Add concise safe metadata to existing recent-response panel, update README, CHANGELOG, VALIDATION and version to 1.1.0.
- [x] Re-run full suite, strict manifest/package validation, source/privacy and archive checks.
- [ ] Commit, fast-forward main, tag v1.1.0 and publish runtime/source/checksums under the user-authorized repository. Verify remote refs and asset hashes.
