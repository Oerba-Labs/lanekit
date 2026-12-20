/**
 * A gate the machine slept through (dev/gate.mjs, lib/sleep.mjs, 18 Dec 2026): held awake while it verifies and let go on
 * every way out; a failed gate during which the sleep count rose is recorded void, said as SLEPT, never VERIFIED and
 * never a green, and is named as that by `lane turns` and `lane queue`; a passed one stays passed, its sleep noted; a
 * failed one whose count did not move, or cannot be read, stays failed. The sleep count is a file a step bumps
 * (LANEKIT_SLEEP_COUNT_FILE) and caffeinate is a script of ours (LANEKIT_CAFFEINATE), so no machine sleeps here.
 *
 *     node --test test/gate-sleep.test.mjs
 *
 * Needs git and node; leaves nothing.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'

import { greenFor, listRuns } from '../lib/runs.mjs'
import { endedOf, runnerOf } from '../lib/turns.mjs'

const KIT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
let scratch
let env
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
// eslint-disable-next-line no-control-regex
const plain = (text) => text.replace(/\x1b\[[0-9;]*m/g, '')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const lane = (cwd, ...args) => {
    const done = spawnSync(process.execPath, [path.join(KIT, 'dev', 'lane.mjs'), ...args], { cwd, env, encoding: 'utf8' })
    return { code: done.status, out: plain(`${done.stdout}${done.stderr}`) }
}
/** A gate as a person runs it, waited for. `extra` is added to its environment; `onStart(child)` sees it begin. */
const verify = (cwd, args = [], extra = {}, onStart = () => {}) => new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(KIT, 'dev', 'gate.mjs'), ...args], { cwd, env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    let out = ''
    child.stdout.on('data', (chunk) => { out += chunk })
    child.stderr.on('data', (chunk) => { out += chunk })
    child.on('close', (code, signal) => resolve({ code, signal, out: plain(out) }))
    onStart(child)
})
const until = async (check, what, ms = 20000) => {
    const deadline = Date.now() + ms
    for (;;) {
        const answer = check()
        if (answer) return answer
        if (Date.now() > deadline) assert.fail(`waited ${ms / 1000}s for ${what}`)
        await sleep(50)
    }
}

/** A repository whose one tier runs `command`, with a lane `change` carrying one commit; `turns` as given, if any. */
const project = (slug, command, turns) => {
    const repo = path.join(scratch, 'work', slug)
    fs.mkdirSync(repo, { recursive: true })
    const config = {
        name: slug, slug, integrationBranch: 'main', roots: {},
        gate: { sides: {}, seam: [], generated: [], tiers: { 1: { label: 'the quick tests', steps: [{ what: 'running the quick tests', command: 'sh', args: ['-c', command] }] } }, ...(turns ? { turns } : {}) },
        lane: { portBase: 19901, portCeiling: 19949, copyOnCreate: [], linkOnCreate: [], env: { file: '.env', portKey: 'PORT', perLane: {} }, makeDirs: [], seed: [], provision: [] }
    }
    fs.writeFileSync(path.join(repo, 'lane.config.json'), JSON.stringify(config, null, 2))
    fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n.lanekit/\n')
    fs.writeFileSync(path.join(repo, 'app.txt'), 'one\n')
    git(repo, 'init', '-q', '-b', 'main')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'Begin')
    const made = lane(repo, 'new', 'change')
    assert.equal(made.code, 0, made.out)
    const dir = path.join(path.dirname(repo), `${path.basename(repo)}-change`)
    fs.writeFileSync(path.join(dir, 'change.txt'), 'change\n')
    git(dir, 'add', '-A')
    git(dir, 'commit', '-qm', 'Change it')
    return { repo, dir }
}
/** A file holding the stand-in sleep count. */
const counterFile = (name) => {
    const file = path.join(scratch, `${name}.count`)
    fs.writeFileSync(file, '5\n')
    return file
}
const bump = (counter) => `echo $(( $(cat ${counter}) + 1 )) > ${counter}`
const runsOf = (repo) => listRuns(repo).filter((run) => run.kind !== 'full')

