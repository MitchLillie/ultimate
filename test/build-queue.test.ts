import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { acquireBuildSlot } from '../lib/build-queue.ts'
import { readOwner } from '../lib/lock.ts'
import { pace } from '../lib/timers.shared.ts'
import { temp, until } from './helpers.ts'

const owner = { pid: process.pid, project: '/tmp/project' }

async function lockPath() {
  return join(await temp('ultimate-build-queue-'), 'web-build.lock')
}

it('hands the slot to one holder at a time, in the order the callers arrived', async () => {
  const lock = await lockPath()
  const queue = `${lock}.queue`
  const queued = async () => (await readdir(queue)).length
  const first = await acquireBuildSlot(lock, owner)
  const firstTicket = Date.now()
  await until(() => Date.now() > firstTicket)
  const secondWork = acquireBuildSlot(lock, owner)
  await until(async () => (await queued()) === 2)
  const secondTicket = Date.now()
  await until(() => Date.now() > secondTicket)
  const thirdWork = acquireBuildSlot(lock, owner)
  await until(async () => (await queued()) === 3)

  let thirdAcquired = false
  const third = thirdWork.then((slot) => {
    thirdAcquired = true
    return slot
  })
  await first.close()
  const second = await secondWork
  await pace(120)
  expect(thirdAcquired).toBe(false)
  expect((await readOwner(lock))?.pid).toBe(process.pid)
  await second.close()
  const last = await third
  expect(thirdAcquired).toBe(true)
  await last.close()
  expect(await queued()).toBe(0)
})

it('releases the slot and its ticket when a waiting caller is aborted', async () => {
  const lock = await lockPath()
  const queue = `${lock}.queue`
  const holder = await acquireBuildSlot(lock, owner)
  const controller = new AbortController()
  const waiting = acquireBuildSlot(lock, owner, controller.signal)
  await until(async () => (await readdir(queue)).length === 2)
  controller.abort()
  await expect(waiting).rejects.toThrow(/abort/i)
  await until(async () => (await readdir(queue)).length === 1)
  const nextWork = acquireBuildSlot(lock, owner)
  await holder.close()
  const next = await nextWork
  await next.close()
  expect(await readdir(queue)).toEqual([])
})

it('drops the ticket of a dead caller and takes over a lock its dead holder left behind', async () => {
  const lock = await lockPath()
  const queue = `${lock}.queue`
  await mkdir(queue, { recursive: true })
  await writeFile(
    join(queue, `${String(Date.now() - 10_000).padStart(15, '0')}-2147483647-dead`),
    '',
  )
  await writeFile(lock, JSON.stringify({ pid: 2147483647 }))
  const slot = await acquireBuildSlot(lock, owner)
  expect(await readdir(queue)).toEqual([expect.stringContaining(`-${process.pid}-`)])
  expect(await readOwner(lock)).toEqual(owner)
  await slot.close()
  expect(await readdir(queue)).toEqual([])
})
