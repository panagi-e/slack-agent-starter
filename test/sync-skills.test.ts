// The sandbox image gets the owner's skills from skills.local.json (scripts/sync-skills.mjs), and the
// private ones never enter git.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
// @ts-expect-error: plain .mjs script without types
import { syncSkills } from '../scripts/sync-skills.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const quiet = () => {}

function skill(dir: string, name: string) {
  mkdirSync(join(dir, name, 'node_modules'), { recursive: true })
  writeFileSync(join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: test\n---\n`)
  writeFileSync(join(dir, name, 'node_modules', 'junk.js'), '')
  return join(dir, name)
}

test('copies a local folder and a cloned repo path, without node_modules', () => {
  const t = mkdtempSync(join(tmpdir(), 'sync-'))
  const local = skill(t, 'alpha')
  const config = join(t, 'skills.json')
  writeFileSync(config, JSON.stringify([{ dir: local }, { repo: 'some-org/some-skills', path: 'beta' }]))
  const cloned: string[] = []
  const clone = (repo: string, into: string) => { cloned.push(repo); skill(into, 'beta') }
  const out = join(t, 'out')
  assert.deepEqual(syncSkills({ config, out, clone, log: quiet }), ['alpha', 'beta'])
  assert.deepEqual(cloned, ['some-org/some-skills'])
  assert.ok(existsSync(join(out, 'beta', 'SKILL.md')))
  assert.ok(!existsSync(join(out, 'alpha', 'node_modules')))
  assert.ok(existsSync(join(out, '.keep')))
})

test('no config: an empty folder the Dockerfile can still COPY, and old skills are gone', () => {
  const t = mkdtempSync(join(tmpdir(), 'sync-'))
  const out = join(t, 'out')
  skill(out, 'stale')
  assert.deepEqual(syncSkills({ config: join(t, 'missing.json'), out, log: quiet }), [])
  assert.deepEqual(readdirSync(out), ['.keep'])
})

test('refuses bad sources', () => {
  const t = mkdtempSync(join(tmpdir(), 'sync-'))
  const out = join(t, 'out')
  const run = (list: unknown) => {
    const config = join(t, 'c.json')
    writeFileSync(config, JSON.stringify(list))
    return () => syncSkills({ config, out, clone: (_r: string, into: string) => skill(into, 'x'), log: quiet })
  }
  assert.throws(run([{ repo: 'not a repo' }]), /bad repo/)
  assert.throws(run([{ repo: 'a/b', path: '../../etc' }]), /leaves the repo/)
  assert.throws(run([{ dir: t }]), /no SKILL\.md/)
  assert.throws(run([{}]), /"repo" or "dir"/)
  assert.throws(run([{ repo: 'a/b', path: 'x' }, { repo: 'c/d', path: 'x' }]), /two skills named/)
})

test('private skill lists and copied skills are kept out of git, and the image installs them', () => {
  const ignore = readFileSync(join(ROOT, '.gitignore'), 'utf8')
  assert.match(ignore, /^skills\.local\.json$/m)
  assert.match(ignore, /^template\/skills\/$/m)
  const dockerfile = readFileSync(join(ROOT, 'template', 'Dockerfile'), 'utf8')
  assert.match(dockerfile, /COPY --chown=user:user skills \/home\/user\/\.claude\/skills/)
  assert.match(readFileSync(join(ROOT, 'scripts', 'build-template.ts'), 'utf8'), /syncSkills\(/)
})
