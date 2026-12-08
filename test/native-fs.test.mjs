/**
 * Native file-system verification for the platform the suite actually runs on.
 *
 * `paths.win32.test.mjs` injects Windows path semantics into a posix process and the engine tests
 * fake permission failures, so neither proves that the OS primitives the plugin relies on behave as
 * assumed on a real NTFS/APFS volume. This file touches only throw-away directories under
 * `os.tmpdir()` and checks the native behaviour CI's macOS and Windows jobs need:
 *   - canonicalization resolves the volume's real spelling instead of trusting the input;
 *   - a directory link in an intermediate component is resolved, while a final-component link is
 *     refused (the engine must delete the link, never follow it);
 *   - recursive removal of a directory containing a link removes the link, not its target;
 *   - a directory whose name has spaces and non-ASCII characters moves through a trash-shaped
 *     rename and back with its contents intact;
 *   - the volume/drive root is recognized and refused as a deletion target;
 *   - a case-only spelling reaches the same directory on a case-insensitive volume (always on
 *     Windows, and on the default macOS APFS volume).
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  PATH_CODES,
  canonicalizeDirectory,
  classifyTargetPath,
  isInside,
  pathDepth,
  samePath,
} from '../lib/paths.js'

/** Per-file throw-away root, canonicalized so macOS' `/var` -> `/private/var` is already applied. */
let TMP
let sequence = 0

before(async () => {
  TMP = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-cleanup-native-')))
})

after(async () => {
  await fsp.rm(TMP, { recursive: true, force: true })
})

/**
 * Create a unique directory below the per-file temp root.
 * @param {string} label - readable suffix.
 * @returns {Promise<string>} absolute directory path.
 */
async function caseDir(label) {
  const dir = path.join(TMP, `${++sequence}-${label}`)
  await fsp.mkdir(dir, { recursive: true })
  return dir
}

/**
 * Create a directory link with the least-privilege API of the host: a Windows junction needs no
 * elevation, a POSIX symlink is a normal user operation.
 * @param {string} target - existing directory to link to.
 * @param {string} link - path of the link to create.
 * @returns {Promise<void>}
 */
async function linkDirectory(target, link) {
  await fsp.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir')
}

/**
 * @param {string} target - path to test.
 * @returns {Promise<boolean>} whether the path exists (without following a final link).
 */
async function exists(target) {
  try {
    await fsp.lstat(target)
    return true
  } catch {
    return false
  }
}

test('native: canonicalization returns the real spelling of an existing directory', async () => {
  const dir = await caseDir('canonical')
  const expected = await fsp.realpath(dir)
  const result = await canonicalizeDirectory(dir)
  assert.equal(result.ok, true)
  assert.equal(result.path, expected)
  assert.equal(samePath(result.path, expected), true)
})

test('native: an intermediate directory link is resolved, a final-component link is refused', async () => {
  const parent = await caseDir('link-parent')
  const child = path.join(parent, 'child with space')
  await fsp.mkdir(child)
  await fsp.writeFile(path.join(child, 'keep.txt'), 'keep\n')

  const alias = path.join(TMP, `${++sequence}-alias-parent`)
  await linkDirectory(parent, alias)

  // The link is an intermediate segment here, so lstat() only sees `child` (a real directory) and
  // realpath() must resolve the alias. This is what a canonical profile/workspace path relies on.
  const viaAlias = await canonicalizeDirectory(path.join(alias, 'child with space'))
  assert.equal(viaAlias.ok, true)
  assert.equal(viaAlias.path, await fsp.realpath(child))
  assert.equal(isInside(await fsp.realpath(parent), viaAlias.path), true)

  // As the final component the link itself is refused; the engine deletes the target explicitly or
  // not at all, and the link target is untouched.
  const direct = await canonicalizeDirectory(alias)
  assert.equal(direct.ok, false)
  assert.equal(direct.code, PATH_CODES.SYMLINK)
  assert.equal(await fsp.readFile(path.join(child, 'keep.txt'), 'utf8'), 'keep\n')
})

