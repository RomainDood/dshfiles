import { defineApi, method } from '@dshfiles/dshx/api'
import * as Schema from 'effect/Schema'
import { frontendBatchSchema, journalEntrySchema } from './events.js'

const isoTime = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))

const windowOutputSchema = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
  entries: Schema.Array(journalEntrySchema),
  truncated: Schema.Number,
  /** Where the day files live, for the report script that maps script positions to plugins and source files. */
  journalDirectory: Schema.String,
})

export type FrontendTracesWindow = typeof windowOutputSchema.Type

/** A combined plugin bundle URL is ~1–3 KB of plugin names; the model needs its revision, not the list. */
const shortenBundles = (text: string): string =>
  text.replace(
    /https?:\/\/[^"\s]*\/plugins\/\?\?([^"\s,&]+)[^"\s]*?&rev=([0-9a-f]+)[^"\s]*/gu,
    (_match, first: string, rev: string) => `[bundle ${first}… rev=${rev}]`,
  )

const renderWindow = (output: FrontendTracesWindow): string => {
  const events = output.entries.flatMap(entry => entry.events)
  if (events.length === 0) return `No browser slowness recorded between ${output.from} and ${output.to} (journal: ${output.journalDirectory}).`
  const counts = new Map<string, number>()
  for (const event of events) counts.set(event.kind, (counts.get(event.kind) ?? 0) + 1)
  const header = `${events.length} events between ${output.from} and ${output.to}: ${[...counts].map(([kind, n]) => `${n} ${kind}`).join(', ')}${output.truncated > 0 ? `; ${output.truncated} more left out by the limit` : ''}. Map script positions to plugins with: node plugins/@dshfiles/frontend-traces/scripts/report.mjs --from <time> --to <time>.`
  return `${header}\n${shortenBundles(JSON.stringify(output.entries))}`
}

export const frontendTracesApi = defineApi({
  id: 'frontend-traces',
  version: 1,
  owner: '@dshfiles/frontend-traces',
  methods: {
    record: method({
      input: frontendBatchSchema,
      output: Schema.Struct({ accepted: Schema.Number }),
      description: 'A browser tab hands the Host its batch of slow moments; the Host adds a machine snapshot and appends it to the journal.',
    }),
    window: method({
      input: Schema.Struct({
        from: isoTime,
        to: isoTime,
        limit: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(1000))),
      }),
      output: windowOutputSchema,
      description:
        'The browser slowness recorded between two times (ISO 8601 with an offset, e.g. 2026-11-30T18:00:00+01:00): long animation frames with the scripts that ran in them, slow requests split into browser queue / server / download, minutes where an idle page kept redrawing, and the machine load and busiest processes when each batch arrived. Read-only.',
      tool: { name: 'frontend_traces_window', readOnly: true, render: renderWindow },
    }),
  },
})
