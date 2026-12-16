/**
 * Gate turns: one verifying at a time on this machine, each in its turn, started by lanekit rather than by whoever asked
 * (`gate.turns` in lane.config.json; the owner, 15 Dec 2026).
 *
 * WHY. A project whose verifying is heavy (homelab's runs Docker selftests for up to an hour) can verify one lane at a
 * time on a machine and no more, or each slows and flakes the others. Until this, the sessions sharing the machine kept
 * that rule themselves: each asked `pgrep` whether a gate was running, asked the others by message for a place, and left a
 * waiter script of its own to start its gate when the one ahead ended. That cost a night of five waiters that found
 * themselves, three gates begun at once, five hours queued; and a lane whose session had ended was in nobody's order at
 * all, and waited unseen until somebody read the processes in each lane's folder by hand.
 *
 * A TICKET, A RUNNER, AND NOTHING ELSE. Verifying a lane of such a project writes a ticket into this machine's turns
 * folder and makes sure a runner is there: one process (dev/turns.mjs), started detached where none is, which takes the
 * tickets one at a time, runs the lane's verifying exactly as the lane's own command would, writes down how it ended, and
 * exits once no ticket is left. Whoever asked follows the log (dev/gate.mjs) or does not (--queue): the runner does not
 * care, so a verifying asked for by a session that has since ended is still run, and still recorded where `land` reads.
 *
 * HELD FOR ITS LANDING (the owner, 15 Dec: up to fifteen minutes). A green holds the turn for `landWithin` minutes, or
 * until the lane's commit is on the integration branch, its commit moves, its folder goes, or a person lets it go (`lane
 * turns drop`), whichever comes first. A landing during the next lane's verifying voids that verifying where the project
 * lands only on a green since the last landing (greenOnNewest), so the next waits the few minutes a person takes to say
 * yes. Nothing here lands anything: the hold only keeps the machine free while a person decides.
 *
 * THE ORDER. First asked, first run; except that a lane the landing order holds behind another (queue.mjs, `hold the
 * gate`: they collide, and the other lands first) waits while that other has a ticket of its own, since the other's
 * landing would void it. A lane asked for again while its ticket waits keeps its place, with the newer ask's arguments.
 *
 * EVERY VERIFYING WAITS, `--fast` included (the owner, 15 Dec): one at a time is the point. A project's full suite on main
 * (full.mjs) is not a ticket, but a ticket of that project waits while one is under way.
 *
 * ONE MACHINE'S, ONE PERSON'S. The folder is the person's own state folder, one for each machine (LANEKIT_TURNS names
 * another, for the tests). A project without `gate.turns` never reads or writes it, and verifies at once, as it always
 * did. The runner verifies with the environment of whoever started it (its PATH, chiefly), as that person's own
 * terminal would; it runs nothing but `verify` in the lane a ticket names, which is what the person asked for there.
 *
 * No dependency: node's own modules and the files beside this one.
 */

import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { PACKAGE_ROOT, loadConfig } from './config.mjs'
import { lanes as lanesOf } from './lanes.mjs'
import { planQueue } from './queue.mjs'
import { listRuns, runSince } from './runs.mjs'

/** Minutes a green holds the turn for its landing where `gate.turns` is `true` or names none: the owner's, 15 Dec. At
    most 240 (config.mjs): a hold is a person's few minutes, never the afternoon. */
export const LAND_WITHIN = 15

const RUNNER_LOG_MOST = 1024 * 1024
const LOGS_KEPT = 40

/** The project's gate turns, `{ landWithin }` in minutes, or null where it has none (left out, or false). */
export const turnsOf = (config) => {
    const turns = config?.gate?.turns
    if (!turns) return null
    return { landWithin: turns === true ? LAND_WITHIN : (turns.landWithin ?? LAND_WITHIN) }
}

/**
 * Where this machine's turns are kept: LANEKIT_TURNS, else the person's own state folder, as agents.mjs puts its, in a
 * folder named for the machine. A home can be shared by several machines (a person's workspaces), and a ticket names a
 * folder and a process of one machine's, which mean nothing on another, so each keeps its own line and its own runner.
 */
export const turnsDir = (env = process.env) => env.LANEKIT_TURNS ||
    path.join(env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'lanekit', 'turns', os.hostname())

// The tests make minutes and polls short; nothing else sets these.
const minuteMs = (env) => Number(env.LANEKIT_TURNS_MINUTE_MS) || 60 * 1000
const pollMs = (env) => Number(env.LANEKIT_TURNS_POLL_MS) || 2000

