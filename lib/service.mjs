/**
 * The lanes, as a service: what the lanes page asks, and what its buttons run, whoever
 * carries the asking. `lane web` carries it over HTTP to a browser (dev/web.mjs); the
 * editor's extension carries it by message to the same page inside VS Code, and asks it
 * besides for the files a commit or a lane changed, which it opens as diffs
 * (vscode/host.mjs). One set of rules for both, so a refusal reads the same in either.
 *
 * EVERY BUTTON IS A COMMAND THAT ALREADY EXISTS. New is `lane new`, Gate is the lane's
 * `gate`, Land is `lane land`, Sweep is `lane sweep`, run exactly as a terminal would run
 * them, their output kept for whoever shows it. Nothing here merges, removes or decides on
 * its own account, so a refusal is the command's own refusal, word for word. Land and
 * Sweep are asked with `--dry-run` first by the page. Nothing pushes but Push, and a push that would
 * replace origin's copy is refused until asked again with `--force-with-lease`. Repositories are fetched
 * by themselves while a page is open (fetchQuietly): origin's refs move, nothing else.
 *
 * WHAT IT WILL NOT DO. Run two commands at once in one repository, because lane commands
 * read the worktrees and the ports and then act on what they read. Sweep a lane that has
 * not landed or that has uncommitted changes, whatever the request says, judged on a
 * fresh reading and not a remembered one: `git worktree remove --force` takes uncommitted
 * work with it. Read a file outside a repository it found, or at anything but a commit.
 *
 * No dependency: node's own modules and the files beside this one.
 */

import { execFile, spawn, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import os from 'node:os'
import path from 'node:path'
import { Worker } from 'node:worker_threads'

import { agentsIn } from './agents.mjs'
import { PACKAGE_ROOT } from './config.mjs'
import { isUnder } from './lanes.mjs'
import { readAll } from './read.mjs'
import { testsShown } from './results.mjs'
import { runSince } from './runs.mjs'
import { SPINE_MOST, SPINE_PAGE, withoutLanesIn } from './state.mjs'

const OUTPUT_CAP = 512 * 1024
const KEEP_JOBS = 30
const SHOW_CAP = 64 * 1024 * 1024
const NAME = /^[a-z0-9][a-z0-9-]*$/
const REF = /^[A-Za-z0-9._/][A-Za-z0-9._/-]*$/
const SHA = /^[0-9a-f]{4,64}$/
// A reviewer: a GitHub login, or an org's team as org/team.
const REVIEWER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\/[A-Za-z0-9._-]{1,100})?$/

// eslint-disable-next-line no-control-regex
const stripAnsi = (text) => text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')

/** The files a press names, each one of `known` (a lane's uncommitted files, or its conflicts): none means every file. */
const filesOf = (request, known) => {
    if (request.paths === undefined || request.paths === null) return { paths: [] }
    if (!Array.isArray(request.paths) || request.paths.length > 100) return { error: 'the files are a list of at most a hundred' }
    const paths = request.paths.map(String)
    const unknown = paths.filter((file) => !(known ?? []).some((change) => change.path === file))
    if (unknown.length) return { error: `not among the lane's files: ${unknown.slice(0, 3).join(', ')}` }
    return { paths: [...new Set(paths)] }
}
const QUEUE_CAP = 5

/** Why a review of somebody's pull request is not treated as one's own lane, and what to do instead. */
const reviewWords = (lane, what, instead) => `${lane.name} is a review of #${lane.review}, somebody else's work, so it is not ${what}: ${instead}`

/** Why a lane whose pull request was merged takes no more: what it would make would be in no pull request. */
const mergedWords = (lane, what) => `#${lane.pull.number} was merged on GitHub, so ${what} would be in no pull request: ` +
    `move the work to a new lane instead (Move to a new lane…, or lane new <name> --carry --from ${lane.name})`

const summary = (job) => ({
    id: job.id, verb: job.verb, repo: job.repo, lane: job.lane, dryRun: job.dryRun,
    command: job.command, state: job.state, code: job.code, queuedAt: job.queuedAt ?? null,
    startedAt: job.startedAt, endedAt: job.endedAt, step: job.step ?? null,
    // Where a gate is: rebasing, running its tier's tests (the tier, by number and label), recording the result.
    ...(job.verify ? { verify: job.verify } : {}),
    // A gate's tests, as its run recorded them, once it ends: only where they wrote JUnit (results.mjs).
    ...(job.tests ? { tests: job.tests } : {})
})

// A gate says what it is doing in lines of its own ("[verify  12s] running ./check…", [gate …] from an older lanekit):
// the newest is the step.
// eslint-disable-next-line no-control-regex
const GATE_STEP = /^\[(?:verify|gate)\s+\d+s\]\s+(.+)$/gm
// And which of its three parts that step is in: rebasing until it names the tier it runs, then that tier's tests, then
// writing the result down.
const GATE_TIER = /^tier (\d+): (.+)$/
const verifyAt = (verify, step) => {
    const tier = GATE_TIER.exec(step)
    if (tier) return { phase: 'tests', tier: Number(tier[1]), label: tier[2] }
    if (step.startsWith('recording the result')) return { ...verify, phase: 'record' }
    return verify
}

const refuse = (status, message) => ({ status, body: { error: message } })

const git = (cwd, args, { buffer = false } = {}) => new Promise((resolve) => {
    execFile('git', args, {
        cwd, encoding: buffer ? 'buffer' : 'utf8', maxBuffer: SHOW_CAP,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
    }, (error, stdout) => resolve({ ok: !error, out: stdout }))
})

/** `git … --name-status -z`, as `{ status, path, from? }`: A, M, D, R (with `from`), C, T. */
export const parseNameStatus = (out) => {
    const parts = out.split('\0')
    const files = []
    for (let i = 0; i < parts.length;) {
        const status = parts[i++]
        if (!status) continue
        const code = status[0]
        if (code === 'R' || code === 'C') {
            const from = parts[i++]
            files.push({ status: code, path: parts[i++], from })
        } else {
            files.push({ status: code, path: parts[i++] })
        }
    }
    return files.filter((file) => file.path)
}

/** A path inside a repository as git names it: relative, forward, never climbing out. */
const safeRel = (rel) => typeof rel === 'string' && rel.length > 0 && !path.isAbsolute(rel) &&
    !rel.split(/[\\/]/).includes('..') && !rel.includes('\0')

