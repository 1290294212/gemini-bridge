# Third-party runtime notices

## Gemini icon

- File: `assets/gemini.svg`, Google Gemini 2025 icon.
- Author identified by the source: Google LLC.
- Source: https://commons.wikimedia.org/wiki/File:Google_Gemini_icon_2025.svg
- Original SVG: https://upload.wikimedia.org/wikipedia/commons/1/1d/Google_Gemini_icon_2025.svg
- The source marks the simple logo as public domain (`PD-textlogo`) and notes
  trademark restrictions. The icon is not covered by this project's Apache-2.0
  license. Gemini and Google marks belong to their respective owners.
- Used as supplied, without embedded scripts or external resource references.
  This independent project is not affiliated with or endorsed by Google.

## Runtime source copies

The `vendor/` directory contains only the runtime import closure used by this
plugin. `scripts/vendor.mjs` reproduces it offline from existing source checkouts,
reading the exact revisions with `git show`; no credentials or application state
are copied. Each `VENDORED.json` lists the copied source files.

## Gemini app2api

- Source: https://github.com/ShawTim/gemini-app2api
- Revision: `36523fe7407cee1ae14b83780fa68f7e01081e96`
- License: MIT, copyright 2026 shawtim. Full license:
  `vendor/gemini-app2api/LICENSE`.
- 29 runtime source files are copied. Modified `src/native-provider.mjs`: the
  opt-in turn context flag `requireWireCompletion: true` disables completion
  grace synthesis, requires an actual native wire end, and rejects any
  compatibility path that suppresses fabricated caller results. Native model
  completion remains mandatory; strict mode never manufactures completion
  evidence or silently trims a response. Default upstream behavior is retained
  when the flag is absent.
- The OAuth loopback listener accepts a local callback page renderer for the
  plugin's branded confirmation and failure pages.
- Includes OAuth loopback, quota, and subscription primitives for the account
  manager. Their presence does not trigger sign-in, network access, or generation.
- NativeDirectProvider owns bounded native evidence checks. Its upload transport
  can retry image uploads after a reset; this adapter disables the blob cache so
  stale blob recovery cannot trigger an additional generation.
- Additional local diagnostics in `src/native-provider.mjs` and
  `src/gateway/native-evidence.mjs` project identity failures to fixed enums and
  known model names. They do not retain raw attribution text or relax model,
  thinking, wire completion, or tool validation. `src/gateway/native-transport.mjs`
  adds final UTF-8 prompt byte length to the existing `transport_open` diagnostic
  event so request logs measure the text actually sent after image preparation.
- The provider marks explicit quota rejections that arrive before any observed
  generation. The bridge uses this internal signal to preserve its last
  confirmed checkpoint.

## Antigravity add model

- Source: https://github.com/vahapogut/antigravity-add-model
- Revision: `c59435e8f7c72eb7c2672f12f773005bdc514b96`
- License: Apache License 2.0. Full license:
  `vendor/antigravity-add-model/LICENSE`.
- Copied runtime source files retain their original directory layout.
- Modified `dist/proxy/translators/openai.js` and
  `dist/proxy/translators/utils.js`: replace the Electron logger import with the
  local, silent `dist/electron-log.cjs` shim.
- Modified `dist/proxy/translators/openai.js`: add the opt-in fourth argument
  `{ preserveToolCalls: true }` to `mapOpenAIToGemini`. Validated native tool
  names, IDs, and arguments pass through unchanged; this mode also disables
  reinterpreting final DSML text as tool calls and avoids storing per-model call
  state. Default upstream behavior is retained for other callers.
- Added `package.json` declaring this vendored JavaScript CommonJS and the local
  `dist/electron-log.cjs` shim. No Electron package or process is required.

Both copies add a generated `VENDORED.json` source manifest. No upstream
`node_modules`, tests, state directories, private files, or absolute development
paths are packaged.

## Session continuation

The adapter uses the pinned provider's existing per-turn `captureContinuation`,
`continuation`, and `wireMessages` interfaces. `src/continuation.mjs` adds a
bounded cursor store scoped to the host conversation and account, with private
on-disk checkpoints managed by `src/session-persistence.mjs`; it does not enable the provider constructor's
unsupported global `continuation` switch. Only strictly validated replies seed
new handles. Time, turn counts, process restarts, or model/thinking changes do not
authorize full history replay. Historical prefix changes block the known mapping
until explicit user recovery. Generation failures are never automatically
replayed; explicit retry may use the last verified parent after checking history.

The prefix checker accepts either the exact emitted native assistant content or
that content with the host's observed fixed `skip_thought_signature_validator`
annotation on function-call parts. It does not ignore arbitrary thought
signatures, rewrite arguments, or change tool identities. Native tool outcomes
may use the host's `model` role when linked to the prior offered call. Account
catch-up also validates complete historical call/result pairs in the suffix.
The observed per-request labels `last_execution_id`, `request_id`, and
`last_step_index` are excluded from the static signature and forwarded intact
in each delta. Other non-history context changes are sent as explicit field
updates/removals. Full synchronization requires first use or explicit user action.

## Adapter compatibility note

`src/gemini.mjs` serializes the complete host context and converted tool schemas
using standard JSON Unicode escapes for case-insensitive `doc` and `youtu` references in
catalogs, project rules and historical source, plus `Google Sheets` and `/gsheets`. This covers
observed catalog spellings such as `Google Docs` and `/gdocs`, and technical
documentation references in project rules. Parsing the serialized JSON reproduces
every original key and value exactly; source objects, call IDs, arguments, and
the trusted plain-text output protocol remain unchanged. This preserves catalog
information while addressing an observed unfinished native-turn behavior. The
upstream cause is unknown. Native tools remain disabled, and actual model
completion plus actual wire termination are still required.

Preview integration: openai-contract.mjs uses a host-specific text instruction.
native-provider.mjs and tool-protocol.mjs leave example tool fences inert
when the adapter owns decoding and native actions are disabled. FINAL is
inert text. Compact calls and legacy messages pass bounded JSON parsing,
tool policy and argument validation. The changes are reproduced by
scripts/vendor.mjs with scripts/runtime-overrides.json.

The connection pool preview adds an optional pre-open route check in
native-provider.mjs and a transport release callback in native-transport.mjs.
On pooled streams the transport removes per-call listeners and returns only
healthy connections. The standard transport keeps its existing shutdown path.
These changes are reproduced by scripts/vendor.mjs and scripts/runtime-overrides.json.
