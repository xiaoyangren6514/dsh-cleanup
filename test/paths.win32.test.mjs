/**
 * Windows path semantics for lib/paths.js, exercised on any host through the
 * `__setPathFlavourForTest({ path: path.win32, win32: true })` seam. Nothing here touches a real
 * Windows file system: the paths do not exist, so canonicalization falls back to lexical spellings.
 * The CI Windows job runs the same suite on a real NTFS volume (see .github/workflows/test.yml).
 */
import { test, after, before } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {
  __setPathFlavourForTest,
  classifyTargetPath,
  isInside,
  lastSegment,
  pathDepth,
  samePath,
  validateStateRoot,
  setDshHomeProvider,
} from '../lib/paths.js'

const HOME = 'C:\\Users\\fly\\.dsh'

before(() => {
  __setPathFlavourForTest({ path: path.win32, win32: true })
  setDshHomeProvider(() => HOME)
})
after(() => {
  __setPathFlavourForTest()
  setDshHomeProvider(undefined)
})

test('win32: comparison is case-insensitive and separator-agnostic', () => {
  assert.equal(samePath('C:\\Work\\Proj', 'c:/work/proj'), true)
  assert.equal(samePath('C:\\Work\\Proj\\', 'C:\\work\\proj'), true)
  assert.equal(samePath('C:\\Work\\Proj', 'D:\\Work\\Proj'), false)
})

test('win32: containment across drives and case', () => {
  assert.equal(isInside('C:\\Work', 'c:\\WORK\\a\\b'), true)
  assert.equal(isInside('C:\\Work', 'C:\\Workshop'), false)
  assert.equal(isInside('C:\\Work', 'D:\\Work\\a'), false)
  // A directory literally named `..cache` is inside `C:\Work`; only a `..` segment is a parent.
  assert.equal(isInside('C:\\Work', 'c:\\work\\..cache'), true)
  assert.equal(isInside('C:\\Work', 'C:\\Work\\..'), false)
})

test('win32: UNC paths keep their share as root', () => {
  assert.equal(isInside('\\\\server\\share', '\\\\SERVER\\Share\\dir'), true)
  assert.equal(isInside('\\\\server\\share', '\\\\server\\other\\dir'), false)
  assert.ok(pathDepth('\\\\server\\share\\') < pathDepth('\\\\server\\share\\a\\b'))
})

test('win32: lastSegment handles both separators', () => {
  assert.equal(lastSegment('C:\\Work\\Proj\\'), 'Proj')
  assert.equal(lastSegment('C:/Work/Proj'), 'Proj')
})

test('win32: drive roots and protected roots are refused as targets', () => {
  for (const target of ['C:\\', 'D:\\', 'c:\\windows', 'C:\\Program Files', 'C:\\Users']) {
    const verdict = classifyTargetPath(target)
    assert.equal(verdict.ok, false, target)
  }
  assert.equal(classifyTargetPath('relative\\dir').ok, false)
  assert.equal(classifyTargetPath('D:\\code\\project-a').ok, true)
})

test('win32: validateStateRoot refuses roots, DSH home and workspaces; accepts inside home', () => {
  assert.equal(validateStateRoot('C:\\').ok, false)
  assert.equal(validateStateRoot('D:\\trash').ok, false, 'top-level directory')
  assert.equal(validateStateRoot('C:\\Users\\fly').ok, false, 'contains DSH home')
  assert.equal(validateStateRoot('c:\\users\\FLY\\.DSH').ok, false, 'DSH home, other case')
  assert.equal(validateStateRoot('D:\\code\\proj\\trash', { workspaces: ['d:\\CODE\\proj'] }).ok, false)
  assert.equal(validateStateRoot('D:\\code', { workspaces: ['D:\\code\\proj'] }).ok, false)
  assert.equal(validateStateRoot('relative').ok, false)
  assert.equal(validateStateRoot('C:\\Users\\fly\\.dsh\\trash\\dsh-cleanup').ok, true)
  assert.equal(validateStateRoot('E:\\cleanup\\trash', { workspaces: ['D:\\code\\proj'] }).ok, true)
})
