// The verify-and-record kit in the sandbox image (template/verify): `browse` lets the checker do only
// what a user can, and the PreToolUse hook keeps it from going round `browse`.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
// @ts-expect-error: plain .mjs script without types
import { refusal, cliArgs, childEnv, isLocalUrl, parserDisagrees, CONFIG } from '../template/verify/browse.mjs'
// @ts-expect-error: plain .mjs script without types
import { check } from '../template/verify/block-robot-browser.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const VERIFY = join(ROOT, 'template', 'verify')

test('browse allows what a user does and refuses what a robot does', () => {
  for (const ok of [['open', 'http://localhost:3000'], ['click', 'e3'], ['fill', 'e5', 'a b'], ['press', 'Enter'],
    ['snapshot'], ['screenshot', '--filename=/home/user/work/verify/x.png'], ['video-start', '/home/user/work/verify/v.webm'], ['click', 'e1', '--button=right']]) {
    assert.equal(refusal(ok), null, ok.join(' '))
  }
  for (const bad of [['eval', 'document.title'], ['run-code', 'x'], ['route', '**'], ['cookie-set', 'a', 'b'],
    ['localstorage-set', 'k', 'v'], ['state-load', 'f'], ['network-state-set', 'offline'], ['tracing-start']]) {
    assert.match(refusal(bad), /not something a user can do/, bad.join(' '))
  }
  assert.match(refusal(['open', '--config=evil.json']), /--config is blocked/)
  assert.match(refusal(['open', '--init-script', 'x.js']), /blocked/)
  assert.equal(refusal([]), null)
  assert.equal(refusal(['--help']), null)
})

test('browse: the command comes first, so a flag cannot hide the real one (CoS review of #21)', () => {
  // Playwright's parser gives -s/--session the next word, so these would run the second command.
  for (const bad of [['-s', 'click', 'eval', 'document.title'], ['--session', 'snapshot', 'run-code', 'x'], ['-s=two', 'click', 'e1'],
    ['--session=x', 'route', '*'], ['--foo', 'click', 'eval', '1']]) {
    assert.match(refusal(bad), /command first/, bad.join(' '))
  }
  for (const bad of [['click', 'e1', '-s', 'eval'], ['click', 'e1', '--session', 'x'], ['open', 'http://localhost:1', '--'], ['click', '-x', 'e1']]) {
    assert.match(refusal(bad), /blocked/, bad.join(' '))
  }
})

test('browse: a symlink inside ~/work/verify does not count as inside, and every video file name is checked', () => {
  const dir = '/home/user/work/verify'
  if (!existsSync('/home/user')) return // paths are fixed to the sandbox's home
  mkdirSync(dir, { recursive: true })
  const link = join(dir, `escape-${process.pid}`)
  try {
    symlinkSync('/tmp', link)
    assert.match(refusal(['screenshot', `--filename=${link}/a.png`]), /inside/)
    assert.equal(refusal(['screenshot', `--filename=${dir}/new-folder/a.png`]), null)
  } finally {
    rmSync(link, { force: true })
  }
  assert.match(refusal(['video-start', `${dir}/a.webm`, '/home/user/.claude/settings.json']), /inside/)
})

test('browse: no --no-… flags, and files only inside ~/work/verify (CoS re-review of #21)', () => {
  for (const bad of [['open', '--no-sandbox', 'http://localhost:1'], ['open', '--no-config', 'http://localhost:1'], ['click', 'e1', '--no-x']]) {
    assert.match(refusal(bad), /is blocked/, bad.join(' '))
  }
  for (const bad of [['screenshot', '--filename=/home/user/.claude/settings.json'], ['screenshot', '--filename=x.png'],
    ['screenshot', '--filename', '/home/user/work/verify/a.png'], ['snapshot', '--filename=/home/user/work/app/src/a.md'],
    ['find', 'x', '--filename=/tmp/f'], ['video-start', '/home/user/.claude/settings.json'], ['video-start', 'check.webm'],
    ['screenshot', '--filename=/home/user/work/verify/../../.claude/settings.json'], ['screenshot', '--filename=/home/user/work/verify'],
    ['screenshot', '--filename=/home/user/work/verify-evil/a.png']]) {
    assert.match(refusal(bad), /inside \/home\/user\/work\/verify/, bad.join(' '))
  }
  for (const ok of [['screenshot', '--filename=/home/user/work/verify/01.png'], ['video-start', '/home/user/work/verify/check.webm'],
    ['snapshot', '--filename=/home/user/work/verify/s.md'], ['screenshot'], ['video-start'], ['video-start', '--size=800x600']]) {
    assert.equal(refusal(ok), null, ok.join(' '))
  }
})

