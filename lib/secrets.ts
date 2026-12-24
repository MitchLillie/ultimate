import { open } from 'node:fs/promises'
import { defaultProviderAuthContext } from '@earendil-works/pi-ai'
import type { AuthContext } from '@earendil-works/pi-ai'
import { constants } from 'node:fs'
import { join } from 'node:path'
import { isMissing, meansNone } from './errors.shared.ts'
import { readSettings, userSettingsPath } from './settings.ts'
import { spawn } from './spawn.ts'
import { deadline } from './timers.shared.ts'

export type Secret = { value: string; updatedAt?: string }
export type Store = {
  secrets: Record<string, Secret>
  invalid: Record<string, string>
  file: Record<string, unknown>
  source: string
  failure?: string
}
export type SecretProvider = { command: string[]; ttlSeconds: number }
const fileSource = '~/.ultimate/secrets.json'
const providerSource = 'the secrets.command provider'
const providerTimeoutMs = 10000
const nameRule = 'Secret name must match ^[A-Z][A-Z0-9_]*$'
const valueRule = 'Secret value must be non-empty, at most 16 KiB, with no NUL or newline'
export const validName = (name: unknown): name is string =>
  typeof name === 'string' && /^[A-Z][A-Z0-9_]*$/.test(name)
const validValue = (value: unknown): value is string =>
  typeof value === 'string' &&
  !!value.length &&
  Buffer.byteLength(value) <= 16384 &&
  !/[\0\r\n]/.test(value)