before(() => {
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lanekit-gate-sleep-')))
    env = {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
        LANEKIT_PORTS: '', LANEKIT_TURNS: path.join(scratch, 'turns'), LANEKIT_TURNS_POLL_MS: '100',
        XDG_STATE_HOME: path.join(scratch, 'state'), LANEKIT_PLATFORM: 'linux'
    }
    delete env.LAB_RESULTS
    delete env.LANEKIT_TURN
    delete env.LANEKIT_SLEEP_COUNT_FILE
    delete env.LANEKIT_CAFFEINATE
})
after(() => {
    const runner = runnerOf(env)
    if (runner?.alive) process.kill(runner.pid)
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

test('a failed gate the machine slept through is recorded void, said SLEPT, and is never VERIFIED or a green; queue and land say gate again', async () => {
    const counter = counterFile('void')
    const { repo, dir } = project('slept-void', `${bump(counter)}; echo timed out; exit 1`)
    const ran = await verify(dir, [], { LANEKIT_SLEEP_COUNT_FILE: counter })
    assert.equal(ran.code, 1, ran.out)
    assert.match(ran.out, /SLEPT {2}·  .*the machine slept once, so this is no verdict on the branch: gate again/)
    assert.match(ran.out, /the machine slept once during this run: its times mean nothing, and a failure is no verdict on the branch/)
    assert.doesNotMatch(ran.out, /FAILED|VERIFIED/)
    const [record] = runsOf(repo)
    assert.deepEqual([record.result, record.slept.count], ['void', 1])
    assert.equal(record.failures[0].what, 'running the quick tests', 'its failures are kept for reading')
    assert.equal(greenFor({ branch: record.branch, sha: record.sha, tier: 1, worktree: dir }, repo), null, 'never a green')

    const queued = lane(repo, 'queue')
    assert.match(queued.out, /change +1 +gate now +the machine slept once through its last gate: gate again, this is not the branch's red/)
    const refused = lane(repo, 'land', 'change')
    assert.notEqual(refused.code, 0, refused.out)
    assert.match(refused.out, /green +no green tier 1 run names [0-9a-f]{10} — the machine slept once through its last gate, which is no verdict on the branch: gate it again/)
    assert.notEqual(spawnSync('git', ['cat-file', '-e', 'main:change.txt'], { cwd: repo }).status, 0, 'nothing landed')
})

test('a failed gate whose sleep count did not move, or cannot be read, stays failed; a passed one keeps its sleep noted', async () => {
    const still = counterFile('still')
    const failing = project('slept-red', 'echo broken; exit 1')
    const red = await verify(failing.dir, [], { LANEKIT_SLEEP_COUNT_FILE: still })
    assert.equal(red.code, 1)
    assert.match(red.out, /FAILED/)
    assert.doesNotMatch(red.out, /SLEPT|machine slept/)
    assert.equal(runsOf(failing.repo)[0].result, 'failed')
    assert.equal('slept' in runsOf(failing.repo)[0], false)

    // A stand-in that cannot be read, and none at all (not a Mac): failed, as it always was.
    for (const extra of [{ LANEKIT_SLEEP_COUNT_FILE: path.join(scratch, 'no-such-file') }, {}]) {
        const unread = await verify(failing.dir, [], extra)
        assert.equal(unread.code, 1)
        assert.match(unread.out, /FAILED/)
        assert.equal(runsOf(failing.repo)[0].result, 'failed')
    }

    const counter = counterFile('napped')
    const passing = project('slept-green', `${bump(counter)}; echo fine`)
    const green = await verify(passing.dir, [], { LANEKIT_SLEEP_COUNT_FILE: counter })
    assert.equal(green.code, 0, green.out)
    assert.match(green.out, /VERIFIED/)
    assert.match(green.out, /the machine slept once during this run: its times mean nothing(?!, and a failure)/)
    const [record] = runsOf(passing.repo)
    assert.deepEqual([record.result, record.slept.count], ['passed', 1])
    assert.ok(greenFor({ branch: record.branch, sha: record.sha, tier: 1, worktree: passing.dir }, passing.repo), 'still a green')
})

/** A caffeinate of ours: says when it was started and with what, and when it was let go or its process ended. */
const stand = (name) => {
    const file = path.join(scratch, name)
    const script = `${file}.sh`
    fs.writeFileSync(script, `#!/bin/sh\necho "$*" > '${file}.started'\ntrap 'echo stopped > '"'${file}.stopped'"'; exit 0' TERM\n` +
        `while kill -0 "$4" 2>/dev/null; do sleep 0.1; done\necho ended > '${file}.ended'\n`, { mode: 0o755 })
    return { script, started: `${file}.started`, stopped: `${file}.stopped`, ended: `${file}.ended`, letGo: () => fs.existsSync(`${file}.stopped`) || fs.existsSync(`${file}.ended`) }
}
const awakeEnv = (held) => ({ LANEKIT_PLATFORM: 'darwin', LANEKIT_CAFFEINATE: held.script })

test('the machine is held awake while a gate verifies, and let go on a pass, a failure and a signal', async () => {
    // Held while the step runs: the stand-in has been started by then, naming this very gate's process.
    const pass = stand('pass')
    const ok = project('hold-pass', `for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do test -s '${pass.started}' && exit 0; sleep 0.1; done; exit 1`)
    const passed = await verify(ok.dir, [], awakeEnv(pass), (child) => { pass.pid = child.pid })
    assert.equal(passed.code, 0, passed.out)
    assert.equal(fs.readFileSync(pass.started, 'utf8').trim(), `-i -s -w ${pass.pid}`)
    assert.match(passed.out, /power: /, 'which power it is on is said in the log')
    await until(() => pass.letGo(), 'the hold to be given back after a pass')

    const fail = stand('fail')
    const bad = project('hold-fail', 'exit 1')
    const failed = await verify(bad.dir, [], awakeEnv(fail))
    assert.equal(failed.code, 1)
    await until(() => fail.letGo(), 'the hold to be given back after a failure')

    // A signal, as the turns runner's restart stops a verifying: to the gate's pid alone, so that it cannot reach a git
    // call the gate is waiting on (a group signal did, 19 Dec 2026, and the gate ended by a stack trace; that is the next
    // test's). The hold is given back, not left to its own end.
    const signal = stand('signal')
    const long = project('hold-signal', 'sleep 20')
    const killed = await verify(long.dir, [], awakeEnv(signal), (child) => {
        until(() => fs.existsSync(signal.started), 'the hold to begin').then(() => process.kill(child.pid, 'SIGTERM'))
    })
    assert.equal(killed.code, 143, killed.out)
    await until(() => signal.letGo(), 'the hold to be given back after a signal')

    // Not held off a Mac, nor while a gate only waits in line (it follows a ticket and verifies nothing).
    const linux = stand('linux')
    const off = project('hold-linux', 'echo ok')
    assert.equal((await verify(off.dir, [], { LANEKIT_CAFFEINATE: linux.script })).code, 0)
    assert.equal(fs.existsSync(linux.started), false, 'nothing is started off macOS')
})

test('a gate whose git call dies of SIGTERM ends 143 with one line and no stack trace, and records no red', async () => {
    // A git of ours, first on the PATH, that kills itself with SIGTERM on the one call the gate makes first (20 Dec 2026).
    const bin = path.join(scratch, 'killer-bin')
    fs.mkdirSync(bin, { recursive: true })
    const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase "$*" in *'diff --name-only'*) kill -TERM $$ ;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 })
    const { repo, dir } = project('git-signal', 'echo ok')
    const ran = await verify(dir, [], { PATH: `${bin}:${env.PATH}` })
    assert.equal(ran.code, 143, ran.out)
    assert.match(ran.out, /stopped by SIGTERM/)
    assert.doesNotMatch(ran.out, /Error: Command failed|\n\s+at /, 'no stack trace')
    assert.equal(runsOf(repo).length, 0, 'nothing recorded as a red of the branch')
})