test('browse only opens pages of the app on this machine', () => {
  for (const url of ['http://localhost:3000', 'https://localhost', 'localhost:3000', 'localhost:3000/a?b=1', 'http://127.0.0.1:8080',
    'http://[::1]:3000', 'http://0.0.0.0:5173', 'http://app.localhost:3000']) {
    assert.ok(isLocalUrl(url), url)
    assert.equal(refusal(['goto', url]), null, url)
  }
  for (const url of ['javascript:document.body.innerHTML=1', 'JavaScript:1', 'data:text/html,<script>1</script>', 'file:///etc/passwd',
    'about:blank', 'chrome://settings', 'https://example.com', 'example.com', 'http://localhost.evil.com', 'http://user:pw@localhost',
    'http://evil.com/#localhost', 'ftp://localhost', ' javascript:1']) {
    assert.ok(!isLocalUrl(url), url)
    for (const cmd of ['goto', 'open', 'tab-new']) assert.match(refusal([cmd, url]), /not a page of the app/, `${cmd} ${url}`)
  }
  // A flag's separate value cannot carry a URL past the check.
  assert.match(refusal(['open', '--idle-timeout', '0', 'javascript:1']), /not a page/)
  assert.match(refusal(['tab-new', '--isolated-context', 'n', 'data:text/html,x']), /not a page/)
  assert.equal(refusal(['open', '--idle-timeout=0', 'http://localhost:3000']), null)
})

test("browse asks Playwright's own parser for a second opinion", () => {
  // A stand-in with minimist's habits: a flag takes the next word unless it is another flag.
  const parse = (argv: string[]) => {
    const out: Record<string, unknown> & { _: string[] } = { _: [] }
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i]
      if (a === '--') { out._.push(...argv.slice(i + 1)); break }
      const m = a.match(/^--?([^=]+)(?:=(.*))?$/)
      if (!m) out._.push(a)
      else if (m[2] !== undefined) out[m[1]] = m[2]
      else if (argv[i + 1] && !argv[i + 1].startsWith('-')) out[m[1]] = argv[++i]
      else out[m[1]] = true
    }
    return out
  }
  assert.equal(parserDisagrees(['click', 'e1'], parse), null)
  assert.equal(parserDisagrees(['open', 'http://localhost:3000'], parse), null)
  assert.match(parserDisagrees(['click', '--x', 'e1'], () => ({ _: ['eval'] })), /read the command as "eval"/)
  assert.match(parserDisagrees(['open', 'http://localhost:1'], () => ({ _: ['open'], config: '/tmp/evil' })), /fixed config/)
  assert.match(parserDisagrees(['click', 'e1'], () => ({ _: ['click', 'e1'], s: 'x' })), /sessions/)
  assert.match(parserDisagrees(['open', 'http://localhost:1'], () => ({ _: ['open', 'javascript:1'], config: CONFIG })), /not a page/)
  assert.match(parserDisagrees(['click', 'e1'], null), /could not be loaded/)
  assert.match(parserDisagrees(['screenshot'], () => ({ _: ['screenshot'], filename: '/home/user/.claude/settings.json' })), /inside/)
  assert.match(parserDisagrees(['video-start'], () => ({ _: ['video-start', '/tmp/v.webm'] })), /inside/)
})

test('browse drops environment settings that could slip code into the browser', () => {
  const env = childEnv({ PATH: '/bin', HOME: '/h', PLAYWRIGHT_MCP_INIT_SCRIPT: '/tmp/x.js', PLAYWRIGHT_MCP_CDP_ENDPOINT: 'ws://x',
    BROWSE_CONFIG: '/tmp/c.json', NODE_OPTIONS: '--require /tmp/x.js', LD_PRELOAD: '/tmp/x.so' })
  assert.deepEqual(env, { PATH: '/bin', HOME: '/h', NO_UPDATE_NOTIFIER: '1' })
})

test('browse open always uses the fixed config', () => {
  assert.deepEqual(cliArgs(['open', 'http://x', '--idle-timeout']), ['cli', 'open', '--config', CONFIG, 'http://x', '--idle-timeout'])
  assert.deepEqual(cliArgs(['click', 'e1']), ['cli', 'click', 'e1'])
})

