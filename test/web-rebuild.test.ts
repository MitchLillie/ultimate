import { mkdir, mkdtemp, readdir, realpath, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectTrustStore } from '@earendil-works/pi-coding-agent'
import { expect, test, vi } from 'vitest'
import { createWeb, webFacets } from '../server/web.ts'
import type { WebBuildRequest } from '../server/web-build.ts'
import { until } from './helpers.ts'

const build = vi.hoisted(() => vi.fn<typeof import('../lib/exec.ts').exec>())
vi.mock('../lib/exec.ts', async (original) => ({
  ...(await original<typeof import('../lib/exec.ts')>()),
  exec: build,
}))

const ultimateRoot = fileURLToPath(new URL('..', import.meta.url)).slice(0, -1)

type Project = { projectRoot: string; webFile: string; serverFile: string; state: string }
type World = {
  root: string
  userHome: string
  project: Project
  addProject: (name: string) => Promise<Project>
}

/** One user home with projects whose extensions have a web facet and server code. */
async function world(prefix: string): Promise<World> {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  const userHome = join(root, 'home')
  await mkdir(join(userHome, '.ultimate'), { recursive: true })
  const addProject = async (projectName: string) => {
    const projectRoot = join(root, projectName)
    const extension = join(projectRoot, '.ultimate/extensions/demo')
    await mkdir(extension, { recursive: true })
    new ProjectTrustStore(join(userHome, '.ultimate')).set(projectRoot, true)
    const webFile = join(extension, 'web.solid.tsx')
    const serverFile = join(extension, 'server.ts')
    await writeFile(webFile, 'export default 1')
    await writeFile(serverFile, 'export default 1')
    return { projectRoot, webFile, serverFile, state: join(root, `${projectName}-state`) }
  }
  return { root, userHome, project: await addProject('project'), addProject }
}

async function prebuilt(
  machine: World,
  project: Project,
  options: { id?: string; inputs?: string[] } = {},
) {
  const id = options.id ?? 'built'
  // `Date.now()` has no fraction where file mtimes do; a manifest cannot be fresh while naming a file written in its own millisecond.
  const tick = Date.now()
  await until(() => Date.now() > tick)
  const at = Date.now()
  const folder = join(project.state, 'web')
  await mkdir(join(folder, id), { recursive: true })
  await writeFile(join(folder, id, 'index.html'), `<head></head>${id}`)
  const facets = await webFacets(ultimateRoot, project.projectRoot, machine.userHome)
  expect(facets).toContain(project.webFile)
  await writeFile(
    join(folder, 'manifest.json'),
    JSON.stringify({
      id,
      at,
      inputs: options.inputs ?? [project.webFile],
      facets,
      trusted: true,
      broken: [],
      retired: {},
    }),
  )
  return { id, at, facets }
}

function serve(host: World, project: Project, pages = 1) {
  const notices: string[] = []
  const hosted = createWeb({
    ultimateRoot,
    projectRoot: project.projectRoot,
    userHome: host.userHome,
    home: project.state,
    watch: () => () => {},
    before: async () => {},
    held: () => false,
    pages: () => pages,
    changed: () => {},
    notice: (message) => notices.push(message),
  }).then((web) => ({ web, notices }))
  return hosted
}

function successfulBuild(inputs: () => string[], content: () => string) {
  return async (_command: string, args?: readonly string[]) => {
    const request = JSON.parse(args?.[1] ?? '{}') as WebBuildRequest
    await mkdir(request.outDir, { recursive: true })
    await writeFile(join(request.outDir, 'index.html'), `<head></head>${content()}`)
    await writeFile(request.resultFile, JSON.stringify({ inputs: inputs() }))
    return { stdout: '', stderr: '' }
  }
}

async function tickets(host: World) {
  const folder = join(host.userHome, '.ultimate')
  let count = 0
  for (const entry of (await readdir(folder)).filter((file) => file.endsWith('.queue')))
    count += (await readdir(join(folder, entry)).catch(() => [])).length
  return count
}

test('an extension reload that only changed server code leaves a fresh bundle alone, and a web facet change rebuilds', async () => {
  const host = await world('ultimate-web-rebuild-')
  const { at } = await prebuilt(host, host.project)
  const { web } = await serve(host, host.project)
  let builds = 0
  build.mockImplementation(
    successfulBuild(
      () => [host.project.webFile],
      () => `rebuilt ${++builds}`,
    ),
  )
  try {
    await until(() => Date.now() > at + 2)
    await writeFile(host.project.serverFile, 'export default 2')
    await web.rebuild()
    expect(build).not.toHaveBeenCalled()
    expect(web.info().id).toBe('built')

    await writeFile(host.project.webFile, 'export default 2')
    await web.rebuild()
    expect(build).toHaveBeenCalledOnce()
    expect(web.info().id).not.toBe('built')
    expect(web.info().id).toMatch(/^[0-9a-f]{12}$/)

    await web.rebuild()
    expect(build).toHaveBeenCalledOnce()
  } finally {
    await web.close()
  }
})

test('a new web facet rebuilds even though every recorded input is unchanged', async () => {
  const host = await world('ultimate-web-facet-')
  await prebuilt(host, host.project)
  const { web } = await serve(host, host.project)
  let builds = 0
  build.mockImplementation(
    successfulBuild(
      () => [host.project.webFile],
      () => `rebuilt ${++builds}`,
    ),
  )
  try {
    await web.rebuild()
    expect(build).not.toHaveBeenCalled()
    const added = join(host.project.projectRoot, '.ultimate/extensions/extra')
    await mkdir(added, { recursive: true })
    await writeFile(join(added, 'web.solid.tsx'), 'export default 1')
    await web.rebuild()
    expect(build).toHaveBeenCalledOnce()
    expect(web.info().id).not.toBe('built')
  } finally {
    await web.close()
  }
})