const ticketsDir = (dir) => path.join(dir, 'tickets')
const endedDir = (dir) => path.join(dir, 'ended')
const logsDir = (dir) => path.join(dir, 'logs')
const runnerFile = (dir) => path.join(dir, 'runner.json')
const turnFile = (dir) => path.join(dir, 'turn.json')
const letGoFile = (dir) => path.join(dir, 'let-go.json')

/** A file written whole or not at all: beside it first, then renamed, so a reader never meets half of it. */
const writeJson = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const beside = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
    fs.writeFileSync(beside, `${JSON.stringify(value, null, 2)}\n`)
    fs.renameSync(beside, file)
}
const readJson = (file) => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

/** Whether a process of this machine's is still there. */
export const alive = (pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}

/** One lane of one checkout, as a file's name: two clones of one project never share it. */
const laneKey = (repo, slug, lane) =>
    `${slug}-${crypto.createHash('sha256').update(repo).digest('hex').slice(0, 8)}--${lane}`

const mintTicketId = (lane) =>
    `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}-${crypto.randomBytes(2).toString('hex')}-${lane}`

// ---------------------------------------------------------------------------
// reading
// ---------------------------------------------------------------------------

/** The tickets waiting, first asked first. */
export const ticketsOf = (env = process.env) => {
    const dir = ticketsDir(turnsDir(env))
    let names
    try { names = fs.readdirSync(dir) } catch { return [] }
    return names.filter((name) => name.endsWith('.json'))
        .map((name) => readJson(path.join(dir, name)))
        .filter((ticket) => ticket && typeof ticket.id === 'string')
        .sort((a, b) => (a.queuedAt - b.queuedAt) || a.id.localeCompare(b.id))
}

/** The runner, `{ pid, since, alive }`, or null where none has been. */
export const runnerOf = (env = process.env) => {
    const held = readJson(runnerFile(turnsDir(env)))
    return held ? { ...held, alive: alive(held.pid) } : null
}

/** The turn being taken, or null: none while no runner is there to take it, whatever its file says. */
export const turnOf = (env = process.env) => {
    const runner = runnerOf(env)
    if (!runner?.alive) return null
    const turn = readJson(turnFile(turnsDir(env)))
    return turn && turn.runner === runner.pid ? turn : null
}

/** How a lane's last turn ended, or null. */
export const endedOf = ({ repo, slug, lane }, env = process.env) =>
    readJson(path.join(endedDir(turnsDir(env)), `${laneKey(repo, slug, lane)}.json`))

/** Every lane's last turn of one checkout, by lane. */
export const endedIn = (repo, env = process.env) => {
    const dir = endedDir(turnsDir(env))
    let names
    try { names = fs.readdirSync(dir) } catch { return {} }
    const found = {}
    for (const name of names.filter((one) => one.endsWith('.json'))) {
        const ended = readJson(path.join(dir, name))
        if (ended?.ticket?.repo === repo) found[ended.ticket.lane] = ended
    }
    return found
}

/**
 * The machine's turns as a page or `lanes` shows them, for one checkout: what is being verified or held, and for whom,
 * the tickets in the order asked, and how each of this checkout's lanes' last turn ended. `mine` marks this checkout's.
 */
export const turnsShown = (repo, env = process.env) => {
    const runner = runnerOf(env)
    const turn = turnOf(env)
    const waiting = ticketsOf(env)
    const shown = (ticket) => ({ id: ticket.id, project: ticket.slug, lane: ticket.lane, queuedAt: ticket.queuedAt, mine: ticket.repo === repo })
    return {
        runner: runner?.alive ? { pid: runner.pid, since: runner.since } : null,
        turn: turn ? { ...shown(turn.ticket), phase: turn.phase, startedAt: turn.startedAt, until: turn.until ?? null, sha: turn.sha ?? null } : null,
        waiting: waiting.map(shown),
        // Tickets with no runner to take them: a runner was stopped (a reboot) and nobody has asked since.
        stranded: !runner?.alive && waiting.length > 0,
        ended: endedIn(repo, env)
    }
}

