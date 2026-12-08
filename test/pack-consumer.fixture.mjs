/**
 * Consumer-side verification for `test/package.test.mjs`.
 *
 * This file is NOT a test: it is copied next to an isolated `npm install` of the packed tarball and
 * executed there, so every specifier below resolves through the installed package's `exports` map
 * exactly as a real DSH profile would. It asserts and writes one JSON summary line on success.
 */
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
import * as host from 'dsh-cleanup'

const require = createRequire(import.meta.url)
const runtimeRoot = process.argv[2]
const packageRoot = path.dirname(require.resolve('dsh-cleanup/package.json'))

const manifest = require('dsh-cleanup/package.json')
assert.equal(manifest.name, 'dsh-cleanup')
assert.equal(manifest.dependencies, undefined, 'the published package must have zero runtime dependencies')
assert.equal(manifest.optionalDependencies, undefined)

// Patch file: the package-manager entry point that inserts the plugin row.
const patchPath = require.resolve('dsh-cleanup/cordis.patch.yml')
const patch = await fsp.readFile(patchPath, 'utf8')
assert.match(patch, /(?:^|\n)\s*- insert:/u)
assert.match(patch, /id:\s*dsh-cleanup/u)
assert.match(patch, /name:\s*'dsh-cleanup'/u)

// Icon export used by the plugin manager.
const iconPath = require.resolve('dsh-cleanup/icon')
assert.equal(path.extname(iconPath), '.svg')
assert.ok((await fsp.stat(iconPath)).size > 0, 'the icon is a non-empty SVG')

// Plugin-manager metadata plus every detail document it points at.
const languages = ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh']
for (const language of languages) {
  const file = require.resolve('dsh-cleanup/locale/' + language + '.json')
  const meta = JSON.parse(await fsp.readFile(file, 'utf8')).meta
  assert.ok(meta && meta.title && meta.description && meta.detail, 'locale ' + language + ' has complete metadata')
  const detail = path.join(packageRoot, meta.detail)
  assert.ok((await fsp.stat(detail)).isFile(), 'locale ' + language + ' detail exists: ' + meta.detail)
  assert.ok(detail.startsWith(packageRoot + path.sep), 'locale detail stays inside the package')
}

// Published UI dictionaries, including the nested `locale/*.json` export pattern.
for (const language of ['en', 'zh']) {
  const file = require.resolve('dsh-cleanup/locale/ui/' + language + '.json')
  const dictionary = JSON.parse(await fsp.readFile(file, 'utf8'))
  assert.ok(Object.keys(dictionary).length > 100, 'locale/ui/' + language + '.json is a full dictionary')
  assert.equal(typeof dictionary['page.title'], 'string', 'locale/ui/' + language + '.json has the page title')
}

// The client half is a classic browser script that may only require `react`.
const clientPath = require.resolve('dsh-cleanup/client')
const client = await fsp.readFile(clientPath, 'utf8')
assert.match(client, /window\.__ModuleLoader__\.load\(/u)
assert.match(client, /id:\s*'dsh-cleanup'/u)
const required = [...client.matchAll(/require\(\s*(['"])([^'"]+)\1\s*\)/gu)].map((match) => match[2])
assert.ok(required.length > 0, 'the client registers through the module loader')
assert.deepEqual([...new Set(required)].sort(), ['react'], 'the client only requires react')

// Boot the installed Host entry: exports, the 16 routes and the lifecycle disposer.
const routes = []
const ctx = {
  connection: {
    fetch: {
      register(options) {
        routes.push({ path: options.path, methods: options.methods })
        return () => {}
      },
    },
  },
  workspaceRegistry: { list: () => [], get: () => undefined, delete: async () => {} },
  sessionPersistence: { list: () => [], get: () => undefined },
  effect(execute) {
    return execute()
  },
  get: () => undefined,
  dshHomePath: () => path.join(runtimeRoot, 'home'),
  logger: { info() {} },
}
assert.equal(host.name, 'dsh-cleanup')
assert.deepEqual(host.inject, ['connection', 'workspaceRegistry', 'sessionPersistence'])
assert.equal(typeof host.apply, 'function')
assert.equal(typeof host.resolveHostHome, 'function')
assert.equal(host.resolveHostHome(ctx), path.join(runtimeRoot, 'home'))
const dispose = host.apply(ctx, {
  deferredFile: path.join(runtimeRoot, 'home', 'cleanup', 'deferred.json'),
  settingsFile: path.join(runtimeRoot, 'home', 'cleanup', 'settings.json'),
})
await new Promise((resolve) => setTimeout(resolve, 50))
assert.equal(routes.length, 16, 'the installed plugin registers all 16 cleanup routes')
assert.ok(routes.every((route) => route.methods.includes('POST')), 'every route is a POST')
assert.equal(routes[0].path, '/api/cleanup.inventory')
await dispose()

process.stdout.write(JSON.stringify({ routes: routes.length, metaLocales: languages.length, uiLocales: 2 }) + '\n')
