import Schema from '@deepseek-ai/schemastery'
import { defineSettings } from '@dshfiles/dshx/settings'

/**
 * Every recorder switches on its own, and `enabled` switches all of them. All changes apply live: an open tab stops
 * its observers the moment a switch turns off, without a reload.
 */
export const frontendTracesSettings = defineSettings({
  namespace: 'dshfiles-frontend-traces',
  schema: Schema.object({
    enabled: Schema.boolean()
      .default(true)
      .description(
        "Record the browser's slow moments (long frames, slow requests, redraw loops) to a local journal an agent can read later. Off stops every recorder in every open tab.",
      ),
    longFrames: Schema.boolean().default(true).description('Record each animation frame slower than the threshold below, with the scripts that ran in it.'),
    longFrameMs: Schema.natural()
      .min(50)
      .max(5000)
      .default(100)
      .description('Shortest frame recorded, in milliseconds (50 at least: the browser reports nothing shorter).'),
    slowRequests: Schema.boolean()
      .default(true)
      .description('Record each request slower than the threshold below, split into browser queue, server and download time.'),
    slowRequestMs: Schema.natural().min(100).max(60000).default(1000).description('Shortest request recorded, in milliseconds.'),
    frameChurn: Schema.boolean()
      .default(true)
      .description('Once a minute, while nobody uses the page, sample one second of redraws and record a page that keeps redrawing on its own.'),
    retentionDays: Schema.natural().min(1).max(90).default(7).description('Days the journal keeps; older days are deleted.'),
  }),
  applies: 'live',
})

export type FrontendTracesSettingsValue = ReturnType<typeof frontendTracesSettings.schema>

/** The values the recorders use while the Host has not answered yet: the schema defaults. */
export const DEFAULT_FRONTEND_TRACES_SETTINGS: FrontendTracesSettingsValue = frontendTracesSettings.schema({})