const ordinal = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`
const timeSaid = (ms) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
const nameOf = (one, repo) => (one.repo === repo || one.mine ? one.lane : `${one.project ?? one.slug}/${one.lane}`)

/** A lane's place, in words: "verifying since 20:41", "held for its landing until 21:15", "waiting: 2nd of 3". */
export const placeOf = (shown, lane) => {
    if (shown.turn?.mine && shown.turn.lane === lane) {
        return shown.turn.phase === 'landing'
            ? { state: 'landing', said: `verified; the machine's verifying is held for its landing until ${timeSaid(shown.turn.until)}` }
            : { state: 'verifying', said: `being verified in the machine's turn, since ${timeSaid(shown.turn.startedAt)}` }
    }
    const at = shown.waiting.findIndex((one) => one.mine && one.lane === lane)
    if (at < 0) return null
    const before = (shown.turn ? 1 : 0) + at
    return {
        state: 'waiting',
        said: `waiting for a turn to verify: ${ordinal(at + 1)} of ${shown.waiting.length} waiting${before ? `, ${before} ahead` : ''}${shown.stranded ? '; nothing is taking turns (lane turns starts it)' : ''}`
    }
}

/** The machine's turns in lines a person reads: what is under way, then who waits, in order. */
export const turnsLines = (shown) => {
    const lines = []
    if (shown.turn) {
        const who = nameOf(shown.turn)
        lines.push(shown.turn.phase === 'landing' ? `${who}: verified, held for its landing until ${timeSaid(shown.turn.until)}`
            : shown.turn.phase === 'full' ? `${shown.turn.project}'s full suite on main: under way since ${timeSaid(shown.turn.startedAt)}, and its lanes wait for it`
                : `${who}: verifying, since ${timeSaid(shown.turn.startedAt)}`)
    }
    shown.waiting.forEach((one, i) => lines.push(`${ordinal(i + 1)} waiting: ${nameOf(one)}, asked at ${timeSaid(one.queuedAt)}`))
    if (shown.stranded) lines.push('nothing is taking turns: `lane turns` starts it')
    if (!lines.length) lines.push('nothing verifying and nobody waiting')
    return lines
}

// ---------------------------------------------------------------------------
// asking
// ---------------------------------------------------------------------------

/**
 * A ticket for a lane's verifying, `{ ticket, again }`: a new one at the back, or the one already waiting for this lane,
 * which keeps its place and takes these arguments (`again`). One being verified now is not that ticket: its commit may
 * be older than what is asked for, so a new one waits behind it.
 */
export const ask = ({ repo, slug, lane, worktree, args = [], env = process.env, now = Date.now() }) => {
    const waiting = ticketsOf(env).find((ticket) => ticket.repo === repo && ticket.lane === lane)
    const dir = turnsDir(env)
    if (waiting) {
        const again = { ...waiting, args, askedAgainAt: now, asker: process.pid }
        writeJson(path.join(ticketsDir(dir), `${waiting.id}.json`), again)
        return { ticket: again, again: true }
    }
    const ticket = { id: mintTicketId(lane), repo, slug, lane, worktree, args, queuedAt: now, asker: process.pid, host: os.hostname() }
    writeJson(path.join(ticketsDir(dir), `${ticket.id}.json`), ticket)
    return { ticket, again: false }
}

/**
 * The runner, made sure of: nothing where one is there, else one started detached (its own process group, so a session
 * that ends takes nothing of it with it), writing to the turns folder's runner.log. `{ pid, started }`.
 */
export const startRunner = ({ env = process.env, node = process.execPath, kit = PACKAGE_ROOT } = {}) => {
    const runner = runnerOf(env)
    if (runner?.alive) return { pid: runner.pid, started: false }
    const dir = turnsDir(env)
    fs.mkdirSync(dir, { recursive: true })
    const logFile = path.join(dir, 'runner.log')
    try { if (fs.statSync(logFile).size > RUNNER_LOG_MOST) fs.renameSync(logFile, `${logFile}.1`) } catch { /* none yet */ }
    const out = fs.openSync(logFile, 'a')
    try {
        const child = spawn(node, [path.join(kit, 'dev', 'turns.mjs'), 'run'], { cwd: dir, detached: true, stdio: ['ignore', out, out], env })
        child.unref()
        return { pid: child.pid, started: true }
    } finally {
        fs.closeSync(out)
    }
}

/**
 * Let a lane's turn go: its waiting ticket taken away, or, where it holds the turn for its landing, the hold ended. A
 * verifying under way is not stopped: it ends by itself, and stopping it halfway would leave its tests' containers to
 * whatever they were doing. `{ dropped, letGo, running }`.
 */
