/**
 * Packaged-artifact smoke test.
 *
 * The checkout tests can all pass while the published tarball is broken: a `files` entry can forget
 * `lib/engine.js`, an `exports` pattern can stop resolving `locale/ui/<lang>.json`, or the classic
 * `client.js` can stay behind an `src/client/*.js` change. This test packs the real tarball, checks
 * the allowlist in both directions, installs it into an isolated directory with
 * `--ignore-scripts --offline` (the package has no runtime dependencies, so no registry is needed),
 * and boots the *installed* package through its published specifiers:
 *   - `dsh-cleanup` exports `name`/`inject`/`apply` and registers all routes;
 *   - `cordis.patch.yml`, `icon` and every `locale/*.json` subpath resolve and are usable;
 *   - each locale metadata `detail` document is present in the tarball;
 *   - `locale/ui/en.json` and `zh.json` are full dictionaries;
 *   - `client.js` registers with `window.__ModuleLoader__` and requires only `react`.
 *
 * The packed and installed trees must also be byte-for-byte the same set of files. Everything is
 * created under a throw-away mkdtemp root and removed afterwards.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCallback } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const execFile = promisify(execFileCallback)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const IS_WINDOWS = process.platform === 'win32'

test('package metadata keeps 0.7.1 and supports DSH 0.3.0 through 0.4.x', async () => {
  const manifest = JSON.parse(await fsp.readFile(path.join(ROOT, 'package.json'), 'utf8'))
  assert.equal(manifest.version, '0.7.1', 'the patch release bumps the version for the CI fixes')
  assert.equal(
    manifest.engines.dsh,
    '>=0.3.0-rc.1 <0.5.0',
    '0.3.0-rc.1 through 0.3.0 use the cwd sweep and the old write probe; 0.4.x adds environments and reserveDeletion',
  )
  const lock = JSON.parse(await fsp.readFile(path.join(ROOT, 'package-lock.json'), 'utf8'))
  assert.equal(lock.packages[''].version, manifest.version)
  assert.equal(lock.packages[''].engines.dsh, manifest.engines.dsh, 'the lockfile mirrors the engine range')
})

/**
 * Locate the npm CLI without assuming a shell. Prefer the npm that launched `npm test`, then the
 * npm bundled next to the running node (the layout of the official Windows installer and
 * actions/setup-node). Only a direct `node --test` run on Windows needs the `.cmd` shell fallback.
 * @returns {{ command: string, prefix: string[], shell?: boolean }}
 */
function npmInvocation() {
  const fromEnv = process.env.npm_execpath
  if (typeof fromEnv === 'string' && fromEnv !== '' && /\.[cm]?js$/u.test(fromEnv)) {
    return { command: process.execPath, prefix: [fromEnv] }
  }
  const bundled = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  if (existsSync(bundled)) return { command: process.execPath, prefix: [bundled] }
  return { command: IS_WINDOWS ? 'npm.cmd' : 'npm', prefix: [], shell: IS_WINDOWS }
}

/**
 * Run npm through the located CLI.
 * @param {string[]} args - npm CLI arguments.
 * @param {import('node:child_process').ExecFileOptions} options - execFile options.
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
async function runNpm(args, options) {
  const npm = npmInvocation()
  return await execFile(npm.command, [...npm.prefix, ...args], { ...options, shell: npm.shell ?? false })
}

/**
 * Recursively list regular files below `root` as sorted posix-style relative paths.
 * @param {string} root - absolute directory.
 * @param {string} [base] - root used to build relative paths.
 * @returns {Promise<string[]>}
 */
async function listFiles(root, base = root) {
  const files = []
  for (const entry of await fsp.readdir(root, { withFileTypes: true })) {
    const absolute = path.join(root, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await listFiles(absolute, base)))
      continue
    }
    if (entry.isFile()) files.push(path.relative(base, absolute).split(path.sep).join('/'))
  }
  return files.sort()
}

/**
 * npm's `files` entries support `*` as a single path segment; expand one against a packed file list.
 * @param {string} pattern - `package.json#files` entry.
 * @param {string} file - posix-style path relative to the package root.
 * @returns {boolean}
 */
