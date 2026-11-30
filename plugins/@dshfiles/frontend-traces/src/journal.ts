import { homedir } from 'node:os'
import { Clock, Config, Context, Effect, FileSystem, Layer, Option, Path, Ref, Schema, Semaphore } from 'effect'
import { journalEntrySchema, type FrontendEvent, type JournalEntry } from './events.js'

/** Pruning lists the directory; once an hour is plenty for a retention counted in days. */
const PRUNE_EVERY_MS = 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
/** Longest a batch can span: its events are filed under the first one's day. */
const BATCH_SPAN_MS = 60_000
const FILE_PATTERN = /^journal-(\d{4}-\d{2}-\d{2})\.jsonl$/u

/** One file per UTC day, so a window read opens one or two files and retention deletes whole days. */
const journalFileName = (epochMs: number): string => `journal-${new Date(epochMs).toISOString().slice(0, 10)}.jsonl`

/** The UTC days a window touches, oldest first. */
const daysOfWindow = (fromMs: number, toMs: number): readonly string[] => {
  const days: string[] = []
  for (let day = Math.floor(fromMs / DAY_MS) * DAY_MS; day <= toMs; day += DAY_MS) days.push(journalFileName(day))
  return days
}

/** A day file older than the retention, by its name alone (its last line can be written just after midnight). */
const expiredFile = (name: string, nowMs: number, retentionDays: number): boolean => {
  const match = FILE_PATTERN.exec(name)
  if (match === null) return false
  const dayStart = Date.parse(`${match[1]}T00:00:00Z`)
  return Number.isFinite(dayStart) && dayStart + DAY_MS <= nowMs - retentionDays * DAY_MS
}

const decodeEntry = Schema.decodeUnknownOption(journalEntrySchema)

/** Journal lines whose events fall in the window, each keeping only those events; unreadable lines are skipped. */
const entriesInWindow = (text: string, fromMs: number, toMs: number): readonly JournalEntry[] => {
  const entries: JournalEntry[] = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    const entry = decodeEntry(parsed)
    if (Option.isNone(entry)) continue
    const events = entry.value.events.filter((event: FrontendEvent) => event.at >= fromMs && event.at <= toMs)
    if (events.length > 0) entries.push({ ...entry.value, events })
  }
  return entries
}

export interface JournalWindow {
  readonly entries: readonly JournalEntry[]
  /** Events left out by the limit. */
  readonly truncated: number
}

export class Journal extends Context.Service<
  Journal,
  {
    readonly append: (entry: JournalEntry, retentionDays: number) => Effect.Effect<void>
    readonly window: (input: { readonly fromMs: number; readonly toMs: number; readonly limit: number }) => Effect.Effect<JournalWindow>
    readonly directory: string
  }
>()('@dshfiles/frontend-traces/Journal') {
  static readonly layerAt = (directory: string) =>
    Layer.effect(
      Journal,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const writes = yield* Semaphore.make(1)
        const prunedAt = yield* Ref.make(0)

        const prune = (now: number, retentionDays: number) =>
          Effect.gen(function* () {
            if (now - (yield* Ref.get(prunedAt)) < PRUNE_EVERY_MS) return
            yield* Ref.set(prunedAt, now)
            const names = yield* fs.readDirectory(directory)
            for (const name of names) {
              if (expiredFile(name, now, retentionDays)) yield* fs.remove(path.join(directory, name))
            }
          })

        const append = (entry: JournalEntry, retentionDays: number) =>
          Effect.gen(function* () {
            yield* fs.makeDirectory(directory, { recursive: true })
            // Filed by when the batch's first event happened, the time a reader asks about; a batch spans ten seconds.
            const day = journalFileName(entry.events[0]?.at ?? entry.receivedAt)
            yield* fs.writeFileString(path.join(directory, day), `${JSON.stringify(entry)}\n`, { flag: 'a' })
            yield* prune(yield* Clock.currentTimeMillis, retentionDays)
          }).pipe(
            writes.withPermits(1),
            Effect.catchCause(cause => Effect.logWarning('frontend-traces: the journal could not be written; this batch is lost', cause)),
          )

        const window = (input: { readonly fromMs: number; readonly toMs: number; readonly limit: number }) =>
          Effect.gen(function* () {
            // A batch filed just before midnight can hold events of the next day.
            const days = yield* Effect.forEach(daysOfWindow(input.fromMs - BATCH_SPAN_MS, input.toMs), name =>
              fs.readFileString(path.join(directory, name)).pipe(
                Effect.orElseSucceed(() => ''),
                Effect.map(text => entriesInWindow(text, input.fromMs, input.toMs)),
              ),
            )
            const entries = days.flat()
            let kept = 0
            let truncated = 0
            const limited: JournalEntry[] = []
            for (const entry of entries) {
              const room = input.limit - kept
              if (room <= 0) {
                truncated += entry.events.length
                continue
              }
              const events = entry.events.slice(0, room)
              truncated += entry.events.length - events.length
              kept += events.length
              limited.push({ ...entry, events })
            }
            return { entries: limited, truncated }
          })

        return Journal.of({ append, window, directory })
      }),
    )

  /** `$DSH_HOME/frontend-traces`, or `~/.dsh/frontend-traces`. */
  static readonly defaultDirectory = Effect.gen(function* () {
    const path = yield* Path.Path
    const home = yield* Config.option(Config.NonEmptyString('DSH_HOME'))
    const root = Option.match(home, { onNone: () => path.join(homedir(), '.dsh'), onSome: value => value.trim() })
    return path.join(root, 'frontend-traces')
  })
}

/** Day files of the journal: naming, the days a window touches, retention, and reading one file. */
export class JournalFiles {
  static readonly journalFileName = journalFileName
  static readonly daysOfWindow = daysOfWindow
  static readonly expiredFile = expiredFile
  static readonly entriesInWindow = entriesInWindow
}
