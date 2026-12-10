import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runAction } from './lib.mjs'

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = (await runAction()).exitCode
}
