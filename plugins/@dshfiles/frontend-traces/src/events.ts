import * as Schema from 'effect/Schema'

/**
 * What a browser tab records about its own slowness. Every event carries the epoch time it happened (`at`), so a
 * reader can ask "what happened around 18:02" after the fact. Script positions stay raw (bundle URL plus line, column
 * or character offset): the report script maps them to a plugin and a source file with the bundles' source maps.
 */

const text = (max: number) => Schema.String.check(Schema.isMaxLength(max))
const count = Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0))
const epochMs = Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0))

/** One script that ran inside a long animation frame (the API names scripts of 5 ms and more). */
export const frameScriptSchema = Schema.Struct({
  durationMs: count,
  /** What started it: `FrameRequestCallback`, `MutationObserver`, `DIV#x.onclick`, a resolved promise… */
  invoker: text(300),
  invokerType: text(64),
  functionName: text(300),
  /** The script's URL, query string included: a combined plugin bundle names its plugins and revision there. */
  sourceUrl: text(4096),
  /** Character offset of the function in that script, or -1 when the browser gave none. */
  charPosition: Schema.Number.check(Schema.isFinite()),
  forcedLayoutMs: count,
  pauseMs: count,
})

export const longFrameEventSchema = Schema.Struct({
  kind: Schema.Literal('long-frame'),
  at: epochMs,
  durationMs: count,
  /** Time past 50 ms per task in the frame: how long input could not be answered. */
  blockingMs: count,
  /** Style and layout of the frame's rendering step, apart from layout scripts forced earlier. */
  renderMs: count,
  /** Whether a user input event was handled in this frame. */
  input: Schema.Boolean,
  scripts: Schema.Array(frameScriptSchema).check(Schema.isMaxLength(8)),
})

export const slowRequestEventSchema = Schema.Struct({
  kind: Schema.Literal('slow-request'),
  at: epochMs,
  /** Path only: the query string and the origin are dropped. */
  path: text(300),
  initiator: text(32),
  durationMs: count,
  /** Before the request left: the browser's connection queue (six per origin over HTTP/1.1), DNS, connect. */
  queuedMs: count,
  /** Request sent → first response byte: the server. */
  serverMs: count,
  /** First → last response byte. */
  downloadMs: count,
  transferBytes: count,
  status: count,
})

/** A minute where the page kept redrawing while nobody used it, and what drove it. */
export const frameChurnEventSchema = Schema.Struct({
  kind: Schema.Literal('frame-churn'),
  at: epochMs,
  sampleMs: count,
  styleWritesPerSecond: count,
  domWritesPerSecond: count,
  rafCallsPerSecond: count,
  /** The elements whose inline style or class changed most during the sample. */
  writeTargets: Schema.Array(Schema.Struct({ target: text(200), writes: count })).check(Schema.isMaxLength(6)),
  /** Who asked for animation frames, sampled from the call stack (a stack frame line). */
  rafCallers: Schema.Array(Schema.Struct({ frame: text(4400), calls: count })).check(Schema.isMaxLength(6)),
  runningAnimations: count,
  /** Running infinite animations on a property the compositor cannot run alone: each one repaints every frame. */
  repaintingAnimations: Schema.Array(Schema.Struct({ target: text(200), properties: text(200), name: text(120) })).check(Schema.isMaxLength(8)),
})

export const frontendEventSchema = Schema.Union([longFrameEventSchema, slowRequestEventSchema, frameChurnEventSchema])

export const pageInfoSchema = Schema.Struct({
  /** A random id per tab load, so two tabs' events stay apart. */
  tab: text(64),
  /** The page path and the thread it shows, without the launch token. */
  path: text(300),
  visible: Schema.Boolean,
  heapUsedMb: Schema.optional(count),
  cores: Schema.optional(count),
  /** Events dropped by the per-minute caps since the last batch. */
  dropped: count,
})

export const frontendBatchSchema = Schema.Struct({
  page: pageInfoSchema,
  events: Schema.Array(frontendEventSchema).check(Schema.isMaxLength(200)),
})

export type FrameScript = typeof frameScriptSchema.Type
export type LongFrameEvent = typeof longFrameEventSchema.Type
export type SlowRequestEvent = typeof slowRequestEventSchema.Type
export type FrameChurnEvent = typeof frameChurnEventSchema.Type
export type FrontendEvent = typeof frontendEventSchema.Type
export type PageInfo = typeof pageInfoSchema.Type
export type FrontendBatch = typeof frontendBatchSchema.Type

/** The machine at the time a batch arrived: whether something else was eating the CPU or the memory. */
export const machineSnapshotSchema = Schema.Struct({
  at: epochMs,
  cpuCount: count,
  loadAverage1m: Schema.NullOr(count),
  loadAverage5m: Schema.NullOr(count),
  memoryFreeMb: count,
  memoryTotalMb: count,
  /** The busiest processes by CPU, name only (no arguments). Empty when `ps` is unavailable. */
  topProcesses: Schema.Array(Schema.Struct({ pid: count, cpuPercent: count, rssMb: count, name: text(120) })).check(Schema.isMaxLength(8)),
})

export type MachineSnapshot = typeof machineSnapshotSchema.Type

/** One journal line: a batch as the Host stored it. */
export const journalEntrySchema = Schema.Struct({
  receivedAt: epochMs,
  page: pageInfoSchema,
  machine: Schema.NullOr(machineSnapshotSchema),
  events: Schema.Array(frontendEventSchema),
})

export type JournalEntry = typeof journalEntrySchema.Type
