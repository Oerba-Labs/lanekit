/**
 * Gate turns (`gate.turns` in lane.config.json; lib/turns.mjs), asked of scratch repositories with a turns folder of
 * their own. Two lanes asked at once are verified one after the other, never side by side; a verifying asked for with
 * --queue, its asker gone at once, is still run and recorded where `land` reads it; a green holds the turn until its lane
 * lands, a person lets it go, or its minutes run out, and nothing lands by itself; a lane whose rebase stops is stopped
 * alone and the next is verified; tickets with no runner are taken up by `lane turns`; the order holds a lane behind the
 * one it collides with; MCP's lanes says a lane's place, and that no session works in a lane; and the config refuses a
 * setting it does not know. A project without turns verifies at once and leaves no turns folder.
 *
 *     node --test
 *
 * Needs git and node; leaves nothing.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { after, afterEach, before, test } from 'node:test'

import { loadConfig } from '../lib/config.mjs'
import { resultNow } from '../lib/full.mjs'
import { running } from '../lib/processes.mjs'
import { listRuns } from '../lib/runs.mjs'
import { alive, ask, endedOf, pickNext, runnerOf, ticketsOf, turnOf, turnsOf, turnsShown } from '../lib/turns.mjs'

const KIT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
let scratch
let turnsFolder
let env
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
// eslint-disable-next-line no-control-regex
const plain = (text) => text.replace(/\x1b\[[0-9;]*m/g, '')
const lane = (cwd, ...args) => {
    const done = spawnSync(process.execPath, [path.join(KIT, 'dev', 'lane.mjs'), ...args], { cwd, env, encoding: 'utf8' })
    return { code: done.status, out: plain(`${done.stdout}${done.stderr}`) }
}
/** A verifying, run as a person runs it, and waited for: `{ code, out }`. */
const verify = (cwd, ...args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(KIT, 'dev', 'gate.mjs'), ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (chunk) => { out += chunk })
    child.stderr.on('data', (chunk) => { out += chunk })
    child.on('close', (code) => resolve({ code, out: plain(out) }))
})
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
/** Until `check` answers, or a deadline: what it answered. */
const until = async (check, what, ms = 30000) => {
    const deadline = Date.now() + ms
    for (;;) {
        const answer = check()
        if (answer) return answer
        if (Date.now() > deadline) assert.fail(`waited ${ms / 1000}s for ${what}`)
        await sleep(50)
    }
}
const runnerGone = () => until(() => !runnerOf(env)?.alive, 'the runner to finish')

/**
 * A repository with lanes and gate turns as given (left out where undefined), whose one step writes when it starts and
 * ends, by the lane's folder, into `order` beside it, a second apart: two verifyings side by side would interleave.
 */
const project = (slug, turns, steps = null, full = null) => {
    const repo = path.join(scratch, 'work', slug)
    fs.mkdirSync(repo, { recursive: true })
    const order = path.join(scratch, `${slug}.order`)
    const step = `echo "start $(basename "$PWD")" >> '${order}'; sleep 1; echo "end $(basename "$PWD")" >> '${order}'`
    const config = {
        name: slug, slug, integrationBranch: 'main', roots: {},
        gate: {
            sides: {}, seam: [], generated: [],
            tiers: { 1: { label: 'the quick tests', steps: steps ?? [{ what: 'running the quick tests', command: 'sh', args: ['-c', step] }] } },
            greenOnNewest: true,
            ...(turns === undefined ? {} : { turns }),
            ...(full ? { full } : {})
        },
        lane: { portBase: 19801, portCeiling: 19899, copyOnCreate: [], linkOnCreate: [], env: { file: '.env', portKey: 'PORT', perLane: {} }, makeDirs: [], seed: [], provision: [] }
    }
    fs.writeFileSync(path.join(repo, 'lane.config.json'), JSON.stringify(config, null, 2))
    fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n.lanekit/\n')
    fs.writeFileSync(path.join(repo, 'app.txt'), 'one\n')
    git(repo, 'init', '-q', '-b', 'main')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'Begin')
    return { repo, order, said: () => (fs.existsSync(order) ? fs.readFileSync(order, 'utf8').trim().split('\n') : []) }
}
/** A lane of `repo` with one commit of its own, writing `file` (its own name's, unless given). */
const laneWith = (repo, name, file = `${name}.txt`, text = `${name}\n`) => {
    const made = lane(repo, 'new', name)
    assert.equal(made.code, 0, made.out)
    const dir = path.join(path.dirname(repo), `${path.basename(repo)}-${name}`)
    fs.writeFileSync(path.join(dir, file), text)
    git(dir, 'add', '-A')
    git(dir, 'commit', '-qm', `Change ${file} in ${name}`)
    return dir
}
const ended = (repo, slug, name) => endedOf({ repo, slug, lane: name }, env)