function matchesPattern(pattern, file) {
  if (!pattern.includes('*')) return pattern === file
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, '\\$&'))
    .join('[^/]*')
  return new RegExp(`^${source}$`, 'u').test(file)
}

test('the packed tarball installs into an isolated directory and its entry, patch and locale resources work', { timeout: 180_000 }, async () => {
  const tempRoot = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-cleanup-pack-')))
  try {
    const packDir = path.join(tempRoot, 'pack')
    const consumer = path.join(tempRoot, 'consumer')
    await fsp.mkdir(packDir)
    await fsp.mkdir(consumer)

    const packed = JSON.parse((await runNpm(['pack', '--json', '--pack-destination', packDir], {
      cwd: ROOT,
      timeout: 120_000,
    })).stdout)
    assert.ok(Array.isArray(packed) && packed.length === 1, 'npm pack reports exactly one tarball')
    const tarball = path.join(packDir, packed[0].filename)
    await fsp.access(tarball)

    // The tarball must contain exactly what package.json says, no more and no less.
    const manifest = JSON.parse(await fsp.readFile(path.join(ROOT, 'package.json'), 'utf8'))
    assert.equal(manifest.dependencies, undefined, 'the plugin has zero runtime dependencies')
    assert.equal(manifest.optionalDependencies, undefined)
    const shipped = packed[0].files.map((file) => file.path).sort()
    const allowed = new Set(['package.json'])
    for (const pattern of manifest.files) {
      const matched = shipped.filter((file) => matchesPattern(pattern, file))
      assert.ok(matched.length > 0, `package.json files entry "${pattern}" matches nothing in the tarball`)
      for (const file of matched) allowed.add(file)
    }
    assert.deepEqual(
      shipped.filter((file) => !allowed.has(file)),
      [],
      'the tarball must not ship files outside package.json "files"',
    )
    for (const required of [
      'index.js',
      'client.js',
      'cordis.patch.yml',
      'icon.svg',
      'lib/engine.js',
      'lib/paths.js',
      'locale/en.json',
      'locale/zh.json',
      'locale/ui/en.json',
      'locale/ui/zh.json',
      'docs/DETAIL.md',
      'docs/DETAIL.en.md',
      'docs/FAQ.md',
      'src/client/00-prelude.js',
    ]) {
      assert.ok(shipped.includes(required), `the tarball is missing ${required}`)
    }

    await fsp.writeFile(
      path.join(consumer, 'package.json'),
      JSON.stringify({ name: 'dsh-cleanup-pack-smoke', private: true, type: 'module' }, null, 2) + '\n',
    )
    await runNpm(['install', tarball, '--ignore-scripts', '--offline', '--no-audit', '--no-fund', '--no-save'], {
      cwd: consumer,
      timeout: 120_000,
      env: { ...process.env, npm_config_cache: path.join(tempRoot, 'npm-cache') },
    })

    const installed = path.join(consumer, 'node_modules', 'dsh-cleanup')
    assert.deepEqual(await listFiles(installed), shipped, 'the installed package contains exactly the packed files')

    // Execute the fixture in the consumer's module graph so `dsh-cleanup` resolves through the
    // installed package's exports, not through this checkout's self-reference.
    const verifyScript = path.join(consumer, 'verify.mjs')
    await fsp.copyFile(path.join(ROOT, 'test', 'pack-consumer.fixture.mjs'), verifyScript)
    const runtimeRoot = path.join(tempRoot, 'runtime')
    const verify = await execFile(process.execPath, [verifyScript, runtimeRoot], {
      cwd: consumer,
      timeout: 60_000,
      env: { ...process.env, DSH_HOME: path.join(runtimeRoot, 'home') },
    })
    const summary = JSON.parse(verify.stdout.trim().split('\n').pop())
    assert.equal(summary.routes, 17)
    assert.equal(summary.metaLocales, 8)
    assert.equal(summary.uiLocales, 2)
  } finally {
    await fsp.rm(tempRoot, { recursive: true, force: true })
  }
})
