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
// Inside one command only spaces and tabs count as gaps, never newlines: with `\s` a long multi-line
// command (an 80 KB heredoc) made the check take seconds, and past the hook's timeout it lets the
// command through. Every pattern here stays on one line, and is tested for speed.
const SP = '[ \\t]'
const BT = '`'
// One word inside one command: stops at the separators START restarts on, so a long one-liner
// (`x;x;x;…`, minified JSON) is not re-read to its end from every separator.
const W = String.raw`[^\s;&|()${BT}]`
const ASSIGN = String.raw`(?:\w+=${W}*${SP}+)*`
const START = String.raw`(?:^|[;&|(\n${BT}]|\$\()${SP}*(?:sudo${SP}+)?`
// Also after env/command/time/exec/nohup, shell keywords and `{`, with npx flags or a version.
const PREFIX = String.raw`(?:(?:env|command|time|exec|nohup|if|then|else|do|while|until|\{|!)${SP}+(?:-${W}+${SP}+)*${ASSIGN})*`
const DIRECT = new RegExp(START + ASSIGN + PREFIX +
  String.raw`(?:npx${SP}+(?:-${W}+${SP}+)*)?["']?(?:${W}*\/)?(?:playwright-cli|playwright(?:@${W}+)?["']?${SP}+cli)(?=\s|$|["'])`, 'm')
const BROWSE = new RegExp(START + ASSIGN + String.raw`(?:${W}*\/)?browse((?:${SP}+(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|)${BT}]+))*)`, 'gm')

// NODE_OPTIONS and friends would run code inside browse itself, before it can drop them. The value is
// quoted parts, $(…), plain characters that stop at separators, and at most one `…` pair in the middle,
// all inside this anchored pattern: a separate, unanchored backtick check turned out quadratic.
const VALUE = String.raw`(?:"[^"\n]*"|'[^'\n]*'|\$\([^\s()${BT}]*\)|[^\s"';&|()${BT}])*`
// Assignments before the loader word must not be loader words themselves: otherwise
// `NODE_OPTIONS=a NODE_OPTIONS=a …` can be split many ways and the check goes quadratic (CoS, #22).
const LOADERS = 'NODE_OPTIONS|NODE_PATH|LD_PRELOAD|LD_LIBRARY_PATH'
const ASSIGN_OTHER = String.raw`(?:(?!(?:${LOADERS})=)\w+=${W}*${SP}+)*`
const LOADER_ENV = new RegExp(START + String.raw`(?:env${SP}+(?:-${W}+${SP}+)*)?` + ASSIGN_OTHER +
  String.raw`(?:${LOADERS})=${VALUE}(?:${BT}[^${BT}\n]*${BT}${VALUE})?${SP}+${ASSIGN}(?:${W}*\/)?browse(?=\s|$)`, 'm')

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
    const why = refusal(redirect < 0 ? words : words.slice(0, redirect), { paths: false })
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