/** Readings in a worker thread, one at a time; a worker that dies is replaced at the next ask. */
const workerReader = () => {
    let worker = null
    let sequence = 0
    const waiting = new Map()
    const start = () => {
        worker = new Worker(new URL('./read-worker.mjs', import.meta.url))
        worker.unref()
        worker.on('message', ({ id, repos, reviews, error }) => {
            const ask = waiting.get(id)
            if (!ask) return
            waiting.delete(id)
            if (error) ask.reject(new Error(error)); else ask.resolve({ repos, reviews })
        })
        const lost = (why) => {
            for (const ask of waiting.values()) ask.reject(new Error(`the lanes reader stopped: ${why}`))
            waiting.clear()
            worker = null
        }
        worker.on('error', (error) => lost(error.message))
        worker.on('exit', (code) => lost(`exit ${code}`))
    }
    return {
        read: (dirs, forget = [], depths = {}) => new Promise((resolve, reject) => {
            if (!worker) start()
            const id = ++sequence
            waiting.set(id, { resolve, reject })
            worker.postMessage({ id, dirs, forget, depths })
        }),
        dispose: () => { worker?.terminate(); worker = null }
    }
}

/**
 * A service over the repositories in `dirs` (see state.mjs, findRepos, for what is found).
 *
 *   reader   'inline' reads in this thread; 'worker' in a worker thread, for a host that
 *            must never wait (the editor's).
 *   node     what runs lane.mjs and gate.mjs. Inside an editor's own process that binary is
 *            Electron, which runs a script as node only when told to.
 *   home     this person's home folder, which the page says paths from (~/code/api).
 */
/** A signal to a process and all it started (its group), or to it alone where it has no group of its own. */
const signalGroup = (child, signal) => {
    try { process.kill(-child.pid, signal) } catch { try { child.kill(signal) } catch { /* gone already */ } }
}