test('a failed build is retried on the next reload even if the manifest became fresh again', async () => {
  const host = await world('ultimate-web-retry-')
  const { at } = await prebuilt(host, host.project)
  const { web, notices } = await serve(host, host.project)
  let builds = 0
  try {
    build.mockRejectedValueOnce(new Error('boom'))
    await until(() => Date.now() > at + 2)
    await writeFile(host.project.webFile, 'export default 2')
    await web.rebuild()
    expect(build).toHaveBeenCalledOnce()
    expect(notices).toEqual(['The web UI did not build: Error: boom'])
    expect(web.info().id).toBe('built')

    build.mockImplementation(
      successfulBuild(
        () => [host.project.webFile],
        () => `rebuilt ${++builds}`,
      ),
    )
    const restored = new Date(at - 1000)
    await utimes(host.project.webFile, restored, restored)
    await web.rebuild()
    expect(build).toHaveBeenCalledTimes(2)
    expect(notices).toEqual(['The web UI did not build: Error: boom'])
    expect(web.info().id).not.toBe('built')
  } finally {
    await web.close()
  }
})

test('two hosts build one after the other, and a host closed while queued never builds', async () => {
  const host = await world('ultimate-web-queue-')
  const other = await host.addProject('other')
  const closing = await host.addProject('closing')
  await prebuilt(host, host.project)
  await prebuilt(host, other)
  await prebuilt(host, closing)
  const hostA = await serve(host, host.project)
  const hostB = await serve(host, other)
  const hostC = await serve(host, closing)
  let active = 0
  let mostAtOnce = 0
  const order: string[] = []
  const release: (() => void)[] = []
  try {
    build.mockImplementation(async (_command, args = []) => {
      const request = JSON.parse(args[1]) as WebBuildRequest
      active++
      mostAtOnce = Math.max(mostAtOnce, active)
      order.push(request.projectRoot)
      await new Promise<void>((resolve) => release.push(resolve))
      active--
      await mkdir(request.outDir, { recursive: true })
      await writeFile(join(request.outDir, 'index.html'), `<head></head>rebuilt ${order.length}`)
      await writeFile(request.resultFile, JSON.stringify({ inputs: [] }))
      return { stdout: '', stderr: '' }
    })
    const now = Date.now()
    await until(() => Date.now() > now + 2)
    await writeFile(host.project.webFile, 'export default 2')
    await writeFile(other.webFile, 'export default 2')
    await writeFile(closing.webFile, 'export default 2')
    const buildingA = hostA.web.rebuild()
    await until(() => order.length === 1)
    expect(await tickets(host)).toBe(1)
    const buildingB = hostB.web.rebuild()
    await until(async () => (await tickets(host)) === 2)
    const buildingC = hostC.web.rebuild()
    await until(async () => (await tickets(host)) === 3)
    expect(order).toEqual([host.project.projectRoot])
    await hostC.web.close()
    await buildingC
    await until(async () => (await tickets(host)) === 2)
    release.shift()!()
    await buildingA
    await until(() => order.length === 2)
    expect(order).toEqual([host.project.projectRoot, other.projectRoot])
    expect(mostAtOnce).toBe(1)
    release.shift()!()
    await buildingB
    await until(async () => (await tickets(host)) === 0)
    expect(order).toHaveLength(2)
    expect(hostB.web.info().id).not.toBe('built')
    expect(hostC.web.info().id).toBe('built')
  } finally {
    for (const resolve of release) resolve()
    await hostA.web.close()
    await hostB.web.close()
    await hostC.web.close()
  }
})

test('a queued host whose bundle is fresh again by its turn skips the build', async () => {
  const host = await world('ultimate-web-queue-skip-')
  const sharing = join(host.root, 'shared.ts')
  await writeFile(sharing, 'export default 1')
  const { at } = await prebuilt(host, host.project, { inputs: [host.project.webFile, sharing] })
  const other = await host.addProject('other')
  const hostA = await serve(host, other)
  const hostB = await serve(host, host.project)
  let calls = 0
  const release: (() => void)[] = []
  try {
    build.mockImplementation(async (_command, args = []) => {
      const request = JSON.parse(args[1]) as WebBuildRequest
      calls++
      await new Promise<void>((resolve) => release.push(resolve))
      await mkdir(request.outDir, { recursive: true })
      await writeFile(join(request.outDir, 'index.html'), `<head></head>rebuilt ${calls}`)
      await writeFile(request.resultFile, JSON.stringify({ inputs: [] }))
      return { stdout: '', stderr: '' }
    })
    const buildingA = hostA.web.rebuild()
    await until(() => calls === 1)
    await until(() => Date.now() > at + 2)
    await writeFile(sharing, 'export default 2')
    const buildingB = hostB.web.rebuild()
    await until(() => hostB.web.info().building === true)
    const restored = new Date(at - 1000)
    await utimes(sharing, restored, restored)
    release.shift()!()
    await buildingA
    await buildingB
    expect(calls).toBe(1)
    expect(hostB.web.info().id).toBe('built')
  } finally {
    for (const resolve of release) resolve()
    await hostA.web.close()
    await hostB.web.close()
  }
})
