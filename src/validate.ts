import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Ajv } from 'ajv'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { checkDrift, type DriftReport } from './manifest.js'
import { loadConfig } from './config.js'

const SCHEMA_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'schemas')

// Which generated files are schema-checked, by which vendored schema, and
// under which JSON Schema dialect. .codex-plugin/plugin.json is deliberately
// NOT schema-validated: SchemaStore's codex schema (checked 2026-08-11) is
// closed, omits the load-bearing hooks:{} field, and requires portal
// interface metadata — it rejects known-good manifests (including
// superpowers' own). Emission correctness is pinned by exact-content tests
// in tests/adapters/codex.test.ts.
const SCHEMA_TARGETS: Array<{ file: string; schema: string; dialect: 'draft7' | '2020' }> = [
  { file: '.claude-plugin/plugin.json', schema: 'claude-code-plugin-manifest.json', dialect: 'draft7' },
  { file: 'plugin.json', schema: 'agent-plugins-plugin.schema.json', dialect: '2020' },
  { file: 'mcp.json', schema: 'agent-plugins-mcp.schema.json', dialect: '2020' },
]

export interface SchemaDiagnostic {
  file: string
  message: string
}

export interface ValidateResult {
  drift: DriftReport
  schemaErrors: string[]
  schemaDiagnostics: SchemaDiagnostic[]
  ok: boolean
}

export function validate(root: string): ValidateResult {
  // validate is the documented CI gate; a config `generate` refuses to load
  // must fail validate too, not report a false-clean result (issue #10).
  // Loading first — before drift/schema — means a config error always
  // outranks them: it throws before either is computed.
  loadConfig(root)
  const drift = checkDrift(root)
  const ajv = new Ajv({ strict: false, allErrors: true, logger: false })
  const ajv2020 = new Ajv2020({ strict: false, allErrors: true, logger: false })
  const schemaDiagnostics: SchemaDiagnostic[] = []
  for (const target of SCHEMA_TARGETS) {
    const filePath = join(root, target.file)
    if (!existsSync(filePath)) continue
    const schema = JSON.parse(readFileSync(join(SCHEMA_DIR, target.schema), 'utf8'))
    const check = (target.dialect === '2020' ? ajv2020 : ajv).compile(schema)
    let data: unknown
    try {
      data = JSON.parse(readFileSync(filePath, 'utf8'))
    } catch (e) {
      schemaDiagnostics.push({
        file: target.file,
        message: `${target.file}: ${e instanceof Error ? e.message : String(e)}`,
      })
      continue
    }
    if (!check(data)) {
      for (const err of check.errors ?? []) {
        schemaDiagnostics.push({
          file: target.file,
          message: `${target.file}${err.instancePath}: ${err.message}`,
        })
      }
    }
  }
  const schemaErrors = schemaDiagnostics.map((d) => d.message)
  return { drift, schemaErrors, schemaDiagnostics, ok: drift.clean && schemaErrors.length === 0 }
}