test('native: recursive removal deletes the link, never the directory it points at', async () => {
  const victim = await caseDir('victim')
  await fsp.writeFile(path.join(victim, 'keep.txt'), 'keep\n')
  const container = await caseDir('container')
  await linkDirectory(victim, path.join(container, 'link to victim'))

  await fsp.rm(container, { recursive: true, force: true })
  assert.equal(await fsp.readFile(path.join(victim, 'keep.txt'), 'utf8'), 'keep\n')
  assert.equal(await exists(container), false)
})

test('native: a unicode directory survives a rename into and back out of a trash entry', async () => {
  const root = await caseDir('move')
  const source = path.join(root, '工作区 with spaces #1')
  await fsp.mkdir(path.join(source, 'nested 目录'), { recursive: true })
  await fsp.writeFile(path.join(source, 'nested 目录', 'notes 一.txt'), 'hello\n')

  const entry = path.join(root, 'trash', '20260101T000000Z-workspace-0001', 'payload')
  await fsp.mkdir(path.dirname(entry), { recursive: true })
  await fsp.rename(source, entry)
  assert.equal(await exists(source), false)
  assert.equal(await fsp.readFile(path.join(entry, 'nested 目录', 'notes 一.txt'), 'utf8'), 'hello\n')

  await fsp.rename(entry, source)
  assert.equal(await fsp.readFile(path.join(source, 'nested 目录', 'notes 一.txt'), 'utf8'), 'hello\n')
})

test('native: the volume root is recognized as a root and refused as a target', () => {
  const root = path.parse(TMP).root
  assert.equal(pathDepth(root), 0)
  const verdict = classifyTargetPath(root)
  assert.equal(verdict.ok, false)
  assert.ok(
    [PATH_CODES.SHALLOW, PATH_CODES.PROTECTED].includes(verdict.code),
    `unexpected refusal code for ${root}: ${verdict.code}`,
  )
  if (process.platform === 'win32') {
    assert.match(root, /^[A-Za-z]:\\$/u, 'a Windows temp path lives on a drive root')
    assert.equal(classifyTargetPath(root.toLowerCase()).ok, false, 'a lower-case drive spelling is the same root')
  } else {
    assert.equal(root, '/')
  }
})

test('native: a case-only spelling reaches the same directory on a case-insensitive volume', async (t) => {
  const dir = await caseDir('case')
  const toggled = dir.replace(/[A-Za-z]/gu, (character) => (
    character === character.toLowerCase() ? character.toUpperCase() : character.toLowerCase()
  ))
  let caseInsensitive = false
  try {
    caseInsensitive = (await fsp.stat(toggled)).isDirectory()
  } catch {
    caseInsensitive = false
  }
  if (!caseInsensitive) {
    // NTFS is always case-insensitive; a case-sensitive macOS/Linux checkout is a real capability
    // difference, so report the skip by volume instead of failing or skipping Windows.
    if (process.platform === 'win32') assert.fail('NTFS must resolve a case-only temp path spelling')
    t.skip('the temporary volume is case-sensitive')
    return
  }

  assert.equal(await fsp.realpath(toggled), await fsp.realpath(dir))
  const result = await canonicalizeDirectory(toggled)
  assert.equal(result.ok, true)
  assert.equal(result.path, await fsp.realpath(dir))
  if (process.platform === 'win32') {
    // The comparison primitive is platform-aware only for win32; this is the native proof that the
    // flag matches the volume's actual behaviour rather than a hard-coded assumption.
    assert.equal(samePath(dir, toggled), true)
  }
})

test('native: a fresh temp directory is a valid target, the temp root itself is not', async () => {
  const dir = await caseDir('target')
  assert.equal(classifyTargetPath(dir).ok, true)
  assert.equal(classifyTargetPath(os.tmpdir()).ok, false)
})