test('a gate stopped during its rebase undoes the rebase before it ends 143, with one line and no run', async () => {
    // A git of ours that, on `rebase main`, begins a real rebase (stopping on a conflict, so its state is on disk) and
    // then dies of SIGTERM, as a group signal would take it part-way through (20 Dec 2026). The real git does the rest.
    const bin = path.join(scratch, 'rebase-bin')
    fs.mkdirSync(bin, { recursive: true })
    const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nif [ "$*" = "rebase main" ]; then '${real}' rebase main >/dev/null 2>&1; kill -TERM $$; fi\nexec '${real}' "$@"\n`, { mode: 0o755 })
    const { repo, dir } = project('rebase-signal', 'echo ok')
    // Main moves on, and the lane's own file is changed there too, so the rebase must stop on a conflict.
    fs.writeFileSync(path.join(dir, 'app.txt'), 'lane\n')
    git(dir, 'commit', '-qam', 'Lane edit')
    fs.writeFileSync(path.join(repo, 'app.txt'), 'main\n')
    git(repo, 'commit', '-qam', 'Main edit')
    const before = git(dir, 'rev-parse', 'HEAD')
    const ran = await verify(dir, [], { PATH: `${bin}:${env.PATH}` })
    assert.equal(ran.code, 143, ran.out)
    assert.match(ran.out, /stopped by SIGTERM/)
    assert.doesNotMatch(ran.out, /Error: Command failed|\n\s+at /, 'no stack trace')
    const gitDir = path.resolve(dir, git(dir, 'rev-parse', '--git-dir'))
    for (const state of ['rebase-merge', 'rebase-apply']) assert.equal(fs.existsSync(path.join(gitDir, state)), false, `${state} is gone`)
    assert.equal(git(dir, 'rev-parse', 'HEAD'), before, 'the lane is where it was')
    assert.equal(runsOf(repo).length, 0, 'nothing recorded')
})

test('a gate that waits in line holds nothing; the turn that verifies holds, and an ending a sleep made is named SLEPT by lane turns', async () => {
    const counter = counterFile('turns')
    const held = stand('turns')
    const { repo, dir } = project('slept-turns', `${bump(counter)}; echo timed out; exit 1`, { landWithin: 0 })
    const asked = await verify(dir, ['--queue'], { LANEKIT_SLEEP_COUNT_FILE: counter, ...awakeEnv(held) })
    assert.equal(asked.code, 0, asked.out)
    assert.equal(fs.existsSync(held.started), false, 'asking for a turn starts no hold')
    const last = await until(() => endedOf({ repo, slug: 'slept-turns', lane: 'change' }, env), 'its turn to end')
    assert.equal(last.code, 1)
    assert.match(last.said, /^SLEPT · .*the machine slept once, so this is no verdict on the branch: gate again/)
    assert.ok(fs.existsSync(held.started), 'the runner verified it, holding the machine')
    const shown = lane(repo, 'turns')
    assert.match(shown.out, /change: SLEPT · .*gate again/)
    assert.equal(runsOf(repo)[0].result, 'void')
    await until(() => !runnerOf(env)?.alive, 'the runner to finish')
})