test('the hook blocks playwright cli and robot-like browse, and lets the rest through', () => {
  for (const bad of ['playwright cli eval 1', 'npx playwright cli open x', 'playwright-cli click e1',
    '/home/user/.cache/visualise/node_modules/.bin/playwright cli run-code x', 'cd app && playwright cli snapshot',
    'browse eval "document.body.innerHTML=1"', 'browse eval 1 2>&1 | head', 'x=$(browse eval 1)', 'FOO=1 browse route "*"',
    'sudo playwright cli eval 1', 'env playwright cli eval 1', 'command playwright cli eval 1', 'time playwright cli snapshot',
    'npx --yes playwright cli eval 1', 'npx playwright@1.66.1 cli eval 1', '"playwright" cli eval 1', 'if true; then playwright cli eval 1; fi',
    '{ playwright cli eval 1; }', 'env FOO=1 playwright-cli eval 1', 'NODE_OPTIONS="--require x.js" browse open http://x',
    'LD_PRELOAD=/tmp/x.so browse snapshot', 'NODE_OPTIONS=$(</tmp/o) browse click e1', 'NODE_OPTIONS="a b" browse click e1',
    'env -i LD_PRELOAD=/tmp/x.so browse snapshot', 'NODE_OPTIONS=`cat </tmp/o` browse click e1',
    // CoS check of #22: forms the separate backtick check missed.
    'NODE_OPTIONS=`cat</tmp/o`"" browse snapshot', "NODE_OPTIONS=`cat</tmp/o`'' browse snapshot", 'NODE_OPTIONS=`cat</tmp/o`x browse snapshot',
    'NODE_OPTIONS=x`cat</tmp/o` browse snapshot', 'NODE_OPTIONS=""`cat</tmp/o` browse snapshot', 'NODE_OPTIONS=--require=`cat x` browse snapshot',
    'NODE_OPTIONS=a NODE_OPTIONS=b browse snapshot', 'A=1 NODE_OPTIONS=a B=2 browse snapshot', 'x; NODE_OPTIONS=`cat x` A=1 browse snapshot', 'env NODE_OPTIONS=--require=x browse click e1', 'A=1 NODE_PATH=/x /usr/local/bin/browse snapshot', 'cd a\nbrowse eval 1', '/usr/local/bin/browse eval 1', 'browse click e1 && browse route "**/api"',
    "browse open --config=/tmp/c.json http://x"]) {
    assert.ok(check(bad), bad)
  }
  for (const ok of ['browse click e3', 'browse fill e5 "hello there"', 'npm test', 'git commit -m "browse eval docs"',
    'node shot.mjs', 'npx playwright test', 'browse --help 2>&1', 'browse click e3 > out.txt', 'browse', 'FOO=1 browse click e1',
    'browse screenshot --filename="$HOME/work/verify/01.png"', 'browse video-start "$HOME/work/verify/check.webm"', 'browse open "$APP_URL"',
    'cat <<EOF\nNever run browse eval here.\nEOF', 'echo "use playwright cli to"', 'git commit -m "playwright cli docs"', 'echo browser', 'ls ~/.cache/ms-playwright']) {
    assert.equal(check(ok), null, ok)
  }
  assert.equal(check(undefined), null)
})

test('the hook stays fast on long multi-line commands (CoS re-review of #21)', () => {
  const env = Array.from({ length: 4000 }, (_, i) => `KEY_${i}=value_${i}_abcdefgh`).join('\n')
  for (const input of [`cat > .env <<EOF\n${env}\nEOF`, '\nA=1 '.repeat(20000), 'A=1\n'.repeat(25000), 'env A=1 \n'.repeat(12000),
    'sudo \n'.repeat(20000), 'npx -y \n'.repeat(12000),
    // One line, many separators (CoS: 100 KB of `x;` took 15 s, `A=1|` over 13 min).
    'x;'.repeat(50000), 'A=1;'.repeat(25000), 'A=1|'.repeat(25000), 'A=1&'.repeat(25000), 'x|'.repeat(50000), '(x'.repeat(50000),
    '`x'.repeat(50000), '$(x'.repeat(33000), 'env -x;'.repeat(14000), 'npx -y;'.repeat(14000), 'a/b;'.repeat(25000),
    'playwright@x;'.repeat(7500), 'NODE_OPTIONS=a;'.repeat(7000), 'NODE_OPTIONS="a";'.repeat(6000),
    '{"k":"v","a":[1,2,3]};'.repeat(4500),
    // CoS check at 2fe00a3: LOADER_ENV's value class still took ( ) and backticks.
    '(NODE_OPTIONS='.repeat(15000), '$(NODE_OPTIONS='.repeat(14000), '`NODE_OPTIONS='.repeat(15000), ')NODE_OPTIONS='.repeat(15000),
    'NODE_OPTIONS=$(a)'.repeat(12000), 'NODE_OPTIONS=`a'.repeat(13000), 'NODE_OPTIONS=a'.repeat(15000), 'NODE_OPTIONS=`a` '.repeat(12000),
    'NODE_OPTIONS=x`a`'.repeat(12000), ' NODE_OPTIONS=``'.repeat(12000),
    // CoS check of #22: loader words with spaces between (in main since #21).
    'NODE_OPTIONS=a '.repeat(30000), 'LD_PRELOAD=a '.repeat(30000), 'A=1 NODE_OPTIONS=a '.repeat(20000), 'NODE_OPTIONS=a\t'.repeat(30000), 'sudo A=1 env -i B=2 x;'.repeat(4500), 'NODE_OPTIONS="' + 'a\n'.repeat(50000), 'browse "' + 'a\n'.repeat(50000)]) {
    const t = performance.now()
    check(input)
    const ms = performance.now() - t
    assert.ok(ms < 250, `${ms.toFixed(0)} ms for ${(input.length / 1024).toFixed(0)} KB: ${JSON.stringify(input.slice(0, 30))}`)
  }
})

