import { validate, type ValidateResult } from './validate.js'
import { bumpCheck, type CheckResult } from './bump.js'
import { checkGenerate, type CheckGenerateResult } from './generate.js'

export interface FullCheckResult {
  ok: boolean
  exitCode: 0 | 2 | 3
  validate: ValidateResult
  bump: CheckResult
  generate: CheckGenerateResult
}

export function runCheck(root: string): FullCheckResult {
  const v = validate(root)
  const b = bumpCheck(root)
  const g = checkGenerate(root)
  const hasDriftOrStale = !v.drift.clean || b.drift || !g.fresh
  const exitCode: 0 | 2 | 3 = hasDriftOrStale ? 3 : v.schemaErrors.length > 0 ? 2 : 0
  return {
    ok: exitCode === 0,
    exitCode,
    validate: v,
    bump: b,
    generate: g,
  }
}