export const letGo = ({ repo, lane, env = process.env }) => {
    const dir = turnsDir(env)
    const said = { dropped: 0, letGo: false, running: false }
    for (const ticket of ticketsOf(env).filter((one) => one.repo === repo && one.lane === lane)) {
        fs.rmSync(path.join(ticketsDir(dir), `${ticket.id}.json`), { force: true })
        said.dropped++
    }
    const turn = turnOf(env)
    if (turn?.ticket.repo === repo && turn.ticket.lane === lane) {
        if (turn.phase === 'landing') {
            writeJson(letGoFile(dir), { id: turn.ticket.id, at: Date.now() })
            said.letGo = true
        } else {
            said.running = true
        }
    }
    return said
}

// ---------------------------------------------------------------------------
// the order
// ---------------------------------------------------------------------------

/**
 * The ticket to run next: the first asked whose lane is not held behind another lane that has a ticket of its own.
 * `behind(ticket)` names, of the ticket's own checkout, the lanes the landing order puts before it.
 */
export const pickNext = (tickets, behind) => {
    for (const ticket of tickets) {
        const ahead = behind(ticket)
        const waitsFor = tickets.find((other) => other !== ticket && other.repo === ticket.repo && ahead.includes(other.lane))
        if (!waitsFor) return ticket
    }
    return tickets[0] ?? null
}

/** For each checkout with two tickets or more, its landing order: which lanes each lane is held behind. */
const behindOf = (tickets, log) => {
    const plans = new Map()
    for (const repo of new Set(tickets.map((ticket) => ticket.repo))) {
        if (tickets.filter((ticket) => ticket.repo === repo).length < 2) continue
        try {
            const config = loadConfig(repo)
            const plan = planQueue(repo, lanesOf(repo, config.integrationBranch).filter((lane) => lane.exists), config)
            const position = new Map(plan.entries.map((entry) => [entry.name, entry.position ?? 0]))
            plans.set(repo, new Map(plan.entries.map((entry) => [entry.name,
                entry.verdict === 'hold the gate'
                    ? entry.collisions.map((collision) => collision.lane).filter((other) => (position.get(other) ?? 0) < (entry.position ?? 0))
                    : []])))
        } catch (error) {
            log(`could not read ${repo}'s landing order, so its tickets go first asked: ${error.message}`)
        }
    }
    return (ticket) => plans.get(ticket.repo)?.get(ticket.lane) ?? []
}

// ---------------------------------------------------------------------------
// the runner
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const gitIn = (cwd, args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } })
    return { ok: result.status === 0, out: (result.stdout ?? '').trim() }
}

/** The runner's lock: taken, or not where a live runner has it. A dead runner's is taken over. */
const takeLock = (dir) => {
    fs.mkdirSync(dir, { recursive: true })
    for (let tries = 0; tries < 5; tries++) {
        try {
            fs.writeFileSync(runnerFile(dir), JSON.stringify({ pid: process.pid, since: Date.now(), host: os.hostname() }), { flag: 'wx' })
            return true
        } catch (error) {
            if (error.code !== 'EEXIST') throw error
        }
        const held = readJson(runnerFile(dir))
        if (held && alive(held.pid)) return false
        fs.rmSync(runnerFile(dir), { force: true })
    }
    return false
}
const releaseLock = (dir) => {
    const held = readJson(runnerFile(dir))
    if (held?.pid === process.pid) fs.rmSync(runnerFile(dir), { force: true })
}

/** A full suite of this checkout's under way on main (full.mjs writes it down as `running`, with its process). */
const fullUnderWay = (repo) => {
    try {
        return listRuns(repo).find((run) => run.kind === 'full' && run.result === 'running' && (!run.host || run.host === os.hostname()) && alive(run.pid)) ?? null
    } catch {
        return null
    }
}

/** The banner a verifying ends on, "FAILED · rebase · 3s", from its log: what a person reads of how it ended. */
// eslint-disable-next-line no-control-regex
const stripAnsi = (text) => text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
export const bannerOf = (text) => {
    const found = [...stripAnsi(text).matchAll(/^ {2}(VERIFIED|FAILED|INCOMPLETE) {2}·  (.+)$/gm)].pop()
    return found ? `${found[1]} · ${found[2].trim()}` : null
}

const keepLogs = (dir) => {
    let names
    try { names = fs.readdirSync(dir).filter((name) => name.endsWith('.log')).sort() } catch { return }
    for (const name of names.slice(0, Math.max(0, names.length - LOGS_KEPT))) fs.rmSync(path.join(dir, name), { force: true })
}

