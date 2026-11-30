import { cpus, freemem, loadavg, totalmem } from 'node:os'
import { startSpan } from '@dshfiles/dshx/tracing'
import { DshChildProcessSpawner } from '@dshfiles/dshx/effect/child-process-spawner'
import { Clock, Context, Effect, Exit, Layer, Ref } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import type { MachineSnapshot } from './events.js'

/** A burst of batches shares one `ps` run: the machine does not change faster than this matters. */
const SNAPSHOT_REUSE_MS = 10_000
const TOP_PROCESSES = 8
const MB = 1024 * 1024

/** `ps` sorted by CPU, header-less, one process per line: pid, %cpu, rss (KiB), command path. */
export const psCommand = (platform: NodeJS.Platform): { readonly executable: string; readonly args: readonly string[] } | null => {
  if (platform === 'darwin') return { executable: 'ps', args: ['-Ao', 'pid=,%cpu=,rss=,comm=', '-r'] }
  if (platform === 'linux') return { executable: 'ps', args: ['-eo', 'pid=,%cpu=,rss=,comm=', '--sort=-%cpu'] }
  return null
}

/**
 * The busiest processes from `ps` output, by name only: the command path loses its directories and nothing past it
 * (arguments can hold secrets) is ever read. Lines that do not parse are skipped.
 */
export const parseTopProcesses = (output: string, limit = TOP_PROCESSES): MachineSnapshot['topProcesses'] => {
  const processes: Array<MachineSnapshot['topProcesses'][number]> = []
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+([\d.,]+)\s+(\d+)\s+(.+?)\s*$/u.exec(line)
    if (match === null) continue
    const [, pid, cpu, rss, command] = match
    const cpuPercent = Number(cpu?.replace(',', '.'))
    if (!Number.isFinite(cpuPercent)) continue
    const name = (command ?? '').split('/').at(-1)?.slice(0, 120) ?? ''
    processes.push({ pid: Number(pid), cpuPercent, rssMb: Math.round(Number(rss) / 1024), name })
  }
  return processes.sort((left, right) => right.cpuPercent - left.cpuPercent).slice(0, limit)
}

export class Machine extends Context.Service<
  Machine,
  {
    /** The machine now, or the snapshot taken less than ten seconds ago. Never fails: a missing `ps` lists no process. */
    readonly snapshot: Effect.Effect<MachineSnapshot>
  }
>()('@dshfiles/frontend-traces/Machine') {
  static readonly layerWith = (input: {
    readonly platform: NodeJS.Platform
    readonly listProcesses: (command: { readonly executable: string; readonly args: readonly string[] }) => Effect.Effect<string, unknown>
  }) =>
    Layer.effect(
      Machine,
      Effect.gen(function* () {
        const last = yield* Ref.make<MachineSnapshot | undefined>(undefined)
        const top = Effect.suspend(() => {
          const command = psCommand(input.platform)
          if (command === null) return Effect.succeed<MachineSnapshot['topProcesses']>([])
          return Effect.acquireUseRelease(
            Effect.sync(() => startSpan('frontend-traces machine snapshot', { attributes: { 'process.executable.name': command.executable } })),
            () => input.listProcesses(command).pipe(Effect.map(output => parseTopProcesses(output))),
            (span, exit) =>
              Effect.sync(() => {
                if (Exit.isFailure(exit)) span.recordFailure(exit.cause)
                span.end()
              }),
          ).pipe(Effect.orElseSucceed(() => []))
        })
        const snapshot = Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const previous = yield* Ref.get(last)
          if (previous !== undefined && now - previous.at < SNAPSHOT_REUSE_MS) return previous
          const [one, five] = input.platform === 'win32' ? [null, null] : loadavg()
          const next: MachineSnapshot = {
            at: now,
            cpuCount: cpus().length,
            loadAverage1m: one === null || one === undefined ? null : Math.round(one * 100) / 100,
            loadAverage5m: five === null || five === undefined ? null : Math.round(five * 100) / 100,
            memoryFreeMb: Math.round(freemem() / MB),
            memoryTotalMb: Math.round(totalmem() / MB),
            topProcesses: yield* top,
          }
          yield* Ref.set(last, next)
          return next
        })
        return Machine.of({ snapshot })
      }),
    )

  /** `ps` on the Host's DSH subprocess spawner; a Host without one still records, with no process list. */
  static readonly hostLayer = Layer.unwrap(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      return Machine.layerWith({
        platform: process.platform,
        listProcesses: command => spawner.string(ChildProcess.make(command.executable, [...command.args], { stdin: 'ignore' })),
      })
    }),
  ).pipe(
    Layer.provide(DshChildProcessSpawner.layer),
    Layer.catch(() => Machine.layerWith({ platform: process.platform, listProcesses: () => Effect.succeed('') })),
  )
}
