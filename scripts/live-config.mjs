#!/usr/bin/env node
// Writes wrangler.local.jsonc: wrangler.jsonc with your live settings filled in from the environment.
// The deploy workflow (.github/workflows/deploy.yml) runs it with the repo's GitHub variables, so
// the real D1 id and URLs never go in a committed file. Fails if a required value is missing or a
// placeholder it expects is no longer in wrangler.jsonc, rather than deploy a half-filled config.
//
//   D1_DATABASE_ID=... MEMORY_REPO=owner/name WORKER_URL=https://... node scripts/live-config.mjs

import { readFileSync, writeFileSync } from 'node:fs'

const REQUIRED = ['D1_DATABASE_ID', 'MEMORY_REPO', 'WORKER_URL']
const OPTIONAL = ['UI_HOST', 'ACCESS_TEAM_DOMAIN', 'ACCESS_AUD', 'WATCH_CHANNEL_PREFIXES', 'OWNER_SLACK_USER']

const missing = REQUIRED.filter((k) => !process.env[k])
if (missing.length) {
  console.error(`live-config: missing ${missing.join(', ')}. Set them as GitHub repo variables.`)
  process.exit(1)
}

let text = readFileSync('wrangler.jsonc', 'utf8')

function swap(from, to, label) {
  if (!text.includes(from)) {
    console.error(`live-config: wrangler.jsonc no longer has the ${label} placeholder: ${from}`)
    process.exit(1)
  }
  text = text.replace(from, () => to)
}

const str = (v) => JSON.stringify(v)
swap('"database_id": "00000000-0000-0000-0000-000000000000"', `"database_id": ${str(process.env.D1_DATABASE_ID)}`, 'D1')
for (const k of ['MEMORY_REPO', 'WORKER_URL', ...OPTIONAL]) {
  if (process.env[k]) swap(`"${k}": ""`, `"${k}": ${str(process.env[k])}`, k)
}
if (process.env.UI_HOST) {
  swap('"routes": []', `"routes": [{ "pattern": ${str(process.env.UI_HOST)}, "custom_domain": true }]`, 'routes')
}

writeFileSync('wrangler.local.jsonc', text)
console.log('live-config: wrote wrangler.local.jsonc')
