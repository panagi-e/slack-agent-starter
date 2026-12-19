#!/usr/bin/env node
// `browse`: the Playwright CLI cut down to what a person at a browser can do. Click, type, press
// keys, scroll, look, screenshot and record, but never run JavaScript on the page, mock the network
// or edit cookies and storage. Checking a change this way means it really works for a user, and the
// checker cannot make it pass by reaching into the page (course lesson 134).
//
//   browse open http://localhost:3000     browse snapshot      browse click e3
//   browse video-start check.webm         browse video-stop    browse close
//
// Installed in the image as /usr/local/bin/browse. block-robot-browser.mjs (a Claude Code hook) stops
// Claude calling `playwright cli` directly, so this is the only way in.

import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** What a person can do in a browser, plus looking (snapshot, find, console) and recording. */
export const ALLOWED = new Set([
  'open', 'close', 'goto', 'go-back', 'go-forward', 'reload',
  'click', 'dblclick', 'type', 'fill', 'hover', 'select', 'check', 'uncheck', 'drag', 'upload',
  'press', 'keydown', 'keyup', 'mousemove', 'mousedown', 'mouseup', 'mousewheel',
  'dialog-accept', 'dialog-dismiss', 'resize',
  'tab-list', 'tab-new', 'tab-close', 'tab-select',
  'snapshot', 'find', 'screenshot', 'console',
  'video-start', 'video-stop', 'video-chapter', 'video-show-actions', 'video-hide-actions',
  'list', 'close-all',
])

/** Flags that could slip code or a different browser setup in. */
const BLOCKED_FLAGS = /^--(config|init-script|init-page|extension|cdp|profile|user-data-dir|storage-state)\b/

// Fixed paths, and no settings from the environment: PLAYWRIGHT_MCP_INIT_SCRIPT, NODE_OPTIONS and the
// like would slip code into the page or the browser.
export const PLAYWRIGHT = '/home/user/.cache/visualise/node_modules/.bin/playwright'
export const CONFIG = '/usr/local/share/browse/cli.config.json'
const UNSAFE_ENV = /^(PLAYWRIGHT|BROWSE|NODE_OPTIONS$|NODE_PATH$|LD_PRELOAD$|DEBUG$)/

/** The environment for Playwright: this one, without anything that could change the browser. */
export function childEnv(env) {
  const out = Object.fromEntries(Object.entries(env).filter(([k]) => !UNSAFE_ENV.test(k)))
  return { ...out, NO_UPDATE_NOTIFIER: '1' }
}

/** Commands that take a URL. Only web pages: javascript:, data: and file: URLs run or load code. */
const URL_COMMANDS = new Set(['open', 'goto', 'tab-new'])
const SCHEME = /^([a-z][a-z0-9+.-]*):/i
const HOST_PORT = /^[a-z0-9.-]+:\d+(\/|$)/i // localhost:3000, which has no scheme
const CODE_SCHEMES = new Set(['javascript', 'data', 'file', 'vbscript', 'blob', 'about', 'chrome', 'view-source'])

export const USAGE = `usage: browse COMMAND [args]. Commands: ${[...ALLOWED].join(', ')}`

/** No command, or --help: print USAGE. */
export const wantsHelp = (args) => !args.some((a) => !a.startsWith('-')) || args.includes('--help') || args.includes('-h')

/** Null when the command is allowed (help counts), otherwise why not. */
export function refusal(args) {
  if (wantsHelp(args)) return null
  const cmd = args.find((a) => !a.startsWith('-'))
  if (!ALLOWED.has(cmd)) {
    return `browse: "${cmd}" is not something a user can do, so it is blocked while checking a change. ` +
      'Use clicks, typing, keys, snapshot and screenshot. If the check truly needs more, say so in your reply instead.'
  }
  const flag = args.find((a) => BLOCKED_FLAGS.test(a))
  if (flag) return `browse: ${flag.split('=')[0]} is blocked; the browser setup is fixed.`
  if (URL_COMMANDS.has(cmd)) {
    // Every word after the command, as a flag's value can push the URL along.
    for (const word of args.slice(args.indexOf(cmd) + 1).filter((a) => !a.startsWith('-'))) {
      const scheme = word.trim().match(SCHEME)?.[1].toLowerCase()
      const web = !scheme || scheme === 'http' || scheme === 'https' || (HOST_PORT.test(word.trim()) && !CODE_SCHEMES.has(scheme))
      if (!web) return `browse: only http and https pages; "${scheme}:" URLs are blocked.`
    }
  }
  return null
}

/** The `playwright cli` arguments for an allowed command. `open` gets the fixed config. */
export function cliArgs(args) {
  const cmd = args.find((a) => !a.startsWith('-'))
  return ['cli', ...args, ...(cmd === 'open' ? ['--config', CONFIG] : [])]
}

// Run as a command (also through the /usr/local/bin/browse symlink), not when imported by the tests.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (wantsHelp(args)) {
    console.log(USAGE)
    process.exit(0)
  }
  const why = refusal(args)
  if (why) {
    console.error(why)
    process.exit(2)
  }
  const r = spawnSync(PLAYWRIGHT, cliArgs(args), {
    stdio: 'inherit',
    env: childEnv(process.env),
  })
  process.exit(r.status ?? 1)
}
