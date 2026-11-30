import { Api, DshxPlugin } from '@dshfiles/dshx/effect'
import { Settings } from '@dshfiles/dshx/effect/settings'
import { NodeFileSystem, NodePath } from '@effect/platform-node'
import { Clock, Effect, Layer, Schema } from 'effect'
import { frontendTracesApi } from './api.js'
import type { FrontendBatch } from './events.js'
import { Journal } from './journal.js'
import { Machine } from './machine.js'
import { frontendTracesSettings, type FrontendTracesSettingsValue } from './settings.js'

const DEFAULT_WINDOW_LIMIT = 300

export class FrontendTracesBadWindow extends Schema.TaggedError<FrontendTracesBadWindow>()(
  'FrontendTracesBadWindow',
  { detail: Schema.String },
  { dshxWireCode: 'bad-window' },
) {
  override get message(): string {
    return `${this.detail} Pass ISO 8601 times with an offset, e.g. from 2026-11-30T18:00:00+01:00 to 2026-11-30T18:10:00+01:00.`
  }
}

const FrontendTracesSettings = Settings.Tag<FrontendTracesSettingsValue>(frontendTracesSettings.namespace)

/** Store one tab's batch with the machine as it is now; a disabled recorder stores nothing, even from a stale tab. */
export const recordBatch = (batch: FrontendBatch) =>
  Effect.gen(function* () {
    const settings = yield* (yield* FrontendTracesSettings).get
    if (!settings.enabled || batch.events.length === 0) return { accepted: 0 }
    const machine = yield* (yield* Machine).snapshot
    const receivedAt = yield* Clock.currentTimeMillis
    yield* (yield* Journal).append({ receivedAt, page: batch.page, machine, events: batch.events }, settings.retentionDays)
    return { accepted: batch.events.length }
  })

export const readWindow = (input: { readonly from: string; readonly to: string; readonly limit?: number | undefined }) =>
  Effect.gen(function* () {
    const fromMs = Date.parse(input.from)
    const toMs = Date.parse(input.to)
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs))
      return yield* new FrontendTracesBadWindow({ detail: `"${input.from}" or "${input.to}" is not a time.` })
    if (toMs < fromMs) return yield* new FrontendTracesBadWindow({ detail: 'The window ends before it starts.' })
    const journal = yield* Journal
    const read = yield* journal.window({ fromMs, toMs, limit: input.limit ?? DEFAULT_WINDOW_LIMIT })
    return { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(), ...read, journalDirectory: journal.directory }
  })

const JournalLive = Layer.unwrap(Journal.defaultDirectory.pipe(Effect.map(Journal.layerAt)))

const FrontendTracesLive = Layer.mergeAll(JournalLive, Machine.hostLayer).pipe(
  Layer.provideMerge(Settings.layer(frontendTracesSettings)),
  Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
)

export default DshxPlugin.make({
  name: '@dshfiles/frontend-traces',
  // `ps` for the machine snapshot runs on the Host's subprocess service; Cordis waits for it.
  inject: ['subprocess'],
  settings: [frontendTracesSettings],
  layer: FrontendTracesLive,
  apis: [Api.bind(frontendTracesApi, { record: recordBatch, window: readWindow })],
})