export const createService = ({ dirs = [], reader = 'inline', packageRoot = PACKAGE_ROOT, node = process.execPath, agentsDir, home = os.homedir() } = {}) => {
    const LANE = path.join(packageRoot, 'dev', 'lane.mjs')
    const GATE = path.join(packageRoot, 'dev', 'gate.mjs')
    const ADOPT = path.join(packageRoot, 'bin', 'adopt.mjs')
    // lanekit's own commit. A copy shared between users (one checkout, mounted read-only into every
    // workspace) belongs to somebody else, which git refuses to read unless told this folder is safe.
    const kitResult = spawnSync('git', ['-c', `safe.directory=${packageRoot}`, 'rev-parse', '--short', 'HEAD'], { cwd: packageRoot, encoding: 'utf8' })
    const kit = kitResult.status === 0 ? kitResult.stdout.trim() : null
    const electron = node === process.execPath && Boolean(process.versions.electron)

    const events = new EventEmitter()
    const jobs = new Map()
    const children = new Map()     // a running job's id -> its process, to be stopped where it is
    const busy = new Map()
    let sequence = 0
    let roots = [...dirs]
    // `at` when the last reading ended, `from` when it began: what it says is true as of `from` at the earliest, so a job
    // that ended after `from` may not be in it.
    let last = { at: 0, from: 0, repos: [], reviews: [] }

    const worker = reader === 'worker' ? workerReader() : null
    // Asks that arrive while a reading is out share it: the second asker wants what is
    // there now, and the reading under way is about now.
    let inFlight = null
    // Repositories whose GitHub answers went stale here (a push, a pull request): asked again at the next reading.
    const forget = new Set()
    // How far down its integration branch's line each repository is read, by its path, where a page asked further back
    // (history): kept for every page this service answers, until a page asks for the newest alone again.
    const depths = new Map()
    let inFlightFrom = 0
    const readNow = () => {
        if (inFlight) return inFlight
        const from = inFlightFrom = Date.now()
        const asked = roots.slice()
        const stale = [...forget]
        forget.clear()
        const deep = Object.fromEntries(depths)
        inFlight = (worker ? worker.read(asked, stale, deep) : Promise.resolve().then(() => readAll(asked, stale, deep)))
            .then(({ repos, reviews }) => { last = { at: Date.now(), from, repos, reviews: reviews ?? [] }; return repos })
            .finally(() => { inFlight = null })
        return inFlight
    }
    /** A reading begun at `since` or later: a queued press's turn is planned on what is true after the job before it. */
    const readSince = async (since) => {
        if (inFlight && inFlightFrom < since) await inFlight.catch(() => null)
        return readNow()
    }

    // -----------------------------------------------------------------------
    // jobs: one command at a time per repository, its output kept
    // -----------------------------------------------------------------------

    const shownOf = ({ command, args }) => [command === node ? 'node' : command,
        ...args.map((arg) => arg.startsWith(packageRoot) ? path.relative(packageRoot, arg) : arg)].join(' ')

    /** A job begun now, or a queued one begun when its turn comes: then it keeps the id the page was given. */
    const startJob = ({ repo, verb, lane, dryRun, cwd, command, args }, waited = null) => {
        const id = waited?.id ?? `${Date.now().toString(36)}-${++sequence}`
        const shown = shownOf({ command, args })
        const job = {
            id, verb, repo: repo.id, repoPath: repo.path, lane: lane ?? null, dryRun: Boolean(dryRun),
            command: shown, cwd, state: 'running', code: null, queuedAt: waited?.queuedAt ?? null,
            startedAt: Date.now(), endedAt: null, text: '', dropped: 0, verify: verb === 'gate' ? { phase: 'rebase' } : null
        }
        jobs.set(id, job)
        busy.set(repo.path, id)
        const finished = [...jobs.values()].filter((kept) => kept.state !== 'running')
        for (const old of finished.slice(0, Math.max(0, jobs.size - KEEP_JOBS))) jobs.delete(old.id)

        const append = (chunk) => {
            const text = stripAnsi(chunk.toString('utf8'))
            job.text += text
            if (verb === 'gate') {
                for (const match of text.matchAll(GATE_STEP)) {
                    job.step = match[1].trim()
                    job.verify = verifyAt(job.verify, job.step)
                }
            }
            if (job.text.length > OUTPUT_CAP) {
                const cut = job.text.length - OUTPUT_CAP
                job.text = job.text.slice(cut)
                job.dropped += cut
            }
            events.emit('output', summary(job), text)
        }
        append(`$ ${shown}\n  in ${cwd}\n\n`)

        const child = spawn(command, args, {
            cwd,
            stdio: ['ignore', 'pipe', 'pipe'],
            // A group of its own, so a stop ends what it ran as well (the gate's tests, say), not the command alone.
            detached: process.platform !== 'win32',
            env: {
                ...process.env,
                ...(electron && command === node ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
                // Nothing here has a terminal to answer a question: fail, never wait.
                GIT_TERMINAL_PROMPT: '0',
                GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes'
            }
        })
        children.set(id, child)
        child.stdout.on('data', append)
        child.stderr.on('data', append)
        const finish = (code, note) => {
            if (job.state !== 'running') return
            if (note) append(`\n${note}\n`)
            job.state = 'done'
            job.code = code
            job.endedAt = Date.now()
            if (verb === 'gate') {
                try { job.tests = testsShown(runSince(cwd, job.startedAt)?.tests) } catch { job.tests = null }
            }
            children.delete(id)
            if (busy.get(repo.path) === id) busy.delete(repo.path)
            // A push of main can merge a pull request on GitHub, by bringing its commits there.
            if (verb === 'push' || verb === 'pr' || verb === 'push-main' || verb === 'merge' || verb === 'review') forget.add(repo.path)
            events.emit('done', summary(job))
            void nextInLine(repo.path, job.endedAt)
        }
        child.on('error', (error) => finish(-1, `could not start: ${error.message}`))
        child.on('close', (code, signal) => finish(job.stopping ? 130 : code ?? -1, job.stopping ? 'Stopped here.' : signal ? `ended by ${signal}` : null))
        events.emit('started', summary(job))
        return job
    }

    // -----------------------------------------------------------------------
    // the queue: a press made while its repository is busy waits its turn, as ISL queues its commands
    // -----------------------------------------------------------------------

    const waiting = new Map()   // repo path -> [{ job, request }], in the order pressed
    const finishUnrun = (job, why) => {
        job.state = 'done'
        job.code = -1
        job.endedAt = Date.now()
        job.text = `${why}\n`
        events.emit('done', summary(job))
    }
    const enqueue = (spec, request) => {
        const job = {
            id: `${Date.now().toString(36)}-${++sequence}`, verb: spec.verb, repo: spec.repo.id, repoPath: spec.repo.path,
            lane: spec.lane ?? null, dryRun: Boolean(spec.dryRun), command: shownOf(spec), cwd: spec.cwd,
            state: 'queued', code: null, queuedAt: Date.now(), startedAt: null, endedAt: null, text: '', dropped: 0
        }
        jobs.set(job.id, job)
        const line = waiting.get(spec.repo.path) ?? []
        line.push({ job, request })
        waiting.set(spec.repo.path, line)
        events.emit('queued', summary(job))
        return job
    }
    /** The next press in a repository's line, planned again on a reading taken after the job before it ended. */
    const nextInLine = async (repoPath, since) => {
        const line = waiting.get(repoPath)
        if (!line?.length || busy.has(repoPath)) return
        const { job, request } = line.shift()
        if (!line.length) waiting.delete(repoPath)
        const decided = plan(request, await readSince(since).catch(() => last.repos))
        if (!decided.job) {
            finishUnrun(job, `Not run: when its turn came, ${decided.body?.error ?? 'it could no longer be done'}.`)
            return nextInLine(repoPath, Date.now())
        }
        if (busy.has(repoPath)) { line.unshift({ job, request }); waiting.set(repoPath, line); return }
        startJob(decided.job, job)
    }

    /** What a press would run, or why it may not. Whether its repository is busy is the queue's to say, not this. */
    const plan = (request, repos) => {
        // A repository's first lanes, in one without: adopt's check, or adopt itself and a commit of what it wrote
        // (bin/adopt.mjs, --commit), since a lane starts from a commit. Only a repository found here without lanes.
        if (request.verb === 'adopt') {
            const bare = withoutLanesIn(roots).find((candidate) => candidate.id === request.repo)
            if (!bare) return refuse(404, `there is no repository "${String(request.repo)}" here without lanes`)
            const dryRun = request.dryRun === true
            return { job: { repo: bare, verb: 'adopt', dryRun, cwd: bare.path, command: node, args: [ADOPT, dryRun ? '--check' : '--commit'] } }
        }
        const repo = repos.find((candidate) => candidate.id === request.repo)
        if (!repo) return refuse(404, `there is no repository "${String(request.repo)}" here`)
        if (repo.error) return refuse(409, repo.error)

        const dryRun = request.dryRun === true
        const laneNamed = () => repo.lanes.find((candidate) => candidate.name === request.lane)

        switch (request.verb) {
            case 'new': {
                const name = String(request.name ?? '')
                if (!NAME.test(name)) return refuse(400, 'a lane name is lowercase letters, digits and dashes, starting with a letter or digit')
                if (repo.lanes.some((candidate) => candidate.name === name)) return refuse(409, `there is a lane called ${name} already`)
                // A pull request to review, in a lane of its own (lane new --pr): its head fetched from GitHub.
                if (request.pr !== undefined && request.pr !== null) {
                    const number = Number(request.pr)
                    if (!Number.isInteger(number) || number < 1) return refuse(400, `"${String(request.pr)}" is not a pull request's number`)
                    const there = repo.lanes.find((candidate) => candidate.review === number)
                    if (there) return refuse(409, `#${number} is being reviewed in ${there.name} already`)
                    return { job: { repo, verb: 'new', lane: name, cwd: repo.path, command: node, args: [LANE, 'new', name, '--pr', String(number)] } }
                }
                // Work begun elsewhere, carried into it: what is uncommitted in the main checkout, or in a lane (`from`), and
                // that lane's commits after one (`after`): a lane whose pull request was merged handing on what came since.
                if (request.carry === true) {
                    const from = request.from ? repo.lanes.find((candidate) => candidate.name === request.from) : null
                    if (request.from && !from) return refuse(404, `there is no lane "${String(request.from)}" in ${repo.id}`)
                    if (from && !from.exists) return refuse(409, `${from.name}'s folder is gone`)
                    const where = from ?? repo.main
                    const label = from ? from.name : 'the main checkout'
                    if (where.operation) return refuse(409, `${label} is part-way through a ${where.operation}: finish or abort it first`)
                    if (!from && !repo.main.onIntegration) return refuse(409, `the main checkout is on ${repo.main.branch}, not ${repo.integrationBranch}: its changes are not on ${repo.integrationBranch}'s line`)
                    const files = filesOf(request, where.changes)
                    if (files.error) return refuse(400, files.error)
                    const after = request.after ? String(request.after) : null
                    if (after && (!from || !SHA.test(after))) return refuse(400, `"${after}" is not a commit of a lane to carry from`)
                    if (!where.changes?.length && !after) return refuse(409, `${label} has nothing uncommitted to carry`)
                    return {
                        job: {
                            repo, verb: 'new', lane: name, cwd: repo.path, command: node,
                            args: [LANE, 'new', name, '--carry', ...(from ? ['--from', from.name] : []), ...(after ? ['--after', after] : []), ...(files.paths.length ? ['--', ...files.paths] : [])]
                        }
                    }
                }
                const args = [LANE, 'new', name]
                if (request.base) {
                    const base = String(request.base)
                    if (!REF.test(base) || base.includes('..')) return refuse(400, `"${base}" is not a branch or commit name`)
                    const resolves = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${base}^{commit}`], { cwd: repo.path })
                    if (resolves.status !== 0) return refuse(400, `"${base}" does not name a commit in ${repo.id}`)
                    args.push('--base', base)
                }
                return { job: { repo, verb: 'new', lane: name, cwd: repo.path, command: node, args } }
            }
            case 'gate': {
                const lane = laneNamed()
                if (!lane) return refuse(404, `there is no lane "${String(request.lane)}" in ${repo.id}`)
                if (!lane.exists) return refuse(409, `${lane.name}'s folder is gone`)
                // queue: where the project verifies in turns (gate.turns), ask for the ticket and return at once, so a lane
                // waiting its turn does not hold this repository's other commands (the MCP tool follows the turn itself).
                // A project without turns verifies at once either way.
                return { job: { repo, verb: 'gate', lane: lane.name, cwd: lane.path, command: node, args: [GATE, ...(request.queue === true ? ['--queue'] : [])] } }
            }
            case 'land': {
                const lane = laneNamed()
                if (!lane) return refuse(404, `there is no lane "${String(request.lane)}" in ${repo.id}`)
                // A land merges here, and a main that is never pushed to would keep it here alone, apart from origin's.
                const rule = repo.github?.rules?.push
                if (lane.review) return refuse(409, reviewWords(lane, 'landed from here', 'it lands by its pull request, merged on GitHub once it is approved'))
                if (rule?.allowed === false) return refuse(409, `${rule.why}: a lane lands there by its pull request (Pull request…, then Merge… once it may be merged)`)
                return {
                    job: {
                        repo, verb: 'land', lane: lane.name, dryRun, cwd: repo.path, command: node,
                        args: [LANE, 'land', lane.name, ...(dryRun ? ['--dry-run'] : [])]
                    }
                }
            }
            case 'sweep': {
                const lane = laneNamed()
                if (!lane) return refuse(404, `there is no lane "${String(request.lane)}" in ${repo.id}`)
                if (lane.kind !== 'landed') return refuse(409, `${lane.name} has not landed, so there is nothing to sweep`)
                if (lane.dirty) return refuse(409, `${lane.name} has ${lane.dirty} uncommitted ${lane.dirty === 1 ? 'change' : 'changes'}, which a sweep would delete; commit or move them first`)
                return {
                    job: {
                        repo, verb: 'sweep', lane: lane.name, dryRun, cwd: repo.path, command: node,
                        args: [LANE, 'sweep', lane.name, ...(dryRun ? ['--dry-run'] : [])]
                    }
                }
            }
            case 'rebase': {
                // A lane onto the integration branch; `continue` or `abort` a rebase that stopped on a conflict.
                const lane = laneNamed()
                if (!lane) return refuse(404, `there is no lane "${String(request.lane)}" in ${repo.id}`)
                if (!lane.exists) return refuse(409, `${lane.name}'s folder is gone`)
                const step = request.continue === true ? '--continue' : request.abort === true ? '--abort' : null
                if (step && lane.operation !== 'rebase') return refuse(409, `${lane.name} is not part-way through a rebase`)
                if (!step && lane.operation) return refuse(409, `${lane.name} is part-way through a ${lane.operation}: finish or abort it first`)
                if (!step && lane.dirty) return refuse(409, `${lane.name} has ${lane.dirty} uncommitted ${lane.dirty === 1 ? 'change' : 'changes'}: a rebase replays commits, and these are in none`)
                // Onto a commit of the integration branch's line: a lane dragged onto one on the page.
                const onto = request.onto ? String(request.onto) : null
                if (onto && (step || !SHA.test(onto))) return refuse(400, `"${onto}" is not a commit to rebase onto`)
                if (onto && !repo.spine.some((commit) => commit.sha === onto || commit.short === onto)) return refuse(400, `${onto.slice(0, 7)} is not one of ${repo.integrationBranch}'s commits shown`)
                return { job: { repo, verb: 'rebase', lane: lane.name, cwd: repo.path, command: node, args: [LANE, 'rebase', lane.name, ...(step ? [step] : []), ...(onto ? ['--onto', onto] : [])] } }
            }
            case 'push': {
                const lane = laneNamed()
                if (!lane) return refuse(404, `there is no lane "${String(request.lane)}" in ${repo.id}`)
                if (!lane.exists) return refuse(409, `${lane.name}'s folder is gone`)
                if (lane.operation) return refuse(409, `${lane.name} is part-way through a ${lane.operation}: finish or abort it first`)
                if (lane.pull?.state === 'MERGED') return refuse(409, mergedWords(lane, 'what is pushed to its branch now'))
                if (lane.review) return refuse(409, reviewWords(lane, 'pushed', 'say what should change in the review, and its author pushes it'))
                // Never over somebody else's commits, whatever the lease says: LaneKit fetches every few minutes.
                if (request.force === true && lane.upstream?.foreign) return refuse(409, `${lane.upstream.name} has ${lane.upstream.foreign} ${lane.upstream.foreign === 1 ? 'commit' : 'commits'} that ${lane.upstream.foreign === 1 ? 'is' : 'are'} not ${lane.name}'s: somebody pushed to it, and replacing it would lose ${lane.upstream.foreign === 1 ? 'it' : 'them'}`)
                return { job: { repo, verb: 'push', lane: lane.name, cwd: repo.path, command: node, args: [LANE, 'push', lane.name, ...(request.force === true ? ['--force-with-lease'] : [])] } }
            }
            case 'merge': {
                // A lane's pull request, merged on GitHub: gh, and GitHub's own rules, judge whether it may be.
                const lane = laneNamed()
                if (!lane) return refuse(404, `there is no lane "${String(request.lane)}" in ${repo.id}`)
                if (!lane.exists) return refuse(409, `${lane.name}'s folder is gone`)
                if (lane.pull?.state !== 'OPEN') return refuse(409, `${lane.name} has no open pull request to merge`)
                if (lane.pull.draft) return refuse(409, `#${lane.pull.number} is a draft: Ready for review first`)
                return { job: { repo, verb: 'merge', lane: lane.name, cwd: repo.path, command: node, args: [LANE, 'merge', lane.name] } }
            }
            case 'push-main': {
                // The integration branch, sent on: only a fast-forward, and never where GitHub said it is not pushed
                // to straight (the command asks GitHub again before it pushes, and refuses in the same words).
                const base = repo.integrationBranch
                const up = repo.main?.upstream
                const rule = repo.github?.rules?.push
                if (!up) return refuse(409, `${base} has no upstream to push to`)
                if (rule?.allowed === false) return refuse(409, `${rule.why}, so it is not pushed to straight from here`)
                if (up.ahead && up.behind) return refuse(409, `${base} and ${up.name} have diverged: that needs a person, not a push`)
                if (up.behind) return refuse(409, `${up.name} has commits ${base} does not: pull first`)
                if (!up.ahead) return refuse(409, `${up.name} has everything ${base} has`)
                return { job: { repo, verb: 'push-main', cwd: repo.path, command: node, args: [LANE, 'push', '--main'] } }
            }
            case 'pr': {
                // Open one (a draft, asked; pushed first, asked), ask reviewers of one, or make a draft ready for review.
                const lane = laneNamed()
                if (!lane) return refuse(404, `there is no lane "${String(request.lane)}" in ${repo.id}`)
                if (!lane.exists) return refuse(409, `${lane.name}'s folder is gone`)
                if (lane.review) return refuse(409, reviewWords(lane, 'given a pull request of its own', 'it is one already'))
                const reviewers = request.reviewers ?? []
                if (!Array.isArray(reviewers) || reviewers.length > 10) return refuse(400, 'the reviewers are a list of at most ten')
                const odd = reviewers.map(String).find((reviewer) => !REVIEWER.test(reviewer))
                if (odd) return refuse(400, `"${odd}" is not a GitHub login, or an org/team`)
                if (request.ready === true && lane.pull?.state === 'OPEN' && !lane.pull.draft) return refuse(409, `${lane.name}'s pull request is ready for review already`)
                const args = [LANE, 'pr', lane.name,
                    ...(request.draft === true ? ['--draft'] : []), ...(request.ready === true ? ['--ready'] : []), ...(request.push === true ? ['--push'] : []),
                    ...(reviewers.length ? ['--reviewer', reviewers.map(String).join(',')] : [])]
                return { job: { repo, verb: 'pr', lane: lane.name, cwd: repo.path, command: node, args } }
            }
            case 'pull': {
                // Main fast-forwarded to origin's, or with a lane named, that lane to its own copy there.
                if (!request.lane) return { job: { repo, verb: 'pull', cwd: repo.path, command: node, args: [LANE, 'pull'] } }
                const lane = laneNamed()
                if (!lane) return refuse(404, `there is no lane "${String(request.lane)}" in ${repo.id}`)
                if (!lane.exists) return refuse(409, `${lane.name}'s folder is gone`)
                if (lane.operation) return refuse(409, `${lane.name} is part-way through a ${lane.operation}: finish or abort it first`)
                if (!lane.upstream) return refuse(409, `${lane.name} is not pushed, so origin has nothing of it to pull`)
                return { job: { repo, verb: 'pull', lane: lane.name, cwd: repo.path, command: node, args: [LANE, 'pull', lane.name] } }
            }
            case 'commit': {
                // What is uncommitted in a lane, every file or those named, as a commit of its own or into its newest
                // (`amend`); `amend` with a message and nothing uncommitted rewords the newest.
                const lane = laneNamed()
                if (!lane) return refuse(404, `there is no lane "${String(request.lane)}" in ${repo.id}`)
                if (!lane.exists) return refuse(409, `${lane.name}'s folder is gone`)
                if (lane.operation) return refuse(409, `${lane.name} is part-way through a ${lane.operation}: resolve and continue it instead`)
                if (lane.pull?.state === 'MERGED') return refuse(409, mergedWords(lane, 'a commit here'))
                const amend = request.amend === true
                const message = String(request.message ?? '').trim()
                // A new message for the newest commit alone, whatever is uncommitted.
                if (request.reword === true) {
                    if (!message) return refuse(400, 'a reword needs the new message')
                    if (message.length > 5000 || message.includes('\0')) return refuse(400, 'that message is not one git can take')
                    if (!lane.ahead) return refuse(409, `${lane.name} has no commit of its own to reword`)
                    if (request.paths?.length) return refuse(400, 'a reword changes the message only')
                    return { job: { repo, verb: 'commit', lane: lane.name, cwd: repo.path, command: node, args: [LANE, 'commit', lane.name, '--reword', '-m', message] } }
                }
                if (!amend && !message) return refuse(400, 'a commit needs a message')
                if (message.length > 5000 || message.includes('\0')) return refuse(400, 'that message is not one git can take')
                if (amend && !lane.ahead) return refuse(409, `${lane.name} has no commit of its own to amend`)
                if (!amend && !lane.dirty) return refuse(409, `${lane.name} has nothing uncommitted`)
                if (amend && !lane.dirty && !message) return refuse(409, `${lane.name} has nothing uncommitted to amend with; a new message rewords its newest commit`)
                const files = filesOf(request, lane.changes)
                if (files.error) return refuse(400, files.error)
                return {
                    job: {
                        repo, verb: 'commit', lane: lane.name, cwd: repo.path, command: node,
                        args: [LANE, 'commit', lane.name, ...(amend ? ['--amend'] : []), ...(message ? ['-m', message] : []), ...(files.paths.length ? ['--', ...files.paths] : [])]
                    }
                }
            }
            case 'uncommit': {
                // The lane's newest commit taken back out, what it changed left uncommitted.
                const lane = laneNamed()
                if (!lane) return refuse(404, `there is no lane "${String(request.lane)}" in ${repo.id}`)
                if (!lane.exists) return refuse(409, `${lane.name}'s folder is gone`)
                if (lane.operation) return refuse(409, `${lane.name} is part-way through a ${lane.operation}: finish or abort it first`)
                if (!lane.ahead) return refuse(409, `${lane.name} has no commit of its own to uncommit`)
                return { job: { repo, verb: 'uncommit', lane: lane.name, cwd: repo.path, command: node, args: [LANE, 'uncommit', lane.name] } }
            }
            case 'discard': {
                // What is uncommitted in the files named, thrown away. Never every file by default: the page names them.
                // With `main`, the main checkout's own, which is what keeps it from taking a land or a pull.
                if (request.main === true) {
                    if (repo.main.operation) return refuse(409, `the main checkout is part-way through a ${repo.main.operation}: finish or abort it first`)
                    const files = filesOf(request, repo.main.changes)
                    if (files.error) return refuse(400, files.error)
                    if (!files.paths.length) return refuse(400, 'a discard names the files it throws away')
                    return { job: { repo, verb: 'discard', cwd: repo.path, command: node, args: [LANE, 'discard', '--main', '--', ...files.paths] } }
                }
                const lane = laneNamed()
                if (!lane) return refuse(404, `there is no lane "${String(request.lane)}" in ${repo.id}`)
                if (!lane.exists) return refuse(409, `${lane.name}'s folder is gone`)
                if (lane.operation) return refuse(409, `${lane.name} is part-way through a ${lane.operation}: finish or abort it first`)
                const files = filesOf(request, lane.changes)
                if (files.error) return refuse(400, files.error)
                if (!files.paths.length) return refuse(400, 'a discard names the files it throws away')
                return { job: { repo, verb: 'discard', lane: lane.name, cwd: repo.path, command: node, args: [LANE, 'discard', lane.name, '--', ...files.paths] } }
            }
            case 'aside': case 'resume': {
                // A lane set aside, or brought back: a word of the person's, kept in the clone's git settings.
                const lane = laneNamed()
                if (!lane) return refuse(404, `there is no lane "${String(request.lane)}" in ${repo.id}`)
                if (request.verb === 'aside' && lane.aside) return refuse(409, `${lane.name} is set aside already`)
                if (request.verb === 'resume' && !lane.aside) return refuse(409, `${lane.name} is not set aside`)
                return { job: { repo, verb: request.verb, lane: lane.name, cwd: repo.path, command: node, args: [LANE, request.verb, lane.name] } }
            }
            case 'drop': {
                // A lane no longer wanted: its folder removed and its branch kept. Never one with work in no commit.
                const lane = laneNamed()
                if (!lane) return refuse(404, `there is no lane "${String(request.lane)}" in ${repo.id}`)
                if (!lane.exists) return refuse(409, `${lane.name}'s folder is gone already: git worktree prune, in the main checkout, clears it away`)
                if (lane.operation) return refuse(409, `${lane.name} is part-way through a ${lane.operation}: abort or continue it first`)
                if (lane.dirty) return refuse(409, `${lane.name} has ${lane.dirty} uncommitted ${lane.dirty === 1 ? 'change' : 'changes'}, which would go with its folder; commit or discard them first`)
                return { job: { repo, verb: 'drop', lane: lane.name, dryRun, cwd: repo.path, command: node, args: [LANE, 'drop', lane.name, ...(dryRun ? ['--dry-run'] : [])] } }
            }
            case 'resolve': {
                // Files of a rebase stopped on a conflict, marked resolved once nothing in them still marks a conflict.
                const lane = laneNamed()
                if (!lane) return refuse(404, `there is no lane "${String(request.lane)}" in ${repo.id}`)
                if (lane.operation !== 'rebase') return refuse(409, `${lane.name} is not part-way through a rebase`)
                const files = filesOf(request, (lane.conflicts ?? []).map((file) => ({ path: file })))
                if (files.error) return refuse(400, files.error)
                if (!files.paths.length) return refuse(400, 'a resolve names the files it marks')
                return { job: { repo, verb: 'resolve', lane: lane.name, cwd: repo.path, command: node, args: [LANE, 'resolve', lane.name, '--', ...files.paths] } }
            }
            case 'review': {
                // What the reviewer makes of the pull request a review lane holds, said on GitHub: lane review.
                const lane = laneNamed()
                if (!lane) return refuse(404, `there is no lane "${String(request.lane)}" in ${repo.id}`)
                if (!lane.exists) return refuse(409, `${lane.name}'s folder is gone`)
                if (!lane.review) return refuse(409, `${lane.name} is not a review of a pull request: Review in a lane makes one`)
                const verdict = String(request.verdict ?? '')
                if (!['approve', 'request-changes', 'comment'].includes(verdict)) return refuse(400, 'a review approves, requests changes, or comments')
                const body = String(request.body ?? '').trim()
                if (verdict !== 'approve' && !body) return refuse(400, verdict === 'comment' ? 'a comment needs its words' : 'changes requested need saying which')
                if (body.length > 20000 || body.includes('\0')) return refuse(400, 'that review is not one GitHub can take')
                return { job: { repo, verb: 'review', lane: lane.name, cwd: repo.path, command: node, args: [LANE, 'review', lane.name, `--${verdict}`, ...(body ? ['-m', body] : [])] } }
            }
            case 'fetch':
                return { job: { repo, verb: 'fetch', cwd: repo.path, command: 'git', args: ['fetch', '--prune'] } }
            default:
                return refuse(400, `"${String(request.verb)}" is not something this page does`)
        }
    }

    // -----------------------------------------------------------------------
    // what a commit, a lane or a checkout changed, for the editor's diffs
    // -----------------------------------------------------------------------

    // A diff reopened with the window can ask before anything has been read: read first.
    const repoAt = async (repoPath) => {
        if (!last.at) await readNow().catch(() => null)
        return last.repos.find((repo) => repo.path === repoPath && !repo.error) ?? null
    }
    const checkoutsOf = (repo) => [repo.main?.path ?? repo.path, ...repo.lanes.filter((lane) => lane.exists).map((lane) => lane.path)]
    const commitChanges = async (repoPath, sha) => {
        const repo = await repoAt(repoPath)
        if (!repo || !SHA.test(String(sha))) return null
        const parents = await git(repo.path, ['rev-list', '--parents', '-n', '1', sha])
        if (!parents.ok) return null
        const [full, parent] = parents.out.trim().split(/\s+/)
        const args = parent
            ? ['diff-tree', '-r', '-M', '-z', '--name-status', parent, full]
            : ['diff-tree', '--no-commit-id', '--root', '-r', '-z', '--name-status', full]
        const result = await git(repo.path, args)
        return result.ok ? { sha: full, parent: parent ?? null, files: parseNameStatus(result.out) } : null
    }

    // -----------------------------------------------------------------------
    // fetching by itself, while somebody is looking
    // -----------------------------------------------------------------------

    const fetched = new Map()   // repo path -> { at, error }
    let fetching = false
    /**
     * `git fetch --prune` in each repository not fetched for `every`, one at a time and never
     * while a press is running in it: what a person reads as "behind origin" stays true without
     * them asking. It moves only origin's refs: nothing is pulled, merged or pushed. A fetch that
     * fails (no network, no key for the remote) is kept and said, and asked again next time.
     */
    const fetchQuietly = async ({ every = 5 * 60 * 1000 } = {}) => {
        if (fetching) return false
        fetching = true
        let any = false
        try {
            for (const repo of last.repos) {
                if (repo.error || busy.has(repo.path)) continue
                const kept = fetched.get(repo.path)
                if (kept && Date.now() - kept.at < every) continue
                const result = await new Promise((resolve) => execFile('git', ['fetch', '--prune', '--quiet'], {
                    cwd: repo.path, timeout: 60_000,
                    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes' }
                }, (error, stdout, stderr) => resolve(error ? String(stderr || error.message).trim().split('\n').pop().slice(0, 200) : null)))
                fetched.set(repo.path, { at: Date.now(), error: result })
                any = true
            }
        } finally {
            fetching = false
        }
        if (any) events.emit('fetched')
        return any
    }

    const untracked = async (cwd) => {
        const result = await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z'])
        return result.ok ? result.out.split('\0').filter(Boolean).map((rel) => ({ status: 'A', path: rel, untracked: true })) : []
    }

    /**
     * What the page draws, from a reading begun at `at`, with what the last quiet fetch of each repository said. Begun,
     * not ended: the page keeps what a press will do drawn until a reading taken after the press's job ended, and one
     * begun before it and shared since (asks that arrive while a reading is out share it) would have it drop that, then
     * draw the job's result a reading later, the work gone from the page in between.
     */
    const pageOf = (repos, at) => ({
        at,
        kit,
        home,
        roots: roots.slice(),
        repos: repos.map((repo) => ({ ...repo, fetchError: fetched.get(repo.path)?.error ?? null })),
        withoutLanes: withoutLanesIn(roots),
        jobs: [...jobs.values()].reverse().slice(0, 10).map(summary),
        agents: agentsIn(repos, { dir: agentsDir }),
        // Pull requests anywhere that wait on this person's review, from the last reading.
        reviews: last.reviews
    })

    return {
        events,
        kit,
        roots: () => roots.slice(),
        setRoots: (dirs) => { roots = [...dirs] },

        /** Everything the page draws, read now, with what the last quiet fetch of each repository said. */
        state: async () => { await readNow(); return pageOf(last.repos, last.from) },

        /** The agents at work in every repository of the last reading, read now: a few small files, so the editor asks
            every couple of seconds, and hears that an agent is waiting on somebody without a whole reading. */
        agents: () => agentsIn(last.repos, { dir: agentsDir }),

        fetchQuietly,

        /** The last reading, without asking again: what a status bar or a lookup needs. */
        known: () => last,

        /** What state() would say, from the last reading and without reading again, or null before the first: a page
            just opened draws it at once instead of "Reading the lanes…", and the reading it asks for follows. */
        stateKnown: () => (last.at ? pageOf(last.repos, last.from) : null),

        /**
         * How far down its integration branch's line a repository is read: `older` a page further back than the last
         * reading went, `fork` down to the commit `laneName` forked from, `newest` the newest twenty-five alone again. Kept
         * for every page this service answers, until a page asks back or the service stops. `{ status, body }`: what
         * state() would say, read after the change, or the refusal and why.
         */
        history: async (repoId, way, laneName = null) => {
            if (!['older', 'fork', 'newest'].includes(way)) return refuse(400, `"${String(way)}" is not older, fork or newest`)
            const repo = (last.at ? last.repos : await readNow()).find((candidate) => candidate.id === repoId)
            if (!repo) return refuse(404, `there is no repository "${String(repoId)}" here`)
            if (repo.error) return refuse(409, repo.error)
            const base = repo.integrationBranch
            if (way === 'older') {
                if (repo.spineAtMost) return refuse(409, `LaneKit reads at most ${SPINE_MOST} of ${base}'s commits; git log has the rest`)
                if (!repo.spineMore) return refuse(409, `${base} has no commits older than those shown`)
                depths.set(repo.path, Math.min(SPINE_MOST, repo.spine.length + SPINE_PAGE))
            } else if (way === 'fork') {
                const lane = repo.lanes.find((candidate) => candidate.name === laneName)
                if (!lane) return refuse(404, `there is no lane "${String(laneName)}" in ${repo.id}`)
                if (!lane.base) return refuse(409, `${lane.name} has no commit in common with ${base}`)
                if (!repo.spine.some((commit) => commit.sha === lane.base)) {
                    // Its fork's place on main's own line, newest first: the count of main's commits after it, which
                    // is that place only if the commit there is the fork, and not one a merge brought in from aside.
                    const after = await git(repo.path, ['rev-list', '--first-parent', '--count', `${lane.base}..${base}`])
                    const at = Number(after.out.trim())
                    const there = after.ok ? await git(repo.path, ['rev-list', '--first-parent', `--skip=${at}`, '-n1', base]) : { ok: false }
                    if (!there.ok || there.out.trim() !== lane.base) return refuse(409, `${lane.name} forked from a commit a merge brought into ${base}, not one of its own line`)
                    if (at + 1 > SPINE_MOST) return refuse(409, `${lane.name} forked ${at} commits back; LaneKit reads at most ${SPINE_MOST} of ${base}'s commits`)
                    depths.set(repo.path, Math.max(depths.get(repo.path) ?? 0, at + 1))
                }
            } else {
                depths.delete(repo.path)
            }
            // A reading under way began before the change, at the old depth: wait it out, then read.
            if (inFlight) await inFlight.catch(() => null)
            await readNow()
            return { status: 200, body: pageOf(last.repos, last.from) }
        },

        /** A button. `{ status, body }`: 202 and the job, begun or waiting its turn, or the refusal and why. */
        press: async (request) => {
            const decided = plan(request ?? {}, await readNow())
            if (!decided.job) return { status: decided.status, body: decided.body }
            const repoPath = decided.job.repo.path
            if (busy.has(repoPath) || waiting.get(repoPath)?.length) {
                if ((waiting.get(repoPath)?.length ?? 0) >= QUEUE_CAP) return refuse(409, `${decided.job.repo.id} has ${QUEUE_CAP} presses waiting already`)
                return { status: 202, body: summary(enqueue(decided.job, request ?? {})) }
            }
            return { status: 202, body: summary(startJob(decided.job)) }
        },

        /** A press under way, stopped where it is: its process and its group ended, gently, then by force a few seconds
            on if it lingers; the job ends with the note. False for one not running. */
        stop: (id) => {
            const job = jobs.get(id)
            const child = children.get(id)
            if (!job || !child || job.state !== 'running') return false
            job.stopping = true
            signalGroup(child, 'SIGTERM')
            setTimeout(() => { if (children.get(id) === child) signalGroup(child, 'SIGKILL') }, 5000).unref()
            return true
        },
        /** Every press under way stopped: for a server going down, so nothing it ran outlives it. */
        stopAll: () => { for (const [id, child] of children) { const job = jobs.get(id); if (job) job.stopping = true; signalGroup(child, 'SIGTERM') } },

        /** A press still waiting its turn, taken out of the line; false for one begun, ended, or not kept. */
        cancel: (id) => {
            for (const [repoPath, line] of waiting) {
                const at = line.findIndex((entry) => entry.job.id === id)
                if (at === -1) continue
                const [{ job }] = line.splice(at, 1)
                if (!line.length) waiting.delete(repoPath)
                finishUnrun(job, 'Cancelled before it ran.')
                return true
            }
            return false
        },

        /** A commit as the details pane shows it: its words, who made it and when, and the files it changed. */
        commitDetails: async (repoPath, sha) => {
            const changed = await commitChanges(repoPath, sha)
            if (!changed) return null
            const repo = await repoAt(repoPath)
            const said = await git(repo.path, ['show', '-s', '--format=%h%x00%an%x00%ae%x00%at%x00%s%x00%b', changed.sha])
            if (!said.ok) return null
            const [short, author, email, at, subject, body] = said.out.replace(/\n$/, '').split('\0')
            return { ...changed, short, author, email, at: Number(at) * 1000, subject, body: (body ?? '').trim() }
        },

        /** A job's output from `from` on; null for a job not kept. */
        job: (id, from = 0) => {
            const job = jobs.get(id)
            if (!job) return null
            const asked = Number(from) || 0
            const start = Math.max(asked, job.dropped)
            return {
                ...summary(job),
                gap: asked < job.dropped,
                output: job.text.slice(start - job.dropped),
                next: job.dropped + job.text.length
            }
        },

        /** The repository and lane a file is in, from the last reading: the lane, or null in the main checkout. */
        laneAt: (file) => {
            for (const repo of last.repos) {
                if (repo.error) continue
                const lane = repo.lanes.find((candidate) => candidate.exists && isUnder(file, candidate.path))
                if (lane) return { repo, lane }
                if (isUnder(file, repo.path)) return { repo, lane: null }
            }
            return null
        },

        /** The files a commit changed against its first parent (every file, for a first commit). */
        commitChanges: (repoPath, sha) => commitChanges(repoPath, sha),

        /**
         * Everything a lane holds that its integration branch does not, committed or not: its
         * files as they are in the lane now, against where it forked.
         */
        laneChanges: async (repoPath, laneName) => {
            const repo = await repoAt(repoPath)
            const lane = repo?.lanes.find((candidate) => candidate.name === laneName && candidate.exists)
            if (!lane) return null
            const fork = await git(repo.path, ['merge-base', repo.integrationBranch, lane.branch])
            if (!fork.ok) return null
            const base = fork.out.trim()
            const diff = await git(lane.path, ['diff', '-M', '-z', '--name-status', base])
            if (!diff.ok) return null
            return { base, checkout: lane.path, files: [...parseNameStatus(diff.out), ...await untracked(lane.path)] }
        },

        /** What is uncommitted in a checkout (a lane's, or the main one), against its own commit. */
        uncommitted: async (repoPath, checkout) => {
            const repo = await repoAt(repoPath)
            if (!repo || !checkoutsOf(repo).includes(checkout)) return null
            const head = await git(checkout, ['rev-parse', 'HEAD'])
            if (!head.ok) return null
            const diff = await git(checkout, ['diff', '-M', '-z', '--name-status', 'HEAD'])
            if (!diff.ok) return null
            return { head: head.out.trim(), checkout, files: [...parseNameStatus(diff.out), ...await untracked(checkout)] }
        },

        /** The files git knows in a lane whose path ends with `tail`, for a reference a step printed from a sub-folder. */
        filesEndingWith: async (repoPath, laneName, tail) => {
            const repo = await repoAt(repoPath)
            const lane = repo?.lanes.find((candidate) => candidate.name === laneName && candidate.exists)
            if (!lane || !safeRel(tail)) return []
            const listed = await git(lane.path, ['ls-files', '-z'])
            if (!listed.ok) return []
            return listed.out.split('\0').filter((file) => file === tail || file.endsWith(`/${tail}`))
        },

        /** A file as it was at a commit, as bytes; empty when the commit has no such file. */
        show: async (repoPath, sha, rel) => {
            const repo = await repoAt(repoPath)
            if (!repo || !SHA.test(String(sha)) || !safeRel(rel)) return null
            const result = await git(repo.path, ['show', `${sha}:${rel.split(path.sep).join('/')}`], { buffer: true })
            return result.ok ? result.out : Buffer.alloc(0)
        },

        dispose: () => { for (const child of children.values()) signalGroup(child, 'SIGTERM'); worker?.dispose() }
    }
}