/** One turn: the ticket's verifying run as the lane's own command would run it, then, on a green, its landing waited for. */
const take = async (ticket, { dir, env, node, kit, log }) => {
    fs.rmSync(path.join(ticketsDir(dir), `${ticket.id}.json`), { force: true })
    fs.mkdirSync(logsDir(dir), { recursive: true })
    keepLogs(logsDir(dir))
    const logFile = path.join(logsDir(dir), `${ticket.id}.log`)
    const startedAt = Date.now()
    writeJson(turnFile(dir), { runner: process.pid, ticket, phase: 'verifying', startedAt, log: logFile })
    log(`${ticket.slug}/${ticket.lane}: verifying${ticket.args.length ? ` (${ticket.args.join(' ')})` : ''}`)

    let code = null
    if (!fs.existsSync(ticket.worktree)) {
        fs.writeFileSync(logFile, `${ticket.worktree} is gone, so there is nothing to verify.\n`)
    } else {
        const out = fs.openSync(logFile, 'a')
        try {
            const child = spawn(node, [path.join(kit, 'dev', 'gate.mjs'), ...ticket.args], {
                cwd: ticket.worktree, stdio: ['ignore', out, out],
                // LANEKIT_TURN: this is the turn, so the gate runs at once rather than asking for one.
                env: { ...env, LANEKIT_TURN: ticket.id, GIT_TERMINAL_PROMPT: '0' }
            })
            code = await new Promise((resolve) => {
                child.on('error', () => resolve(-1))
                child.on('close', (exit) => resolve(exit ?? -1))
            })
        } finally {
            fs.closeSync(out)
        }
    }

    let text = ''
    try { text = fs.readFileSync(logFile, 'utf8') } catch { /* nothing written */ }
    let run = null
    try { run = ticket.worktree && fs.existsSync(ticket.worktree) ? runSince(ticket.worktree, startedAt) : null } catch { /* no runs folder */ }
    const sha = fs.existsSync(ticket.worktree) ? gitIn(ticket.worktree, ['rev-parse', 'HEAD']).out || null : null
    const ended = { ticket, code, startedAt, endedAt: Date.now(), sha, said: bannerOf(text), run: run?.id ?? null, log: logFile }
    writeJson(path.join(endedDir(dir), `${laneKey(ticket.repo, ticket.slug, ticket.lane)}.json`), ended)
    log(`${ticket.slug}/${ticket.lane}: ${ended.said ?? `ended, exit ${code}`}`)

    // Held for its landing: only a green that certifies the commit (a narrowed run, --fast, certifies nothing).
    let turns = null
    try { turns = turnsOf(loadConfig(ticket.repo)) } catch { /* its config is gone: no hold */ }
    const certifies = code === 0 && run?.result === 'passed' && !run.narrowed && run.sha === sha
    if (!certifies || !turns?.landWithin) return
    const until = Date.now() + turns.landWithin * minuteMs(env)
    writeJson(turnFile(dir), { runner: process.pid, ticket, phase: 'landing', startedAt, sha, until, log: logFile })
    log(`${ticket.slug}/${ticket.lane}: green on ${sha.slice(0, 10)}, held for its landing until ${new Date(until).toISOString()}`)
    let base = 'main'
    try { base = loadConfig(ticket.repo).integrationBranch } catch { /* as main */ }
    let why = null
    while (!why) {
        const letGoNow = readJson(letGoFile(dir))
        if (letGoNow?.id === ticket.id) { fs.rmSync(letGoFile(dir), { force: true }); why = 'let go' }
        else if (spawnSync('git', ['merge-base', '--is-ancestor', sha, base], { cwd: ticket.repo }).status === 0) why = 'landed'
        else if (!fs.existsSync(ticket.worktree)) why = 'its folder is gone'
        else if (gitIn(ticket.worktree, ['rev-parse', 'HEAD']).out !== sha) why = 'its commit moved'
        else if (Date.now() >= until) why = `not landed within ${turns.landWithin} minute${turns.landWithin === 1 ? '' : 's'}`
        else await sleep(Math.min(pollMs(env), Math.max(50, until - Date.now())))
    }
    writeJson(path.join(endedDir(dir), `${laneKey(ticket.repo, ticket.slug, ticket.lane)}.json`), { ...ended, held: { until, ended: Date.now(), why } })
    log(`${ticket.slug}/${ticket.lane}: hold ended, ${why}`)
}

