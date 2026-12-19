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

export const PLAYWRIGHT = process.env.BROWSE_PLAYWRIGHT || '/home/user/.cache/visualise/node_modules/.bin/playwright'
export const CONFIG = process.env.BROWSE_CONFIG || '/usr/local/share/browse/cli.config.json'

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
    env: { ...process.env, NO_UPDATE_NOTIFIER: '1', BROWSE_WRAPPER: '1' },
  })
  process.exit(r.status ?? 1)
}