test('the hook answers fast on hostile input, so it never times out and lets a command through (CoS review of #21)', () => {
  const keys = (n: number) => '{' + Array.from({ length: n }, (_, i) => `"k${i}":"v${i}"`).join(',') + '}'
  const inputs = [
    `NODE_OPTIONS=${keys(40)} node x.js`, `NODE_OPTIONS=${keys(400)}`, `NODE_OPTIONS='${"'a'".repeat(2000)}`,
    `NODE_OPTIONS=${'"a"'.repeat(3000)} x`, `env ${'A=1 '.repeat(3000)}node`, `${'env '.repeat(3000)}x`,
    `${'a'.repeat(20000)}/playwright`, `browse ${'"a" '.repeat(3000)}`, `browse ${"x'".repeat(5000)}`,
    `${'-'.repeat(20000)}`, `${'A=1 '.repeat(5000)}NODE_OPTIONS=${'"x"'.repeat(1000)} brows`,
  ]
  for (const input of inputs) {
    const t = performance.now()
    check(input)
    const ms = performance.now() - t
    assert.ok(ms < 250, `${ms.toFixed(0)} ms for ${input.slice(0, 40)}…`)
  }
})

test('the hook script blocks with exit 2 and a reason, and allows with exit 0', () => {
  const run = (input: unknown) => spawnSync(process.execPath, [join(VERIFY, 'block-robot-browser.mjs')], { input: JSON.stringify(input), encoding: 'utf8' })
  const blocked = run({ tool_name: 'Bash', tool_input: { command: 'browse eval 1' } })
  assert.equal(blocked.status, 2)
  assert.match(blocked.stderr, /not something a user can do/)
  assert.equal(run({ tool_name: 'Bash', tool_input: { command: 'browse click e1' } }).status, 0)
  assert.equal(run({ tool_name: 'Read', tool_input: { file_path: 'playwright cli' } }).status, 0)
  assert.equal(spawnSync(process.execPath, [join(VERIFY, 'block-robot-browser.mjs')], { input: 'not json' }).status, 0)
})

test('browse starts Node without loader variables, so NODE_OPTIONS cannot run code in it', () => {
  const browse = join(VERIFY, 'browse.mjs')
  assert.match(readFileSync(browse, 'utf8').split('\n')[0], /^#!\/usr\/bin\/env -S -u NODE_OPTIONS -u NODE_PATH -u LD_PRELOAD -u LD_LIBRARY_PATH node$/)
  if (process.platform !== 'linux') return // GNU env's -S/-u; the image is Debian
  const dir = mkdtempSync(join(tmpdir(), 'browse-env-'))
  const marker = join(dir, 'ran')
  writeFileSync(join(dir, 'inject.cjs'), `require('fs').writeFileSync(${JSON.stringify(marker)}, '1')`)
  const r = spawnSync(browse, ['--help'], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: `--require ${join(dir, 'inject.cjs')}` } })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /usage: browse/)
  assert.ok(!existsSync(marker), 'NODE_OPTIONS ran code inside browse')
})

test('the image installs the skill, browse and the hook where settings.json points', () => {
  const dockerfile = readFileSync(join(ROOT, 'template', 'Dockerfile'), 'utf8')
  assert.match(dockerfile, /COPY verify\/browse\.mjs verify\/block-robot-browser\.mjs verify\/cli\.config\.json \/usr\/local\/share\/browse\//)
  assert.match(dockerfile, /verify\/SKILL\.md \/home\/user\/\.claude\/skills\/verify-and-record\/SKILL\.md/)
  assert.match(dockerfile, /verify\/settings\.json \/home\/user\/\.claude\/settings\.json/)
  assert.match(dockerfile, /ln -s \/usr\/local\/share\/browse\/browse\.mjs \/usr\/local\/bin\/browse/)
  assert.equal(JSON.parse(readFileSync(join(VERIFY, 'cli.config.json'), 'utf8')).outputDir, '/home/user/work/verify')
  const settings = JSON.parse(readFileSync(join(VERIFY, 'settings.json'), 'utf8'))
  assert.equal(settings.hooks.PreToolUse[0].matcher, 'Bash')
  assert.equal(settings.hooks.PreToolUse[0].hooks[0].command, 'node /usr/local/share/browse/block-robot-browser.mjs')
  const skill = readFileSync(join(VERIFY, 'SKILL.md'), 'utf8')
  assert.match(skill, /^---\nname: verify-and-record\ndescription: .+\n---\n/)
})