/**
 * The runner's whole life: take the lock, take turns until no ticket is left, let the lock go. A ticket asked for just as
 * it lets go is not stranded: the asker found the lock held and started nobody, so the runner looks once more after
 * letting go, and takes the lock again if there is one. Resolves once it has nothing left to do, or another runner has it.
 */
export const runRunner = async ({ env = process.env, node = process.execPath, kit = PACKAGE_ROOT, log = (line) => console.log(`[turns ${new Date().toISOString()}] ${line}`) } = {}) => {
    const dir = turnsDir(env)
    if (!takeLock(dir)) { log('another runner is taking the turns'); return }
    try {
        for (;;) {
            const tickets = ticketsOf(env)
            if (!tickets.length) {
                fs.rmSync(turnFile(dir), { force: true })
                releaseLock(dir)
                if (!ticketsOf(env).length || !takeLock(dir)) return
                continue
            }
            const next = pickNext(tickets, behindOf(tickets, log))
            const full = fullUnderWay(next.repo)
            if (full) {
                // Shown as the turn, so a person reads why nothing is being verified: the project's own full suite.
                writeJson(turnFile(dir), { runner: process.pid, ticket: { repo: next.repo, slug: next.slug, lane: 'the full suite on main' }, phase: 'full', startedAt: Date.parse(full.startedAt) || Date.now() })
                log(`${next.slug}/${next.lane} waits for ${next.slug}'s full suite, under way in process ${full.pid}`)
                while (fullUnderWay(next.repo)) await sleep(pollMs(env))
                continue
            }
            await take(next, { dir, env, node, kit, log })
            fs.rmSync(turnFile(dir), { force: true })
        }
    } finally {
        fs.rmSync(turnFile(dir), { force: true })
        releaseLock(dir)
    }
}

// ---------------------------------------------------------------------------
// following a ticket
// ---------------------------------------------------------------------------

/**
 * Wait for a ticket's turn, saying its place whenever that changes, then show its verifying as it runs, from its log,
 * and resolve to how it ended (its exit code). A runner gone while the ticket waits is started again. Leaving this takes
 * nothing out of the queue: the ticket is run all the same.
 */
export const follow = async ({ ticket, env = process.env, node = process.execPath, kit = PACKAGE_ROOT, say = console.log, write = (text) => process.stdout.write(text) }) => {
    let offset = 0
    let placeSaid = null
    let missing = 0
    const show = (file) => {
        let text = ''
        try {
            const fd = fs.openSync(file, 'r')
            try {
                const size = fs.fstatSync(fd).size
                if (size > offset) {
                    const buffer = Buffer.alloc(size - offset)
                    fs.readSync(fd, buffer, 0, buffer.length, offset)
                    offset = size
                    text = buffer.toString('utf8')
                }
            } finally {
                fs.closeSync(fd)
            }
        } catch { /* not written yet */ }
        if (text) write(text)
    }
    for (;;) {
        const ended = endedOf(ticket, env)
        if (ended?.ticket?.id === ticket.id) {
            if (ended.log) show(ended.log)
            return ended.code ?? 1
        }
        const turn = turnOf(env)
        if (turn?.ticket?.id === ticket.id) {
            if (placeSaid !== 'turn') { say('its turn: verifying now'); placeSaid = 'turn' }
            show(turn.log)
        } else {
            const waiting = ticketsOf(env)
            const at = waiting.findIndex((one) => one.id === ticket.id)
            if (at < 0) {
                // Between its ticket going and its turn being written, or its ending: asked again before believing it gone.
                if (++missing > 20) { say('its ticket is gone, and no turn of it ended: `lane turns drop` took it, or the turns folder was cleared'); return 1 }
            } else {
                missing = 0
                const runner = runnerOf(env)
                if (!runner?.alive) startRunner({ env, node, kit })
                const ahead = !turn ? null
                    : turn.phase === 'full' ? `${turn.ticket.slug}'s full suite on main, under way`
                        : `${nameOf(turn.ticket, ticket.repo)} ${turn.phase === 'landing' ? 'held for its landing' : 'verifying'}`
                const words = `waiting for its turn: ${ordinal(at + 1)} in line${ahead ? `, after ${ahead}` : ''}${at ? ` and ${waiting.slice(0, at).map((one) => nameOf(one, ticket.repo)).join(', ')}` : ''}`
                if (words !== placeSaid) { say(words); placeSaid = words }
            }
        }
        await sleep(Math.min(500, pollMs(env)))
    }
}
