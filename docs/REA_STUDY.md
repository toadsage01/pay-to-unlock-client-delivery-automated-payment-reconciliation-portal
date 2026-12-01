# REA Study — architecture notes for the vendored subtree

Source: github.com/morluto/rea, vendored at `vendor/rea` (squashed subtree).
Upstream: single npm package `rea-agents` (MIT, ESM, Node >= 22, TypeScript,
~5,200 TS files in `src/`, of which ~1,750 are tests).

## What REA is

"Reverse Engineer Anything" — an MCP server + CLI that lets an agent inspect
software without source: native binaries (Ghidra/Hopper/IDA/Kuna/rizin), JS &
Electron apps, .NET assemblies, websites (CDP/HAR/mitmproxy), Android APKs,
firmware, even recorded runtime/network sessions. Analysis is local-only;
results carry Evidence + explicit limitations.

## Repo shape (not a monorepo)

- Single package; **Turborepo used as a task runner/cache over one package**
  (`turbo.json`: compile, typecheck, lint, knip, jscpd, test:run + artifact
  generation tasks).
- `src/` product code · `bridge/` out-of-process plugin code (Python for
  Hopper/mitmproxy/pwndbg, Java for Ghidra, Swift for macOS helpers) ·
  `native/windows/` Node-API 8 addon (MinGW cross-compile) · `scripts/` build
  + CI machinery · `docs/` VitePress · `website/` Cloudflare Worker ·
  `third_party/` git submodules (binwalk, unblob, jadx, pwndbg...) — **empty
  dirs in this vendored copy** (submodules don't transfer) · `patches/` ·
  `tests/` cross-cutting lanes.
- Configs worth knowing: `knip.json` (dead code), `stryker.*.config.mjs`
  (mutation testing), `.jscpd.json` (duplication), `release-please-config.json`
  (release engineering), `mcp.json`/`server.json` (MCP registry metadata).

## Layered architecture (enforced by script, not convention)

`domain → contracts → ports → provider adapters (src/<provider>/) →
application → composition → CLI/MCP adapters`.

- `src/contracts/` is the single source of truth: ~174 `ToolContract`
  objects (zod in/out schemas, description, **effects**, availability,
  examples) aggregated in `contracts/toolContracts.ts`, grouped into 19 tool
  families in `contracts/toolFamilies.ts`.
- CLI commands, MCP tool registration, product catalog, docs — all
  **projections of the same contracts**. Add a tool = write one declarative
  object; registration is mechanical (`server/contractToolBindings.ts`).
- `src/composition/` is the only production wiring point (~59 files).
- Layer direction is checked by `scripts/verify-module-boundaries.mjs` as part
  of `npm run lint` — provider code cannot leak into domain.

## How a request flows (Ghidra example)

MCP call → `src/main.ts` (stdio) → `server/createServer.ts` registers from
contracts → handler passes session admission → `composition/binary.ts` builds
`BinarySession` → `ghidra/GhidraProvider.ts` → `GhidraLauncher.ts` spawns
`analyzeHeadless` as a JVM with `spawnOwnedProviderProcess`
(`src/process/ProviderProcess.ts`, POSIX process groups / Windows job
objects + ownership files recording pid/PGID) → packaged Java plugin
`bridge/ghidra/ReaGhidraBridge.java` opens a Unix-domain socket →
authenticated, length-bounded JSON-lines wire (`GhidraClientWire.ts`) →
result wrapped in Evidence with limitations.

## IPC pattern (all bridges)

Line-oriented JSON over local socket (AF_UNIX, or authenticated loopback TCP
on Windows), HMAC/random-token auth, explicit per-request byte ceilings,
progress events, NDJSON frames. The same shape for Hopper (Python bridge,
HMAC `compare_digest`), Cutter (loopback TCP + token file), JS analysis
workers (stdio with bounded control frames).

## Large binaries without loading into memory

- `readTargetSnapshot(maximumBytes)` returns an `over-capacity` marker
  instead of reading; `hashTargetSnapshot()` streams chunks through SHA-256
  without retaining bytes (`ghidra/GhidraTargetSnapshot.ts`).
- `readBoundedFileBytes` (`src/process/BoundedFileBytes.ts`), chunked
  `readArtifactFileChunks`, `readFileHandleRange` ranges; format parsers
  (ELF/PE/Mach-O/ZIP/ASAR/WASM...) are table/range-based with their own
  budgets (`artifactReaderLimits.ts`, `artifactExpansionBudget.ts`).
- Huge web-bundle analysis is delegated to a worker process with
  heap/time/protocol byte limits (`WebBundleAnalysisWorkerProtocol.ts`).

## Record/replay → RL environments

`rea environment-build <capture.har> <dir>` turns a recorded session (HAR /
CDP capture / mitmproxy) into an AgentEnv bundle: an MCP server whose tools
answer **entirely from retained Evidence** — reads answer from
capture-observed state; writes succeed only if the capture observed the
effect. Desktop environments use an "agentenv computer" with screen
recordings (`.agentenv-recordings`).

## Patterns we are stealing for the work system

1. **Contract as single source of truth** — every API route/CLI command in
   our review service should derive from one declarative contract object
   (name, zod-ish input validation, effects, examples).
2. **Tool-effects taxonomy in metadata** — declare `mutatesTarget`,
   `writesFilesystem`, `launchesProcess` per operation so callers can filter
   destructive endpoints from descriptions alone.
3. **Evidence + limitations in every result** — persist digest-authenticated
   evidence records; state limitations explicitly ("scrub-sheet not
   generated; playback is original rendition").
4. **Agent token budget as a first-class setting** — over-budget results are
   retained + paginated, never truncated silently.
5. **Progressive/paginated tool catalog** — hot list + `discover_tools`
   search rather than dumping 174 tool descriptions into context.
6. **Layer boundaries enforced by a script** — a `verify-module-boundaries`
   style check in lint keeps routes/providers/domain honest.
7. **Process ownership + fail-closed cleanup** — ownership files recording
   pid/PGID; cleanup failure retains resources for retry instead of leaking.
8. **Bounded framing everywhere** — explicit request/reply byte ceilings on
   every IPC boundary.
9. **Verification scripts per real claim** — `verify-*.mjs` driving a real
   engine end-to-end; tests assert which claims remain *unverified*.
10. **Generated-artifact discipline** — product catalog, skill metadata,
    conformance ledgers are generated + checked, never hand-edited.

## How we use it (dissection of Frame.io)

The point of vendoring REA here is method, not direct execution: the study of
how Frame.io is built is done from public engineering sources (see
`docs/FRAMEIO_DISSECTION.md`). REA's own capability families (JS/Electron
analysis, browser/network observation, record/replay environments) map neatly
onto "inspect a web app's behavior with evidence" — the same posture we
apply to Frame.io's public surfaces, using only public data, with evidence +
limitations recorded.
