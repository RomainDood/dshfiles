import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from '@effect/vitest'
import { recordSpans } from '@dshfiles/dshx/tracing'
import { Settings } from '@dshfiles/dshx/effect/settings'
import { NodeFileSystem, NodePath } from '@effect/platform-node'
import { Effect, Layer } from 'effect'
import type { FrontendBatch } from './events.js'
import { readWindow, recordBatch } from './host.js'
import { Journal, JournalFiles } from './journal.js'
import { Machine, parseTopProcesses, psCommand } from './machine.js'
import { DEFAULT_FRONTEND_TRACES_SETTINGS, frontendTracesSettings, type FrontendTracesSettingsValue } from './settings.js'

const { daysOfWindow, entriesInWindow, expiredFile, journalFileName } = JournalFiles

const AT = Date.parse('2026-11-30T17:02:10Z')

const batch: FrontendBatch = {
  page: { tab: 't1', path: '/?thread=session-1', visible: true, dropped: 0 },
  events: [
    { kind: 'long-frame', at: AT, durationMs: 240, blockingMs: 190, renderMs: 12, input: true, scripts: [] },
    {
      kind: 'slow-request',
      at: AT + 1000,
      path: '/api/dshx-batch',
      initiator: 'fetch',
      durationMs: 1800,
      queuedMs: 1500,
      serverMs: 300,
      downloadMs: 1,
      transferBytes: 900,
      status: 200,
    },
  ],
}

const fakeMachine = Machine.layerWith({
  platform: 'darwin',
  listProcesses: () => Effect.succeed('  501  75.3  873168 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome Helper\n'),
})

const withJournal = <A, E>(
  settings: Partial<FrontendTracesSettingsValue>,
  run: (directory: string) => Effect.Effect<A, E, Journal | Machine | Settings.SettingsOf<FrontendTracesSettingsValue>>,
) => {
  const directory = mkdtempSync(join(tmpdir(), 'frontend-traces-'))
  const layer = Layer.mergeAll(
    Journal.layerAt(directory).pipe(Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer))),
    fakeMachine,
    Settings.layerTest(frontendTracesSettings.namespace, { ...DEFAULT_FRONTEND_TRACES_SETTINGS, ...settings }),
  )
  return run(directory).pipe(Effect.provide(layer), Effect.ensuring(Effect.sync(() => rmSync(directory, { recursive: true, force: true }))))
}

describe('the Host journal', () => {
  it.effect('stores a batch with the machine and reads it back by time window', () =>
    withJournal({}, directory =>
      Effect.gen(function* () {
        expect(yield* recordBatch(batch)).toEqual({ accepted: 2 })
        const files = readdirSync(directory)
        expect(files).toEqual([journalFileName(AT)])
        const window = yield* readWindow({ from: '2026-11-30T18:02:00+01:00', to: '2026-11-30T18:02:10.5+01:00' })
        expect(window.entries).toHaveLength(1)
        expect(window.entries[0]?.events.map(event => event.kind)).toEqual(['long-frame'])
        expect(window.entries[0]?.machine?.topProcesses[0]).toEqual({ pid: 501, cpuPercent: 75.3, rssMb: 853, name: 'Google Chrome Helper' })
        expect(window.journalDirectory).toBe(directory)
      }),
    ),
  )

  it.effect('stores nothing while the recorder is switched off, even from a tab that still sends', () =>
    withJournal({ enabled: false }, directory =>
      Effect.gen(function* () {
        expect(yield* recordBatch(batch)).toEqual({ accepted: 0 })
        expect(readdirSync(directory)).toEqual([])
      }),
    ),
  )

  it.effect('refuses a window that is not a time, naming the format to use', () =>
    withJournal({}, () =>
      Effect.gen(function* () {
        const failure = yield* Effect.flip(readWindow({ from: 'yesterday', to: 'now' }))
        expect(failure.message).toContain('ISO 8601')
      }),
    ),
  )

  it.effect('caps a window read at the limit and counts what it left out', () =>
    withJournal({}, () =>
      Effect.gen(function* () {
        yield* recordBatch(batch)
        const window = yield* readWindow({ from: '2026-11-30T18:00:00+01:00', to: '2026-11-30T18:05:00+01:00', limit: 1 })
        expect(window.entries.flatMap(entry => entry.events)).toHaveLength(1)
        expect(window.truncated).toBe(1)
      }),
    ),
  )

  it('deletes only day files older than the retention', () => {
    const now = Date.parse('2026-11-30T12:00:00Z')
    expect(expiredFile('journal-2026-11-22.jsonl', now, 7)).toBe(true)
    expect(expiredFile('journal-2026-11-23.jsonl', now, 7)).toBe(false)
    expect(expiredFile('notes.txt', now, 7)).toBe(false)
  })

  it('reads the day files a window crosses and skips lines that do not parse', () => {
    expect(daysOfWindow(Date.parse('2026-11-29T23:59:00Z'), Date.parse('2026-11-30T00:01:00Z'))).toEqual([
      'journal-2026-11-29.jsonl',
      'journal-2026-11-30.jsonl',
    ])
    const line = JSON.stringify({ receivedAt: AT, page: batch.page, machine: null, events: batch.events })
    expect(entriesInWindow(`not json\n${line}\n{"half":`, AT - 1, AT + 5000)).toHaveLength(1)
  })

  it('keeps a journal written by hand readable', () => {
    const directory = mkdtempSync(join(tmpdir(), 'frontend-traces-'))
    try {
      writeFileSync(join(directory, journalFileName(AT)), `${JSON.stringify({ receivedAt: AT, page: batch.page, machine: null, events: batch.events })}\n`)
      expect(entriesInWindow(readFileSync(join(directory, journalFileName(AT)), 'utf8'), AT, AT)).toHaveLength(1)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('the machine snapshot', () => {
  it('lists the busiest processes by name only, never their arguments', () => {
    const top = parseTopProcesses(' 12 3.5 2048 /usr/bin/node\n 7 80,1 1024 /System/Library/WindowServer\ngarbage\n')
    expect(top).toEqual([
      { pid: 7, cpuPercent: 80.1, rssMb: 1, name: 'WindowServer' },
      { pid: 12, cpuPercent: 3.5, rssMb: 2, name: 'node' },
    ])
    expect(psCommand('win32')).toBeNull()
  })

  it.effect('holds one span per ps run and reuses a fresh snapshot', () => {
    const recorder = recordSpans()
    let runs = 0
    const layer = Machine.layerWith({
      platform: 'darwin',
      listProcesses: () =>
        Effect.sync(() => {
          runs += 1
          return ''
        }),
    })
    return Effect.gen(function* () {
      const machine = yield* Machine
      yield* machine.snapshot
      yield* machine.snapshot
      expect(runs).toBe(1)
      expect(recorder.named('frontend-traces machine snapshot')).toHaveLength(1)
      expect(recorder.span('frontend-traces machine snapshot').attributes).toEqual({ 'process.executable.name': 'ps' })
    }).pipe(Effect.provide(layer), Effect.ensuring(Effect.sync(() => recorder.stop())))
  })

  it.effect('records the batch with an empty process list when ps fails', () => {
    const layer = Machine.layerWith({ platform: 'linux', listProcesses: () => Effect.fail(new Error('ps: not found')) })
    return Effect.gen(function* () {
      const snapshot = yield* (yield* Machine).snapshot
      expect(snapshot.topProcesses).toEqual([])
      expect(snapshot.cpuCount).toBeGreaterThan(0)
    }).pipe(Effect.provide(layer))
  })
})
