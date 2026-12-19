#!/usr/bin/env node
// Copies your skills into template/skills/, so the sandbox image puts them in ~/.claude/skills and the
// bot has the same skills as your own machine. `npm run template:build` runs this first.
//
//   npm run skills:sync                     # reads skills.local.json
//   npm run skills:sync -- --config <file>
//
// skills.local.json (git-ignored, so private skills never land in this repo) is a list of sources:
//   [{ "repo": "your-org/your-skills", "path": "my-skill" },   // cloned with your own git login
//    { "dir": "~/.claude/skills/other-skill" },                // a folder on this machine
//    { "repo": "your-org/one-skill", "name": "one-skill" }]   // a repo whose root is the skill
// Each source is one skill folder holding a SKILL.md; it is copied to template/skills/<folder name>,
// or to template/skills/<name> when "name" is set. A skill at a repo's root needs "name".
// Symlinks are refused (the image would get a link to a path on this machine), and .env* files and
// other local junk are left out.
// No config file: nothing is copied and the image gets no skills.

import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const REPO_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
const SKIP = new Set(['.git', 'node_modules', '.DS_Store', '.installed'])
const skipped = (name) => SKIP.has(name) || name.startsWith('.env')
const inside = (p, root) => p === root || p.startsWith(root + sep)

export function syncSkills({ config, out, clone = gitClone, log = console.log }) {
  rmSync(out, { recursive: true, force: true })
  // Always leave the folder with one file in it: the Dockerfile's COPY needs it to exist.
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, '.keep'), '')
  if (!existsSync(config)) {
    log(`No ${basename(config)}: the image gets no skills.`)
    return []
  }
  const list = JSON.parse(readFileSync(config, 'utf8'))
  if (!Array.isArray(list)) throw new Error(`${config} must hold a JSON list`)
  const names = []
  const temps = []
  try {
    for (const src of list) {
      let from
      if (src?.repo) {
        if (!REPO_RE.test(src.repo)) throw new Error(`bad repo "${src.repo}", expected owner/name`)
        const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'skills-')))
        temps.push(tmp)
        clone(src.repo, tmp)
        from = resolve(tmp, src.path ?? '.')
        if (!inside(from, tmp)) throw new Error(`path "${src.path}" leaves the repo`)
        if (existsSync(from) && !inside(realpathSync(from), tmp)) throw new Error(`path "${src.path}" leaves the repo through a symlink`)
      } else if (src?.dir) {
        from = resolve(src.dir.replace(/^~(?=\/|$)/, homedir()))
      } else {
        throw new Error('each source needs "repo" or "dir"')
      }
      const label = `${src.repo ?? src.dir}${src.path ? '/' + src.path : ''}`
      if (existsSync(from) && lstatSync(from).isSymbolicLink()) throw new Error(`${label} is a symlink; list the real folder`)
      if (!existsSync(join(from, 'SKILL.md'))) throw new Error(`${label} has no SKILL.md`)
      // A skill at a repo's root would be named after the temporary clone folder: require "name".
      if (src.repo && from === temps.at(-1) && !src.name) throw new Error(`${label} is the repo's root; set "name" (lowercase letters, digits, dashes)`)
      const name = src.name ?? basename(from)
      if (!NAME_RE.test(name)) throw new Error(`bad skill name "${name}"; set "name" (lowercase letters, digits, dashes)`)
      if (names.includes(name)) throw new Error(`two skills named "${name}"`)
      names.push(name) // before copying, so a failed copy is cleaned up below
      cpSync(from, join(out, name), {
        recursive: true,
        filter: (p) => {
          if (skipped(basename(p))) return false
          if (lstatSync(p).isSymbolicLink()) throw new Error(`${label} holds a symlink (${p.slice(from.length + 1)}); the image would get a dead link`)
          return true
        },
      })
      log(`  ${name}`)
    }
  } catch (e) {
    for (const n of names) rmSync(join(out, n), { recursive: true, force: true })
    throw e
  } finally {
    for (const t of temps) rmSync(t, { recursive: true, force: true })
  }
  return names
}

function gitClone(repo, into) {
  execFileSync('git', ['clone', '--depth', '1', '-q', `https://github.com/${repo}.git`, into], { stdio: ['ignore', 'ignore', 'inherit'] })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--config')
  const config = i > 0 ? resolve(process.argv[i + 1]) : join(ROOT, 'skills.local.json')
  try {
    const names = syncSkills({ config, out: join(ROOT, 'template', 'skills') })
    if (names.length) console.log(`Copied ${names.length} skill(s) into template/skills/.`)
  } catch (e) {
    console.error(`Skills: ${e.message}`)
    process.exit(1)
  }
}
