import { createApiClient, defineClient, observeSettings } from '@dshfiles/dshx/client'
import { frontendTracesApi } from './api.js'
import { FrontendRecorder } from './recorder.js'
import { DEFAULT_FRONTEND_TRACES_SETTINGS, frontendTracesSettings } from './settings.js'

/**
 * The browser half: no UI, only recorders. Each tab keeps its slow moments in memory and hands them to the Host every
 * ten seconds (or sooner when a burst fills a batch); the Host journal is what an agent reads after the fact.
 */
export default defineClient({
  name: '@dshfiles/frontend-traces',
  inject: [],
  setup(ctx, _decorate, metadata) {
    const api = createApiClient(ctx, frontendTracesApi, metadata?.packageId)
    const settings = observeSettings(ctx, frontendTracesSettings)
    ctx.effect(
      () =>
        FrontendRecorder.startRecorder({
          window,
          send: batch => api.record(batch),
          settings: () => settings.getSnapshot() ?? DEFAULT_FRONTEND_TRACES_SETTINGS,
          subscribeSettings: settings.subscribe,
          warn: (message, error) => ctx.logger.warn(message, error),
        }),
      "frontend-traces: record the page's slow moments",
    )
  },
})
