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
import { createRequire } from 'node:module'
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

/** Commands that take a URL. Only pages of the app running in this sandbox: localhost over http(s).
 * That also keeps javascript:, data: and file: URLs out, and `upload` from sending files elsewhere. */
const URL_COMMANDS = new Set(['open', 'goto', 'tab-new'])
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0'])

/** True for http(s) URLs on this machine: http://localhost:3000/x, localhost:3000, 127.0.0.1:8080. */
export function isLocalUrl(word) {
  if (/\s/.test(word)) return false
  let url
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(word) ? word : `http://${word}`)
  } catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  if (url.username || url.password) return false
  return LOCAL_HOSTS.has(url.hostname) || url.hostname.endsWith('.localhost')
}

export const USAGE = `usage: browse COMMAND [args]. Commands: ${[...ALLOWED].join(', ')}`

/** No command, or --help: print USAGE. */
export const wantsHelp = (args) => !args.some((a) => !a.startsWith('-')) || args.includes('--help') || args.includes('-h')

/** Null when the command is allowed (help counts), otherwise why not. */
export function refusal(args) {
  if (wantsHelp(args)) return null
  // The command must come first. Playwright's parser gives flags like -s/--session the next word as
  // their value, so `browse -s click eval x` would run eval if any later word counted as the command.
  const cmd = args[0]
  if (cmd.startsWith('-')) return `browse: put the command first (browse COMMAND [args]), not "${cmd}".`
  if (!ALLOWED.has(cmd)) {
    return `browse: "${cmd}" is not something a user can do, so it is blocked while checking a change. ` +
      'Use clicks, typing, keys, snapshot and screenshot. If the check truly needs more, say so in your reply instead.'
  }
  for (const a of args.slice(1)) {
    if (a === '--') return 'browse: "--" is blocked.'
    if (/^-[^-]/.test(a) || /^--session\b/.test(a)) return `browse: ${a.split('=')[0]} is blocked; use the default session and --long=value flags.`
    if (BLOCKED_FLAGS.test(a)) return `browse: ${a.split('=')[0]} is blocked; the browser setup is fixed.`
  }
  if (URL_COMMANDS.has(cmd)) {
    // Every other word must be a local URL: a flag's separate value could otherwise carry one along.
    for (const word of args.slice(1).filter((a) => !a.startsWith('-'))) {
      if (!isLocalUrl(word)) {
        return `browse: "${word}" is not a page of the app on this machine. Only http(s)://localhost URLs are allowed ` +
          '(give flags as --name=value). To check a deployed site, say in your reply that browse cannot.'
      }
    }
  }
  return null
}

/** The `playwright cli` arguments for an allowed command. `open` gets the fixed config. */
export function cliArgs(args) {
  // The config goes straight after `open`, before anything the caller wrote.
  return args[0] === 'open' ? ['cli', 'open', '--config', CONFIG, ...args.slice(1)] : ['cli', ...args]
}

/** A second opinion from Playwright's own parser, when it is installed: it must read the same command,
 * the fixed config and no session. Null when it agrees (or is not there), otherwise why not. */
export function parserDisagrees(args, parse = loadParser()) {
  if (!parse) return null
  const parsed = parse(cliArgs(args).slice(1))
  if (parsed._?.[0] !== args[0]) return `browse: Playwright would read the command as "${parsed._?.[0]}", not "${args[0]}".`
  if (args[0] === 'open' && parsed.config !== CONFIG) return 'browse: the fixed config would be lost.'
  if (parsed.s !== undefined || parsed.session !== undefined) return 'browse: sessions are blocked.'
  for (const word of args[0] && URL_COMMANDS.has(args[0]) ? parsed._.slice(1) : []) {
    if (!isLocalUrl(String(word))) return `browse: "${word}" is not a page of the app on this machine.`
  }
  return null
}

function loadParser() {
  try {
    const require = createRequire(PLAYWRIGHT.replace(/\.bin\/playwright$/, 'playwright-core/package.json'))
    return require('playwright-core/lib/tools/cli-client/program').parseArgs
  } catch {
    return null
  }
}

// Run as a command (also through the /usr/local/bin/browse symlink), not when imported by the tests.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (wantsHelp(args)) {
    console.log(USAGE)
    process.exit(0)
  }
  const why = refusal(args) ?? parserDisagrees(args)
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