before(() => {
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lanekit-turns-')))
    turnsFolder = path.join(scratch, 'turns')
    env = {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
        LANEKIT_PORTS: '',
        LANEKIT_TURNS: turnsFolder,
        LANEKIT_TURNS_POLL_MS: '100',
        XDG_STATE_HOME: path.join(scratch, 'state'),
        LANEKIT_CACHE: path.join(scratch, 'cache')
    }
    delete env.LAB_RESULTS
    delete env.LANEKIT_TURN
    delete env.LANEKIT_TURNS_MINUTE_MS
})
// Whatever a test leaves, a failed one included: its runner is stopped (with it go its holds, which are the runner's own
// and nobody else's) and its tickets taken away, so the next test starts on a machine with nothing held or waiting.
afterEach(async () => {
    const runner = runnerOf(env)
    if (runner?.alive) {
        try { process.kill(runner.pid, 'SIGTERM') } catch { /* gone already */ }
        await until(() => !runnerOf(env)?.alive, 'the runner left by the test to stop', 15000).catch(() => {})
    }
    fs.rmSync(path.join(turnsFolder, 'tickets'), { recursive: true, force: true })
})
after(async () => {
    const runner = runnerOf(env)
    if (runner?.alive) process.kill(runner.pid)
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

test('two lanes asked at once are verified one after the other, each in its turn, and both recorded', async () => {
    const { repo, said } = project('turns-two', { landWithin: 0 })
    const first = laneWith(repo, 'first')
    const second = laneWith(repo, 'second')
    const [one, two] = await Promise.all([verify(first), sleep(150).then(() => verify(second))])
    assert.equal(one.code, 0, one.out)
    assert.equal(two.code, 0, two.out)
    assert.match(one.out, /asked for a turn: this project verifies one lane at a time on this machine/)
    assert.match(two.out, /waiting for its turn: 1st in line, after first verifying/)
    assert.match(two.out, /VERIFIED/, 'the follower shows the verifying as the runner ran it')
    assert.deepEqual(said(), ['start turns-two-first', 'end turns-two-first', 'start turns-two-second', 'end turns-two-second'])
    for (const [name, dir] of [['first', first], ['second', second]]) {
        const last = ended(repo, 'turns-two', name)
        assert.equal(last.code, 0)
        assert.match(last.said, /^VERIFIED · /)
        assert.ok(listRuns(repo).some((run) => run.id === last.run && run.result === 'passed' && run.sha === git(dir, 'rev-parse', 'HEAD')))
    }
    await runnerGone()
})

test('a verifying asked with --queue returns at once, and is run and recorded with nobody waiting for it', async () => {
    const { repo } = project('turns-queued', { landWithin: 0 })
    const dir = laneWith(repo, 'alone')
    const asked = await verify(dir, '--queue')
    assert.equal(asked.code, 0, asked.out)
    assert.match(asked.out, /\[turn\] ticket \S+-alone/)
    const last = await until(() => ended(repo, 'turns-queued', 'alone'), 'its turn to end')
    assert.equal(last.code, 0, fs.readFileSync(last.log, 'utf8'))
    const queued = lane(repo, 'queue')
    assert.match(queued.out, /alone +1 +land now/, 'its green is where land reads it')
    assert.match(queued.out, /verifying on this machine, one lane at a time \(gate\.turns\):\n +nothing verifying and nobody waiting/)
    await runnerGone()
})

test('a green is held for its landing without keeping the next lane waiting; nothing lands by itself, and a hold can be let go', async () => {
    const { repo, said } = project('turns-hold', { landWithin: 1 })
    const first = laneWith(repo, 'first')
    const second = laneWith(repo, 'second')
    assert.equal((await verify(first, '--queue')).code, 0)
    assert.equal((await verify(second, '--queue')).code, 0)
    await until(() => ended(repo, 'turns-hold', 'second')?.held === undefined && ended(repo, 'turns-hold', 'second'), 'second to be verified while first is held')
    assert.deepEqual(said(), ['start turns-hold-first', 'end turns-hold-first', 'start turns-hold-second', 'end turns-hold-second'])
    assert.equal(ended(repo, 'turns-hold', 'first').held, undefined, 'first is still held when second has been verified')
    const shown = lane(repo, 'turns')
    assert.match(shown.out, /first: verified, held for its landing until \d\d:\d\d/)
    assert.match(shown.out, /second: verified, held for its landing until \d\d:\d\d/, 'two holds are both said')
    const placed = turnsShown(repo, env)
    assert.deepEqual(placed.held.map((one) => one.lane), ['first', 'second'])

    const dropped = lane(repo, 'turns', 'drop', 'second')
    assert.equal(dropped.code, 0, dropped.out)
    assert.match(dropped.out, /second's hold on the turn for its landing is let go/)
    await until(() => ended(repo, 'turns-hold', 'second')?.held, 'second\'s hold to end')
    assert.equal(ended(repo, 'turns-hold', 'second').held.why, 'let go')
    assert.equal(turnsShown(repo, env).held.length, 1, 'first stays held')

    const landed = lane(repo, 'land', 'first')
    assert.equal(landed.code, 0, landed.out)
    await until(() => ended(repo, 'turns-hold', 'first')?.held, 'first\'s hold to end')
    assert.equal(ended(repo, 'turns-hold', 'first').held.why, 'landed')
    assert.notEqual(spawnSync('git', ['cat-file', '-e', 'main:second.txt'], { cwd: repo }).status, 0, 'nothing lands by itself')
    // Landing after second's green was made voids it, as it always has.
    assert.match(lane(repo, 'queue').out, /from before main's last landing/)
    await runnerGone()
})

/** Steps that take `seconds` and say when they start and end, for a landing to come in the middle. */
const slow = (order, seconds) => [{ what: 'running the slow tests', command: 'sh', args: ['-c', `echo "start $(basename "$PWD")" >> '${order}'; sleep ${seconds}; echo "end $(basename "$PWD")" >> '${order}'`] }]

test('a landing while the next gate verifies stops it and starts it again on the newest, recorded as neither a green nor a red', async () => {
    const order = path.join(scratch, 'turns-restart.order')
    const { repo, said } = project('turns-restart', { landWithin: 1 }, slow(order, 5))
    const first = laneWith(repo, 'first')
    const second = laneWith(repo, 'second')
    assert.equal((await verify(first, '--queue')).code, 0)
    assert.equal((await verify(second, '--queue')).code, 0)
    await until(() => said().includes('end turns-restart-first') && said().includes('start turns-restart-second'), 'second to start while first is held')
    assert.equal(ended(repo, 'turns-restart', 'first').held, undefined, 'first is still held')
    const landed = lane(repo, 'land', 'first')
    assert.equal(landed.code, 0, landed.out)
    await until(() => said().filter((line) => line === 'start turns-restart-second').length === 2, 'second to start again')
    assert.equal(ended(repo, 'turns-restart', 'second'), null, 'the stopped gate left no ending: it is not a result of its branch')
    assert.equal(listRuns(repo).filter((run) => run.branch === 'second' && run.result !== 'passed').length, 0, 'and no run, red or void')
    const green = await until(() => ended(repo, 'turns-restart', 'second'), 'second to be verified on the newest', 60000)
    assert.equal(green.code, 0, fs.readFileSync(green.log, 'utf8'))
    assert.equal(spawnSync('git', ['merge-base', '--is-ancestor', 'main', 'second'], { cwd: repo }).status, 0, 'second was rebased onto what first landed')
    assert.equal(spawnSync('git', ['cat-file', '-e', 'second:first.txt'], { cwd: repo }).status, 0)
    const log = fs.readFileSync(path.join(turnsFolder, 'runner.log'), 'utf8')
    assert.match(log, /turns-restart\/second: first landed on main \(\w{10}: .*\) while it was being verified/)
    assert.match(log, /turns-restart\/second: restarted, at the front of the line/)
    assert.match(lane(repo, 'queue').out, /second +1 +land now/, 'its second verifying is a green that lands')
    await until(() => ended(repo, 'turns-restart', 'first')?.held?.why === 'landed', 'first\'s hold to be over')
    lane(repo, 'turns', 'drop', 'second')
    await runnerGone()
})

test('a hold ends when its minutes run out, and the next lane is verified', async () => {
    const { repo, said } = project('turns-timeout', { landWithin: 1 })
    const first = laneWith(repo, 'first')
    const second = laneWith(repo, 'second')
    const short = { ...env, LANEKIT_TURNS_MINUTE_MS: '400' }
    const queued = (dir) => spawnSync(process.execPath, [path.join(KIT, 'dev', 'gate.mjs'), '--queue'], { cwd: dir, env: short, encoding: 'utf8' })
    assert.equal(queued(first).status, 0)
    assert.equal(queued(second).status, 0)
    await until(() => ended(repo, 'turns-timeout', 'second')?.held, 'both turns and both holds')
    assert.match(ended(repo, 'turns-timeout', 'first').held.why, /^not landed within 1 minute$/)
    assert.deepEqual(said(), ['start turns-timeout-first', 'end turns-timeout-first', 'start turns-timeout-second', 'end turns-timeout-second'])
    for (const name of ['first', 'second']) assert.notEqual(spawnSync('git', ['cat-file', '-e', `main:${name}.txt`], { cwd: repo }).status, 0, `${name} did not land by itself`)
    await runnerGone()
})

test('a lane whose rebase stops is stopped alone: said so, and the next lane is verified', async () => {
    const { repo } = project('turns-conflict', { landWithin: 0 })
    const clashing = laneWith(repo, 'clashing', 'app.txt', 'the lane\'s\n')
    const fine = laneWith(repo, 'fine')
    fs.writeFileSync(path.join(repo, 'app.txt'), 'main\'s\n')
    git(repo, 'commit', '-qam', 'Change app.txt on main')
    const [stopped, verified] = await Promise.all([verify(clashing), sleep(150).then(() => verify(fine))])
    assert.equal(stopped.code, 1, stopped.out)
    assert.match(stopped.out, /does not apply to main any more/)
    assert.equal(verified.code, 0, verified.out)
    const last = ended(repo, 'turns-conflict', 'clashing')
    assert.equal(last.run, null, 'nothing ran, so no run was recorded')
    assert.match(last.said, /^FAILED · rebase/)
    assert.equal(git(clashing, 'status', '--porcelain'), '', 'the rebase was put back')
    const shown = lane(repo, 'turns')
    assert.match(shown.out, /did not pass:\n +clashing: FAILED · rebase/)
    await runnerGone()
})

test('tickets that wait with no runner are taken up by lane turns', async () => {
    const { repo } = project('turns-stranded', { landWithin: 0 })
    const dir = laneWith(repo, 'left')
    ask({ repo, slug: 'turns-stranded', lane: 'left', worktree: dir, args: [], env })
    assert.equal(runnerOf(env)?.alive ?? false, false)
    const shown = lane(repo, 'turns')
    assert.match(shown.out, /tickets were waiting with nothing to take them: started the runner/)
    const last = await until(() => ended(repo, 'turns-stranded', 'left'), 'its turn to end')
    assert.equal(last.code, 0)
    await runnerGone()
})

test('the order: first asked first, except a lane held behind another that has a ticket of its own', () => {
    const tickets = [{ id: 'a', repo: '/r', lane: 'x' }, { id: 'b', repo: '/r', lane: 'y' }, { id: 'c', repo: '/other', lane: 'x' }]
    assert.equal(pickNext(tickets, () => []).id, 'a')
    assert.equal(pickNext(tickets, (ticket) => (ticket.id === 'a' ? ['y'] : [])).id, 'b', 'x lands after y, so y goes first')
    assert.equal(pickNext(tickets, (ticket) => (ticket.id === 'a' ? ['z'] : [])).id, 'a', 'z has no ticket: x is not held for it')
    assert.equal(pickNext(tickets.slice(0, 1).concat(tickets[2]), (ticket) => (ticket.id === 'a' ? ['x'] : [])).id, 'a', 'another repository\'s lane of the same name holds nothing')
    assert.equal(pickNext([], () => []), null)
})

test('MCP\'s lanes says a lane\'s place in the line, and that no session works in a lane', async () => {
    const { repo } = project('turns-words', { landWithin: 0 })
    laneWith(repo, 'held')
    const worked = laneWith(repo, 'worked')
    // A ticket with nothing to take it, so it stays where it is while lanes is read.
    ask({ repo, slug: 'turns-words', lane: 'held', worktree: path.join(path.dirname(repo), 'turns-words-held'), args: [], env })
    // A session at work in one lane, as its hooks report it (lib/agents.mjs): this process, alive.
    const agents = path.join(scratch, 'state', 'lanekit', 'agents')
    fs.mkdirSync(agents, { recursive: true })
    fs.writeFileSync(path.join(agents, 'claude-turns-words.json'), JSON.stringify({
        key: 'claude-turns-words', agent: 'claude', host: os.hostname(), session: 'turns-words', cwd: worked, state: 'thinking', at: Date.now(), pid: process.pid
    }))
    const server = spawn(process.execPath, [path.join(KIT, 'bin', 'mcp.mjs')], { cwd: os.tmpdir(), env: { ...env, LANEKIT_PROJECT: repo }, stdio: ['pipe', 'pipe', 'inherit'] })
    try {
        const answer = await new Promise((resolve) => {
            readline.createInterface({ input: server.stdout }).on('line', (line) => { const message = JSON.parse(line); if (message.id === 1) resolve(message) })
            server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'lanes', arguments: {} } })}\n`)
        })
        const text = answer.result.content.map((part) => part.text).join('\n')
        assert.match(text, /Verifying on this machine, one lane at a time \(gate\.turns\): 1st waiting: held, asked at \d\d:\d\d; nothing is taking turns/)
        const heldLine = text.split('\n- ').find((part) => part.startsWith('held '))
        const workedLine = text.split('\n- ').find((part) => part.startsWith('worked '))
        assert.match(heldLine, /waiting for a turn to verify: 1st of 1 waiting/)
        assert.match(heldLine, /no session is working in it \(anything last happened in it \d+ minutes? ago\)/)
        assert.doesNotMatch(workedLine, /no session is working in it/)
    } finally {
        server.stdin.end()
        fs.rmSync(path.join(agents, 'claude-turns-words.json'), { force: true })
        fs.rmSync(path.join(turnsFolder, 'tickets'), { recursive: true, force: true })
    }
})

test('MCP\'s verify asks for a turn, follows it, and says how it ended as a press would', async () => {
    const { repo } = project('turns-mcp-verify', { landWithin: 0 })
    laneWith(repo, 'asked')
    const server = spawn(process.execPath, [path.join(KIT, 'bin', 'mcp.mjs')], { cwd: os.tmpdir(), env: { ...env, LANEKIT_PROJECT: repo }, stdio: ['pipe', 'pipe', 'inherit'] })
    try {
        const answer = await new Promise((resolve) => {
            readline.createInterface({ input: server.stdout }).on('line', (line) => { const message = JSON.parse(line); if (message.id === 1) resolve(message) })
            server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'verify', arguments: { lane: 'asked' } } })}\n`)
        })
        const text = answer.result.content.map((part) => part.text).join('\n')
        assert.equal(answer.result.isError, false, text)
        assert.match(text, /^asked is verified\./)
        assert.match(text, /\$ verify asked, in its turn on this machine \(gate\.turns\)/)
        assert.match(text, /VERIFIED {2}· {2}asked/)
    } finally {
        server.stdin.end()
    }
    await runnerGone()
})