export function validateName(name: unknown): asserts name is string {
  if (!validName(name)) throw new Error(nameRule)
}
export function validateValue(value: unknown): asserts value is string {
  if (!validValue(value)) throw new Error(valueRule)
}
function problem(name: string, value: unknown, source: string) {
  if (!validName(name))
    return `Secret ${JSON.stringify(name)} in ${source} is skipped: ${nameRule}. Remove it there and set it again in the Secrets panel (⌘K → Secrets) under a valid name.`
  if (!validValue(value))
    return `Secret ${name} in ${source} is skipped: ${valueRule}. Set it again in the Secrets panel (⌘K → Secrets).`
  return undefined
}
export async function secretProvider(userHome: string): Promise<SecretProvider | undefined> {
  const setting = (await readSettings(userSettingsPath(userHome))).secrets
  if (setting === undefined) return undefined
  const shape =
    'secrets in ~/.ultimate/settings.json must be {"command": ["/path/to/helper", ...], "ttlSeconds": 60}'
  if (!setting || typeof setting !== 'object' || Array.isArray(setting)) throw new Error(shape)
  const { command, ttlSeconds = 60 } = setting as { command?: unknown; ttlSeconds?: unknown }
  if (command === undefined) return undefined
  if (
    !Array.isArray(command) ||
    !command.length ||
    command.some((part) => typeof part !== 'string' || !part)
  )
    throw new Error(`${shape}: command is a non-empty array of strings`)
  if (typeof ttlSeconds !== 'number' || !(ttlSeconds >= 0))
    throw new Error(`${shape}: ttlSeconds is a number of seconds, 0 or more`)
  return { command: command as string[], ttlSeconds }
}
function runProvider(provider: SecretProvider, args: string[], input?: string) {
  const [program, ...rest] = provider.command
  const verb = args[0]
  return new Promise<string>((resolve, reject) => {
    const child = spawn(program, [...rest, ...args], { stdio: 'pipe' })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const cancel = deadline(providerTimeoutMs, () => {
      timedOut = true
      child.kill('SIGKILL')
    })
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
    child.on('error', (error) => {
      cancel()
      reject(new Error(`Secret provider ${verb} could not start ${program}: ${error.message}`))
    })
    child.on('close', (code) => {
      cancel()
      const message = stderr.trim().slice(0, 500)
      if (timedOut)
        reject(new Error(`Secret provider ${verb} timed out after ${providerTimeoutMs / 1000} s`))
      else if (code === 0) resolve(stdout)
      else
        reject(
          new Error(
            `Secret provider ${verb} exited ${code ?? 'on a signal'}${message ? `: ${message}` : ''}`,
          ),
        )
    })
    child.stdin.end(input ?? '')
  })
}
type Listing = { key: string; store: Promise<Store>; settledAt?: number }
const listings = new Map<string, Listing>()
async function listProvider(provider: SecretProvider): Promise<Store> {
  const store: Store = { secrets: {}, invalid: {}, file: {}, source: providerSource }
  let data: unknown
  try {
    const stdout = await runProvider(provider, ['list'])
    try {
      data = JSON.parse(stdout)
    } catch {
      throw new Error('Secret provider list printed invalid JSON; it must print {"NAME": "value"}')
    }
    if (!data || typeof data !== 'object' || Array.isArray(data))
      throw new Error('Secret provider list must print a JSON object {"NAME": "value"}')
  } catch (error) {
    return { ...store, failure: (error as Error).message }
  }
  for (const [name, value] of Object.entries(data)) {
    const found = problem(name, value, providerSource)
    if (found) store.invalid[name] = found
    else store.secrets[name] = { value: value as string }
  }
  return store
}
function providerStore(userHome: string, provider: SecretProvider) {
  const key = JSON.stringify(provider.command)
  const cached = listings.get(userHome)
  if (
    cached?.key === key &&
    (cached.settledAt === undefined || Date.now() - cached.settledAt < provider.ttlSeconds * 1000)
  )
    return cached.store
  const listing: Listing = {
    key,
    store: listProvider(provider).then((store) => {
      listing.settledAt = Date.now()
      return store
    }),
  }
  listings.set(userHome, listing)
  return listing.store
}
export async function writeToProvider(
  userHome: string,
  provider: SecretProvider,
  name: string,
  value?: string,
) {
  validateName(name)
  if (value !== undefined) validateValue(value)
  try {
    await runProvider(provider, value === undefined ? ['delete', name] : ['set', name], value)
  } finally {
    listings.delete(userHome)
  }
  return { name, set: value !== undefined }
}
export async function readStore(userHome: string): Promise<Store> {
  const provider = await secretProvider(userHome)
  if (provider) return providerStore(userHome, provider)
  const path = join(userHome, '.ultimate/secrets.json')
  let file
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (error) {
    if (isMissing(error)) return { secrets: {}, invalid: {}, file: {}, source: fileSource }
    throw new Error('Cannot open secret store', { cause: error })
  }
  try {
    if ((await file.stat()).mode & 0o077)
      throw new Error('Secret store permissions are unsafe. Run chmod 600 ~/.ultimate/secrets.json')
    let data: { secrets?: unknown }
    try {
      data = JSON.parse(await file.readFile('utf8'))
    } catch (error) {
      throw new Error('Invalid secret store JSON; repair ~/.ultimate/secrets.json or remove it', {
        cause: error,
      })
    }
    if (!data?.secrets || typeof data.secrets !== 'object' || Array.isArray(data.secrets))
      throw new Error(
        'Invalid secret store: it has no "secrets" object; repair ~/.ultimate/secrets.json or remove it',
      )
    const store: Store = {
      secrets: {},
      invalid: {},
      file: data.secrets as Record<string, unknown>,
      source: fileSource,
    }
    for (const [name, item] of Object.entries(store.file)) {
      const found = problem(name, (item as { value?: unknown } | null)?.value, fileSource)
      if (found) store.invalid[name] = found
      else {
        const { value, updatedAt } = item as Secret
        store.secrets[name] = { value, ...(typeof updatedAt === 'string' ? { updatedAt } : {}) }
      }
    }
    return store
  } finally {
    await file.close()
  }
}
const lookup = (store: Store, name: string) => {
  if (store.invalid[name]) throw new Error(store.invalid[name])
  return store.secrets[name]?.value
}
export async function readSecret(userHome: string, name: string): Promise<string | undefined> {
  validateName(name)
  return lookup(await readStore(userHome), name)
}
export async function secretMetadata(userHome: string) {
  const store = await readStore(userHome)
  if (store.failure) throw new Error(store.failure)
  return Object.entries(store.secrets).map(([name, item]) => ({
    name,
    set: true,
    updatedAt: item.updatedAt,
  }))
}
export function secretsAuthContext(userHome: string): AuthContext {
  const ambient = defaultProviderAuthContext()
  return {
    ...ambient,
    env: async (name) => {
      const ambientValue = await ambient.env(name)
      if (ambientValue !== undefined) return ambientValue
      const store = await readStore(userHome).catch(meansNone)
      return store && lookup(store, name)
    },
  }
}
