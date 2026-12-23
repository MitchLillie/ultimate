import { randomBytes } from 'node:crypto'
import { mkdir, readdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ignoring, isMissing } from './errors.shared.ts'
import { LockHeldError, acquireLock, alive } from './lock.ts'
import { pace } from './timers.shared.ts'

const pollEveryMs = 40

export interface BuildSlot {
  close(): Promise<void>
}

export async function acquireBuildSlot(
  lockPath: string,
  owner: { pid: number; project?: string },
  signal?: AbortSignal,
): Promise<BuildSlot> {
  signal?.throwIfAborted()
  const queue = `${lockPath}.queue`
  await mkdir(queue, { recursive: true })
  const ticket = `${String(Date.now()).padStart(15, '0')}-${owner.pid}-${randomBytes(4).toString('hex')}`
  const ticketPath = join(queue, ticket)
  await writeFile(ticketPath, '')
  try {
    for (;;) {
      signal?.throwIfAborted()
      let nextInLine = true
      for (const name of (await readdir(queue)).toSorted()) {
        if (name === ticket) break
        const waiting = Number(name.split('-')[1])
        if (Number.isSafeInteger(waiting) && waiting > 0 && alive(waiting)) {
          nextInLine = false
          break
        }
        await unlink(join(queue, name)).catch(ignoring(isMissing))
      }
      if (nextInLine) {
        const lock = await acquireLock(lockPath, owner).catch((error: unknown) => {
          if (error instanceof LockHeldError) return undefined
          throw error
        })
        if (lock)
          return {
            async close() {
              try {
                await lock.close()
              } finally {
                await unlink(ticketPath).catch(ignoring(isMissing))
              }
            },
          }
      }
      await pace(pollEveryMs, signal)
    }
  } catch (error) {
    await unlink(ticketPath).catch(ignoring(isMissing))
    throw error
  }
}
