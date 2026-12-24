import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'

const [state, verb, name] = process.argv.slice(2)
const read = () => JSON.parse(readFileSync(state, 'utf8'))
const data = read()
appendFileSync(`${state}.calls`, `${verb}\n`)
if (data.mode === 'fail') {
  process.stderr.write('vault is locked\n')
  process.exit(3)
}
if (data.mode === 'hang') setInterval(() => {}, 1000)
else if (verb === 'list')
  process.stdout.write(data.mode === 'bad-json' ? 'not json' : JSON.stringify(data.secrets))
else if (verb === 'set') {
  const value = readFileSync(0, 'utf8').replace(/\n$/, '')
  writeFileSync(state, JSON.stringify({ ...data, secrets: { ...data.secrets, [name]: value } }))
} else if (verb === 'delete') {
  delete data.secrets[name]
  writeFileSync(state, JSON.stringify(data))
}