test('a ticket waits while its project\'s full suite runs on main, and is verified once it has ended', async (t) => {
    // A full run as `lane nightly` starts one, so what the runner looks for is a real one's command line. Its one step
    // waits for `release`, a minute at the most.
    const release = path.join(scratch, 'turns-full.release')
    const full = { when: 'nightly', at: '03:00', steps: [{ what: 'running everything', command: 'sh', args: ['-c', `n=0; while [ ! -f '${release}' ] && [ $n -lt 600 ]; do sleep 0.1; n=$((n+1)); done`] }] }
    const { repo, said } = project('turns-full', { landWithin: 0 }, null, full)
    const dir = laneWith(repo, 'after')
    const suite = spawn(process.execPath, [path.join(KIT, 'dev', 'full.mjs'), '--why', 'nightly'], { cwd: repo, env, stdio: 'ignore' })
    t.after(() => { fs.writeFileSync(release, ''); suite.kill('SIGKILL') })
    await until(() => listRuns(repo).some((run) => run.kind === 'full' && run.result === 'running'), 'the full suite to be under way')
    assert.equal((await verify(dir, '--queue')).code, 0)
    await until(() => turnOf(env)?.phase === 'full', 'the runner to wait for the full suite')
    assert.match(lane(repo, 'turns').out, /turns-full's full suite on main: under way since \d\d:\d\d, and its lanes wait for it/)
    await sleep(500)
    assert.deepEqual(said(), [], 'nothing verified while the full suite runs')
    fs.writeFileSync(release, '')
    const last = await until(() => ended(repo, 'turns-full', 'after'), 'its turn to end')
    assert.equal(last.code, 0)
    await runnerGone()
})

test('a full run left `running` whose number is now another program\'s holds nobody up, and is said to have stopped', async (t) => {
    const { repo } = project('turns-reused', { landWithin: 0 })
    const dir = laneWith(repo, 'after')
    const stranger = spawn('sleep', ['60'], { stdio: 'ignore' })
    t.after(() => stranger.kill('SIGKILL'))
    const runs = path.join(repo, '.lanekit', 'runs')
    fs.mkdirSync(runs, { recursive: true })
    const left = { id: '2026-12-02T00-00-00Z-1-full', kind: 'full', why: 'nightly', branch: 'main', sha: git(repo, 'rev-parse', 'main'), worktree: repo, result: 'running', pid: stranger.pid, host: os.hostname(), startedAt: new Date().toISOString() }
    fs.writeFileSync(path.join(runs, `${left.id}.json`), JSON.stringify(left))
    assert.equal(alive(stranger.pid), true)
    assert.equal(resultNow(left), 'stopped')
    assert.equal(resultNow({ ...left, host: 'another-machine' }), 'running', 'a run of another host is believed')
    assert.equal((await verify(dir, '--queue')).code, 0)
    const last = await until(() => ended(repo, 'turns-reused', 'after'), 'its turn to be taken', 20000)
    assert.equal(last.code, 0)
    await runnerGone()
})

test('a process is told by its command, and believed where ps cannot say', () => {
    const asked = []
    const saying = (answer) => (command, args, options) => { asked.push({ command, args, options }); return answer }
    const told = (answer) => running(process.pid, /dev\/full\.mjs/, saying(answer))
    assert.equal(told({ status: 0, stdout: '/usr/bin/node /k/dev/full.mjs --why nightly\n' }), true)
    assert.equal(told({ status: 0, stdout: 'sleep 60\n' }), false)
    assert.equal(told({ error: new Error('ETIMEDOUT'), status: null, stdout: '' }), true, 'too slow')
    assert.equal(told({ status: 1, stdout: '', stderr: 'ps: unrecognized option: p' }), true, 'a ps that takes no -p')
    const { args, options } = asked[0]
    assert.equal(args[0], '-ww', 'never a line cut short')
    assert.ok(options.timeout > 0 && options.maxBuffer > 0)
})

test('a project without gate.turns verifies at once and leaves no turns folder', async () => {
    const elsewhere = path.join(scratch, 'turns-none-folder')
    const { repo } = project('turns-none', undefined)
    const dir = laneWith(repo, 'plain')
    const ran = await new Promise((resolve) => {
        const child = spawn(process.execPath, [path.join(KIT, 'dev', 'gate.mjs')], { cwd: dir, env: { ...env, LANEKIT_TURNS: elsewhere }, stdio: ['ignore', 'pipe', 'pipe'] })
        let out = ''
        child.stdout.on('data', (chunk) => { out += chunk })
        child.on('close', (code) => resolve({ code, out: plain(out) }))
    })
    assert.equal(ran.code, 0, ran.out)
    assert.doesNotMatch(ran.out, /a turn|its turn|in line/)
    assert.equal(fs.existsSync(elsewhere), false)
})

test('the turns folder is the person\'s alone, and one other accounts may write in is refused', async () => {
    const { repo } = project('turns-mode', { landWithin: 0 })
    const dir = laneWith(repo, 'kept')
    assert.equal((await verify(dir, '--queue')).code, 0)
    const last = await until(() => ended(repo, 'turns-mode', 'kept'), 'its turn to end')
    await runnerGone()
    assert.equal(fs.statSync(turnsFolder).mode & 0o777, 0o700)
    assert.equal(fs.statSync(last.log).mode & 0o777, 0o600, 'a turn\'s log')
    for (const name of fs.readdirSync(path.join(turnsFolder, 'ended'))) assert.equal(fs.statSync(path.join(turnsFolder, 'ended', name)).mode & 0o777, 0o600, name)

    const open = path.join(scratch, 'turns-open')
    fs.mkdirSync(open)
    fs.chmodSync(open, 0o777)
    assert.throws(() => ask({ repo, slug: 'turns-mode', lane: 'kept', worktree: dir, args: [], env: { ...env, LANEKIT_TURNS: open } }), /may be written by other accounts/)
    const refused = await new Promise((resolve) => {
        const child = spawn(process.execPath, [path.join(KIT, 'dev', 'gate.mjs'), '--queue'], { cwd: dir, env: { ...env, LANEKIT_TURNS: open }, stdio: ['ignore', 'pipe', 'pipe'] })
        let out = ''
        child.stdout.on('data', (chunk) => { out += chunk })
        child.stderr.on('data', (chunk) => { out += chunk })
        child.on('close', (code) => resolve({ code, out: plain(out) }))
    })
    assert.notEqual(refused.code, 0)
    assert.match(refused.out, /could not ask for a turn: .*may be written by other accounts/)
    assert.deepEqual(fs.readdirSync(open), [], 'nothing written there')
})

test('a ticket or an ending is believed only in the shape lanekit writes it', () => {
    const folder = path.join(scratch, 'turns-planted')
    const planted = { ...env, LANEKIT_TURNS: folder }
    const repo = path.join(scratch, 'work', 'planted')
    fs.mkdirSync(path.join(folder, 'tickets'), { recursive: true, mode: 0o700 })
    fs.mkdirSync(path.join(folder, 'ended'), { recursive: true, mode: 0o700 })
    const good = { id: '2026-12-15T10-00-00-000Z-1-ab12-one', repo, slug: 'planted', lane: 'one', worktree: `${repo}-one`, args: [], queuedAt: 1 }
    const bad = [
        { ...good, id: '../../escape', lane: 'two' },
        { ...good, id: 'x-three', lane: 'three', worktree: '/somewhere/else' },
        { ...good, id: 'x-four', lane: 'four', worktree: `${repo}-four`, args: ['--exec', 'rm'] },
        { ...good, id: 'x-five', lane: 'five', worktree: `${repo}-five`, args: '--fast' },
        { ...good, id: 'x-six', lane: '../six', worktree: `${repo}-../six` }
    ]
    for (const ticket of [good, ...bad]) fs.writeFileSync(path.join(folder, 'tickets', `${ticket.id.replace(/\//g, '_')}.json`), JSON.stringify(ticket))
    fs.writeFileSync(path.join(folder, 'tickets', 'x-seven.json'), JSON.stringify({ ...good, lane: 'seven', worktree: `${repo}-seven` }))
    assert.deepEqual(ticketsOf(planted).map((one) => one.lane), ['one'], 'only the ticket ask would write, in the file of its own id')

    // An ending's log is given back only where it is one of the folder's own logs, and a planted ticket's ending not at all.
    fs.writeFileSync(path.join(folder, 'ended', 'a.json'), JSON.stringify({ ticket: good, code: 0, endedAt: Date.now(), log: '/etc/passwd' }))
    fs.writeFileSync(path.join(folder, 'ended', 'b.json'), JSON.stringify({ ticket: bad[0], code: 0, endedAt: Date.now(), log: path.join(folder, 'logs', 'b.log') }))
    const endings = turnsShown(repo, planted).ended
    assert.deepEqual(Object.keys(endings), ['one'])
    assert.equal(endings.one.log, null)
})

test('asked again, a lane keeps its place and the newer arguments, unless they would narrow it', () => {
    const folder = path.join(scratch, 'turns-again')
    const again = { ...env, LANEKIT_TURNS: folder }
    const repo = path.join(scratch, 'work', 'again')
    const asked = (args) => ask({ repo, slug: 'again', lane: 'one', worktree: `${repo}-one`, args, env: again })
    asked([])
    assert.deepEqual(asked(['--fast']).ticket.args, [], '--fast does not narrow a whole verifying asked for before')
    assert.deepEqual(asked(['--tier', '2']).ticket.args, ['--tier', '2'], 'a tier asked for is taken')
    assert.deepEqual(asked(['--tier', '1']).ticket.args, ['--tier', '2'], 'a lower tier is not')
    assert.equal(ticketsOf(again).length, 1, 'one ticket, kept in its place')
    assert.throws(() => ask({ repo, slug: 'again', lane: 'two', worktree: '/elsewhere', args: [], env: again }), /cannot be queued/)
    assert.throws(() => ask({ repo, slug: 'again', lane: 'two', worktree: `${repo}-two`, args: ['--exec'], env: again }), /cannot be queued/)
})

test('a runner file naming a process that is not a runner holds nothing: its tickets are said to be stranded', () => {
    const folder = path.join(scratch, 'turns-reused')
    const reused = { ...env, LANEKIT_TURNS: folder }
    const repo = path.join(scratch, 'work', 'reused')
    ask({ repo, slug: 'reused', lane: 'one', worktree: `${repo}-one`, args: [], env: reused })
    // This test's own process: alive, and not a runner, as a number reused after a restart would be.
    fs.writeFileSync(path.join(folder, 'runner.json'), JSON.stringify({ pid: process.pid, since: Date.now() }), { mode: 0o600 })
    assert.equal(alive(process.pid), true)
    assert.equal(runnerOf(reused).alive, false)
    assert.equal(turnsShown(repo, reused).stranded, true)
})

test('a runner stopped while verifying stops the verifying, its tests too, and writes down that it did', async () => {
    const pidFile = path.join(scratch, 'turns-stopped.pid')
    const { repo } = project('turns-stopped', { landWithin: 0 }, [
        { what: 'running a test that hangs', command: 'sh', args: ['-c', `echo $$ > '${pidFile}'; exec sleep 60`] }
    ])
    const dir = laneWith(repo, 'hangs')
    assert.equal((await verify(dir, '--queue')).code, 0)
    await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim(), 'the hanging test to start')
    const testPid = Number(fs.readFileSync(pidFile, 'utf8').trim())
    const runner = runnerOf(env)
    assert.equal(runner?.alive, true)
    process.kill(runner.pid, 'SIGTERM')
    const last = await until(() => ended(repo, 'turns-stopped', 'hangs'), 'its ending to be written')
    assert.equal(last.code, null)
    assert.match(last.said, /stopped: its runner was stopped \(SIGTERM\)/)
    await until(() => !alive(testPid), 'the hanging test to be stopped with it', 10000)
    await runnerGone()
    assert.equal(turnOf(env), null)
})

