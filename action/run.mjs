import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runAction } from './lib.mjs'

const isMain =
  Boolean(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))

if (isMain) {
  const result = await runAction()
  process.exitCode = result.exitCode
}
