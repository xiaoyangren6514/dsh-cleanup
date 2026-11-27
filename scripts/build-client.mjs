#!/usr/bin/env node
/**
 * Build client.js from src/client/*.js.
 *
 * DSH loads the dynamic client as ONE classic script (`window.__ModuleLoader__.load`) that may only
 * `require('react')`, so the published artifact stays a single file. The sources are ordered
 * fragments of that one factory body (`NN-area.js`); this script concatenates them in file-name
 * order with no transformation, so the output is byte-for-byte the joined sources. No runtime or
 * build dependencies.
 *
 * Usage:
 *   node scripts/build-client.mjs          write client.js
 *   node scripts/build-client.mjs --check  exit 1 when client.js differs from the sources
 *
 * @module dsh-cleanup/scripts/build-client
 */
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC = path.join(ROOT, 'src', 'client')
const OUT = path.join(ROOT, 'client.js')

/** @returns {string} the concatenated client source. */
export function buildClientSource() {
  const files = readdirSync(SRC)
    .filter((name) => /^\d{2}-[a-z0-9-]+\.js$/.test(name))
    .sort()
  if (files.length === 0) throw new Error('src/client has no NN-*.js fragments')
  return files.map((name) => readFileSync(path.join(SRC, name), 'utf8')).join('')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const built = buildClientSource()
  if (process.argv.includes('--check')) {
    const current = existsSync(OUT) ? readFileSync(OUT, 'utf8') : ''
    if (current !== built) {
      process.stderr.write('dsh-cleanup: client.js is stale vs src/client/*; run `npm run build`\n')
      process.exit(1)
    }
    process.stdout.write('client.js is up to date with src/client\n')
  } else {
    writeFileSync(OUT, built)
    process.stdout.write('client.js built from src/client\n')
  }
}