test('gate.turns is refused unless true, false, or { landWithin } in whole minutes up to 240', () => {
    const at = path.join(scratch, 'work', 'turns-config')
    fs.mkdirSync(at, { recursive: true })
    const withTurns = (turns) => {
        fs.writeFileSync(path.join(at, 'lane.config.json'), JSON.stringify({
            name: 'c', slug: 'c', integrationBranch: 'main', roots: {},
            gate: { sides: {}, seam: [], generated: [], tiers: { 1: { label: 't', steps: [{ what: 't', command: 'true', args: [] }] } }, turns },
            lane: { portBase: 19901, portCeiling: 19999, copyOnCreate: [], linkOnCreate: [], env: { file: '.env', portKey: 'PORT', perLane: {} }, makeDirs: [], seed: [], provision: [] }
        }))
        return loadConfig(at)
    }
    assert.deepEqual(turnsOf(withTurns(true)), { landWithin: 15 })
    assert.deepEqual(turnsOf(withTurns({ landWithin: 0, note: ['why'] })), { landWithin: 0 })
    assert.equal(turnsOf(withTurns(false)), null)
    assert.throws(() => withTurns('yes'), /gate\.turns is "yes": it must be true, \{ "landWithin": 15 \}/)
    assert.throws(() => withTurns({ landWithin: -1 }), /gate\.turns\.landWithin is -1: it is whole minutes from 0 \(no hold\) to 240/)
    assert.throws(() => withTurns({ landWithin: 241 }), /gate\.turns\.landWithin is 241/)
    assert.throws(() => withTurns({ every: 1 }), /gate\.turns has "every", which it does not know/)
})
