import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { fauxServer, removeTemp, temp } from '../../../../test/helpers.ts'
import { check } from '../../../setup/server.ts'
import {
  readSecret,
  readStore,
  secretMetadata,
  secretsAuthContext,
} from '../../../../lib/secrets.ts'
import { writeSecret } from '../../store.ts'

const helper = resolve(import.meta.dirname, 'fixtures/provider.mjs')
const homes: string[] = []
afterEach(async () => {
  for (const home of homes.splice(0)) await removeTemp(home)
})
async function setup(state: Record<string, unknown>, ttlSeconds = 60) {
  const home = await temp()
  homes.push(home)
  await mkdir(join(home, '.ultimate'), { recursive: true })
  const file = join(home, 'provider.json')
  await writeFile(file, JSON.stringify(state))
  await writeFile(
    join(home, '.ultimate/settings.json'),
    JSON.stringify({ secrets: { command: [process.execPath, helper, file], ttlSeconds } }),
  )
  const calls = async () =>
    (await readFile(`${file}.calls`, 'utf8').catch(() => '')).split('\n').filter(Boolean)
  const update = (next: Record<string, unknown>) => writeFile(file, JSON.stringify(next))
  return { home, file, calls, update }
}

it('reads from the provider only, caching one coalesced list until a write invalidates it', async () => {
  const { home, file, calls } = await setup({ secrets: { API_KEY: 'from-provider' } })
  await writeFile(
    join(home, '.ultimate/secrets.json'),
    JSON.stringify({ secrets: { FILE_KEY: { value: 'from-file' } } }),
    { mode: 0o600 },
  )
  const [one, two] = await Promise.all([readSecret(home, 'API_KEY'), secretMetadata(home)])
  expect(one).toBe('from-provider')
  expect(two).toEqual([{ name: 'API_KEY', set: true, updatedAt: undefined }])
  expect(await readSecret(home, 'FILE_KEY')).toBeUndefined()
  expect(await calls()).toEqual(['list'])

  expect(await writeSecret(home, 'NEW_KEY', 'written')).toEqual({ name: 'NEW_KEY', set: true })
  expect(JSON.parse(await readFile(file, 'utf8')).secrets.NEW_KEY).toBe('written')
  expect(await readSecret(home, 'NEW_KEY')).toBe('written')
  await writeSecret(home, 'API_KEY')
  expect(await readSecret(home, 'API_KEY')).toBeUndefined()
  expect(await calls()).toEqual(['list', 'set', 'list', 'delete', 'list'])
  expect(JSON.parse(await readFile(join(home, '.ultimate/secrets.json'), 'utf8'))).toEqual({
    secrets: { FILE_KEY: { value: 'from-file' } },
  })
})

it('lists again on every read with ttlSeconds 0', async () => {
  const { home, calls, update } = await setup({ secrets: { API_KEY: 'first' } }, 0)
  expect(await readSecret(home, 'API_KEY')).toBe('first')
  await update({ secrets: { API_KEY: 'second' } })
  expect(await readSecret(home, 'API_KEY')).toBe('second')
  expect(await calls()).toEqual(['list', 'list'])
})

it('turns a failing provider into no secrets and one setup warning without values', async () => {
  for (const [mode, message] of [
    ['fail', 'Secret provider list exited 3: vault is locked'],
    ['bad-json', 'Secret provider list printed invalid JSON'],
  ]) {
    const { home } = await setup({ mode, secrets: { API_KEY: 'sentinel-value' } })
    expect(await readSecret(home, 'API_KEY')).toBeUndefined()
    expect(await secretsAuthContext(home).env('API_KEY')).toBeUndefined()
    await expect(secretMetadata(home)).rejects.toThrow(message)
    const issues = await check({
      userHome: home,
      projectRoot: home,
      extensions: () => [],
      projectSetup: async () => ({ config: undefined, decision: 'local' }),
      projectSettings: async () => ({}),
      modelRuntime: { getProviderAuthStatus: () => ({ configured: false }) },
    } as never)
    const secrets = issues.filter((issue) => issue.area === 'Secrets')
    expect(secrets).toEqual([
      expect.objectContaining({ status: 'warn', summary: 'the secret provider failed' }),
    ])
    expect(secrets[0].impact).toContain(message)
    expect(JSON.stringify(secrets)).not.toContain('sentinel')
  }
})

it('fails a write with the helper message and reports invalid entries against the provider', async () => {
  const { home, update } = await setup({ secrets: { GOOD: 'ok', 'bad-name': 'x', EMPTY: '' } })
  const { invalid } = await readStore(home)
  expect(Object.keys(invalid)).toEqual(['bad-name', 'EMPTY'])
  expect(invalid.EMPTY).toContain('secrets.command')
  await expect(readSecret(home, 'EMPTY')).rejects.toThrow('EMPTY')
  await update({ mode: 'fail', secrets: {} })
  await expect(writeSecret(home, 'GOOD', 'sentinel-write')).rejects.toThrow(
    /^Secret provider set exited 3: vault is locked$/,
  )
})

it('reports the provider as the source from settings alone, without running the helper', async () => {
  const { home, calls } = await setup({ secrets: {} })
  const server = await fauxServer({
    ultimateRoot: resolve('.'),
    projectRoot: home,
    userHome: home,
    home: join(home, 'state'),
  })
  homes.push(join(home, 'state'))
  try {
    const invoke = (action: string) =>
      server.extensions.invoke('secrets', action, null, new AbortController().signal)
    const before = (await calls()).length
    expect(await invoke('source')).toBe('provider')
    expect(await calls()).toHaveLength(before)
  } finally {
    await server.close()
  }
})
