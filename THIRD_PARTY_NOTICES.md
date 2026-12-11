# Third-party runtime notices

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
- Includes OAuth loopback, quota, and subscription primitives for the account
  manager. Their presence does not trigger sign-in, network access, or generation.
- NativeDirectProvider owns bounded native evidence checks. Its upload transport
  can retry image uploads after a reset; this adapter disables the blob cache so
  stale blob recovery cannot trigger an additional generation.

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

## Adapter compatibility note

`src/gemini.mjs` serializes the complete host context and converted tool schemas
using standard JSON Unicode escapes for case-insensitive `doc` references in
catalogs and project rules, plus `Google Sheets` and `/gsheets`. This covers
observed catalog spellings such as `Google Docs` and `/gdocs`, and technical
documentation references in project rules. Parsing the serialized JSON reproduces
every original key and value exactly; source objects, call IDs, arguments, and
the trusted plain-text output protocol remain unchanged. This preserves catalog
information while addressing an observed unfinished native-turn behavior. The
upstream cause is unknown. Native tools remain disabled, and actual model
completion plus actual wire termination are still required.
