#!/usr/bin/env node
// A Claude Code PreToolUse hook on Bash. It stops Claude driving the browser through `playwright cli`
// (or `playwright-cli`, `npx playwright cli`) directly, and stops `browse` commands a user could not
// do. So a change is checked the way a person would use it (course lesson 134). Plain Playwright
// scripts (`node shot.mjs`, the visualise skill) are not touched: this guards the checking tool, it
// is not a sandbox.
//
// Reads the hook's JSON on stdin. Exit 2 with a reason on stderr blocks the call; exit 0 allows it.

import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { refusal } from './browse.mjs'

// Only where a command starts (line start, after ; & | ( or $( or a backtick, after sudo or VAR=x),
// so prose that mentions browse in a heredoc or a commit message is left alone.
const START = String.raw`(?:^|[;&|(\n` + '`' + String.raw`]|\$\()\s*(?:sudo\s+)?(?:\w+=\S*\s+)*`
// Also after env/command/time/exec/nohup, shell keywords and `{`, with npx flags or a version.
const PREFIX = String.raw`(?:(?:env|command|time|exec|nohup|if|then|else|do|while|until|\{|!)\s+(?:-\S+\s+)*(?:\w+=\S*\s+)*)*`
const DIRECT = new RegExp(START + PREFIX + String.raw`(?:npx\s+(?:-\S+\s+)*)?["']?(?:\S*\/)?(?:playwright-cli|playwright(?:@\S+)?["']?\s+cli)(?=\s|$|["'])`, 'm')
const BROWSE = new RegExp(START + String.raw`(?:\S*\/)?browse((?:[ \t]+(?:"[^"]*"|'[^']*'|[^\s;&|)` + '`' + String.raw`]+))*)`, 'gm')

// NODE_OPTIONS and friends would run code inside browse itself, before it can drop them.
const LOADER_ENV = new RegExp(START.replace(String.raw`(?:\w+=\S*\s+)*`, String.raw`(?:env\s+(?:-\S+\s+)*)?(?:\w+=\S*\s+)*`) +
  String.raw`(?:NODE_OPTIONS|NODE_PATH|LD_PRELOAD|LD_LIBRARY_PATH)=(?:"[^"]*"|'[^']*'|[^\s"'])*\s+(?:\w+=\S*\s+)*(?:\S*\/)?browse(?=\s|$)`, 'm')

/** Null to allow the command, otherwise the reason to block it. */
export function check(command) {
  if (typeof command !== 'string') return null
  if (DIRECT.test(command)) {
    return 'Use `browse <command>` to drive the browser, not `playwright cli` directly: browse keeps to what a real user can do.'
  }
  if (LOADER_ENV.test(command)) return 'browse runs with a clean environment: drop NODE_OPTIONS / LD_PRELOAD and the like.'
  for (const m of command.matchAll(BROWSE)) {
    const words = (m[1].match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((a) => a.replace(/^(["'])(.*)\1$/, '$2'))
    const redirect = words.findIndex((a) => /^(\d*|&)[<>]/.test(a)) // `2>&1`, `> out.txt` are the shell's
    const why = refusal(redirect < 0 ? words : words.slice(0, redirect))
    if (why) return why
  }
  return null
}

// Run as a command (also through the /usr/local/bin/browse symlink), not when imported by the tests.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let input = {}
  try {
    input = JSON.parse(readFileSync(0, 'utf8'))
  } catch {
    process.exit(0)
  }
  const why = input?.tool_name === 'Bash' ? check(input?.tool_input?.command) : null
  if (why) {
    console.error(why)
    process.exit(2)
  }
  process.exit(0)
}
