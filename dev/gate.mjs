#!/usr/bin/env node
/**
 * Is this branch ready to merge?
 *
 * Run from inside a lane. It rebases onto the integration branch, checks the
 * obligations a clean merge would hide, works out which tier the diff has
 * earned, runs it, records the result against a sha, and stops. **It never
 * merges.** Separating the work is the point; putting a person back at the
 * integration step is the other half of that.
 *
 * WHY IT REBASES FIRST. A branch that passed against a three-day-old base has
 * told you nothing about the tree that will exist after the merge. Since
 * branches land with `--no-ff`, the rebased branch's tree *is* the tree the
 * merge commit carries, so testing it is testing the thing.
 *
 * WHY THE TIER IS DERIVED AND NOT CHOSEN. The expensive checks are worth
 * deferring and the cheap ones are not worth skipping, and a person choosing
 * under time pressure chooses wrong in one predictable direction. `--fast`
 * exists for the iteration loop and is honest about what it did: it prints
 * INCOMPLETE rather than VERIFIED, because it cannot certify the branch.
 *
 * WHAT IT REFUSES TO GUESS. A dirty tree, because a result names a sha and
 * uncommitted work is not in one. A rebase that conflicts, because resolving
 * somebody's conflict unattended is worse than stopping.
 *
 * WHAT THE TESTS SAID. Its steps are given `LAB_RESULTS`, a folder for JUnit
 * XML (lib/results.mjs), and what the tests write there is counted and kept
 * with the run. The steps' exit codes alone decide the result.
 *
 * WHERE THE TIME WENT. Each step's seconds are kept with the run, and the
 * slowest tests where their JUnit has times; a passing run much slower than
 * this tier's recent ones says so (lib/runs.mjs, slowdownOf), and never fails
 * for it.
 *
 * THE FULL SUITE, WHERE IT COMES BEFORE A LAND. A project whose `gate.full`
 * says `before-land` has its full steps run here too, after a tier that
 * passed, and recorded as a run of their own (lib/full.mjs); VERIFIED then
 * means both passed. Every other project's verifying is as it was.
 *
 * A MACHINE THAT SLEPT IS NOT A RED BRANCH (18 Dec 2026, from homelab). A MacBook on battery idle-slept a minute into a
 * gate, and the three tests that time themselves counted the sleep and failed: a red that was the machine's. So a gate is
 * held awake from the moment it verifies (after any wait in line, which can be hours: whoever verifies holds it) to every
 * way out of it, and the macOS sleep count is read at both ends (lib/sleep.mjs, as a full run does). A gate that FAILED
 * with the count risen is recorded `void` with `slept: { count }`, said as SLEPT, and exits 1: it is no verdict on the
 * branch, and no green either, so `land` refuses it exactly as it refuses a red, and the words say to gate again. One that
 * passed stays passed, its sleep noted. Where the count cannot be read, a failed gate stays failed, as it always was.
 *
 * IN TURN, WHERE THE PROJECT TAKES TURNS. A project whose `gate.turns` is set
 * verifies one lane at a time on a machine (lib/turns.mjs). Here that means a
 * ticket asked for, after the tree is found clean, and then this process only
 * follows it: says its place while it waits, shows the verifying as the turn's
 * runner runs it, and exits as that did. Leaving it takes nothing out of the
 * queue, and `--queue` asks for the ticket and returns at once. The runner runs
 * this same file with LANEKIT_TURN set, which is the turn, so it runs at once.
 */

import { execFileSync, spawnSync } from 'node:child_process'
import path from 'node:path'

import { configFor } from '../lib/config.mjs'
import { fullGreenFor, fullLabelOf, fullOf, fullRecordOf, platformOf } from '../lib/full.mjs'
import { mainRepoFrom, prefixFor } from '../lib/lanes.mjs'
import { listRuns, mintRunId, recordRun, slowdownLines, slowdownOf } from '../lib/runs.mjs'
import { expanderFor, runSteps } from '../lib/steps.mjs'
import { holdAwake, machineOf, timesSaid } from '../lib/sleep.mjs'
import { tierFor } from '../lib/tiers.mjs'
import { ask, follow, startRunner, turnsOf } from '../lib/turns.mjs'

const DIM = '\x1b[2m'
const RED = '\x1b[31m'
const GREEN = '\x1b[32m'
const YELLOW = '\x1b[33m'
const OFF = '\x1b[0m'

const started = Date.now()
const elapsed = () => `${Math.round((Date.now() - started) / 1000)}s`
// [verify 12s]: what a person reads, as the page says Verify (the owner, 21 Oct); the page reads [gate …] from older copies too.
const log = (message) => console.log(`${DIM}[verify ${elapsed().padStart(4)}]${OFF} ${message}`)

const argv = process.argv.slice(2)
// Whether this is the turn's own run (lib/turns.mjs): read once, and kept from the steps, whose own gates of scratch
// repositories (lanekit's tests) are not this turn.
const inTurn = Boolean(process.env.LANEKIT_TURN)
delete process.env.LANEKIT_TURN
const options = {
    fast: argv.includes('--fast'),
    tier: argv.includes('--tier') ? Number(argv[argv.indexOf('--tier') + 1]) : null,
    rebase: !argv.includes('--no-rebase'),
    json: argv.includes('--json')
}

let config
try {
    config = configFor(process.cwd())
} catch (error) {
    console.error(`\n${RED}  ${error.message}${OFF}\n`)
    process.exit(1)
}

const REPO = config.checkout
// A git call that dies of a signal (the turns runner stops a gate by signalling its whole process group, which reaches
// a git call the gate is waiting on) is a stop, not a failure of the branch: the gate ends as the signal says, with one
// line, as its own handlers below do, and records nothing. Without this, execFileSync throws and the gate ends by a
// stack trace and exit 1 (seen 19 Dec 2026, beside another gate). A non-zero exit is not a signal and is handled as
// ever. Added 20 Dec 2026, here and not at each call, so no git call can forget it.
const STOPS = { SIGTERM: 143, SIGINT: 130, SIGHUP: 129 }
const stoppedBy = (signal) => {
    if (!(signal in STOPS)) return
    console.error(`[verify] stopped by ${signal}`)
    process.exit(STOPS[signal])
}
const git = (args) => {
    try {
        return execFileSync('git', args, { cwd: REPO, encoding: 'utf8' }).trim()
    } catch (error) {
        stoppedBy(error.signal)
        throw error
    }
}
// `undo`, where a call leaves the lane half done (a rebase, a checkout), is run before the gate ends as the signal says,
// so a stop never leaves somebody's lane part-way through it (20 Dec 2026). It is plain spawnSync, never gitTry, so a
// second signal cannot start a second stop inside the first.
const gitTry = (args, undo) => {
    const result = spawnSync('git', args, { cwd: REPO, encoding: 'utf8' })
    if (result.signal && result.signal in STOPS && undo) spawnSync('git', undo, { cwd: REPO, encoding: 'utf8' })
    stoppedBy(result.signal)
    return { ok: result.status === 0, out: (result.stdout ?? '').trim(), err: (result.stderr ?? '').trim() }
}

const banner = (word, colour, detail) => {
    const rule = '─'.repeat(68)
    console.log(`\n${rule}`)
    console.log(`  ${colour}${word}${OFF}  ·  ${detail}`)
    console.log(`${rule}\n`)
}

const fail = (stage, message, help) => {
    console.error(`\n${RED}[verify] ${message}${OFF}\n`)
    if (help) console.error(`${help}\n`)
    banner('FAILED', RED, `${stage}  ·  ${elapsed()}`)
    process.exit(1)
}

// ---------------------------------------------------------------------------
// 1. a result names a sha
// ---------------------------------------------------------------------------

const dirty = git(['status', '--porcelain'])
    .split('\n')
    .filter(Boolean)
    // The lane's shared, rebuildable directories are not the branch's content.
    .filter((line) => !(config.lane.linkOnCreate ?? []).some((rel) => line.includes(rel)))

if (dirty.length) {
    fail('dirty tree', 'the working tree has uncommitted changes.',
        dirty.map((line) => `  ${line}`).join('\n') +
        '\n\n  A gate result names a sha, and these are not in one. Commit or stash first.')
}

// ---------------------------------------------------------------------------
// 1½. a turn, where the project verifies one lane at a time on a machine
// ---------------------------------------------------------------------------

const turns = turnsOf(config)
if (turns && !inTurn) {
    const mainRepo = mainRepoFrom(REPO)
    const folder = path.basename(REPO)
    const lane = REPO !== mainRepo && folder.startsWith(prefixFor(mainRepo)) ? folder.slice(prefixFor(mainRepo).length) : folder
    let asked
    try {
        asked = ask({ repo: mainRepo, slug: config.slug, lane, worktree: REPO, args: argv.filter((arg) => arg !== '--queue') })
        startRunner()
    } catch (error) {
        fail('turns', `could not ask for a turn: ${error.message}`)
    }
    const { ticket, again } = asked
    log(again
        ? 'asked again: its ticket keeps its place in this machine\'s line for verifying (gate.turns)'
        : 'asked for a turn: this project verifies one lane at a time on this machine (gate.turns)')
    if (argv.includes('--queue')) {
        console.log(`[turn] ticket ${ticket.id}`)
        console.log(`\n  It is verified when its turn comes, whether or not anything here waits for it: lanes, and lane turns,\n  say where it is and how it ended.\n`)
        process.exit(0)
    }
    log(`${DIM}leaving this takes nothing out of the line: lane turns drop ${lane} does${OFF}`)
    process.exit(await follow({ ticket, say: log }))
}

// ---------------------------------------------------------------------------
// 1¾. verifying begins: the machine is held awake until this process ends, however it ends
// ---------------------------------------------------------------------------

// Here and not above the turn: a gate that only follows a ticket verifies nothing, and a wait in line holds nothing.
const hold = holdAwake({ machine: machineOf({ platform: platformOf(process.env), env: process.env }), log })
// Every way out lets go: a normal end, process.exit (fail, the banners) and a throw all reach 'exit'; a signal is turned
// into one. A process killed outright is let go of by caffeinate's own -w.
process.on('exit', hold.stop)
for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]]) process.on(signal, () => process.exit(code))

const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'])
const base = config.integrationBranch

// ---------------------------------------------------------------------------
// 2. rebase onto the integration branch
// ---------------------------------------------------------------------------

if (branch === base) {
    log(`on ${base} itself — nothing to rebase, and nothing to certify for merging`)
} else if (!options.rebase) {
    log(`skipped the rebase — this result is about ${branch} as it stands, not as it would merge`)
} else {
    const wasAt = git(['rev-parse', 'HEAD'])
    const behind = gitTry(['rev-list', '--count', `${branch}..${base}`])
    if (behind.ok && behind.out === '0') {
        log(`already on top of ${base}`)
    } else {
        const rebase = gitTry(['rebase', base], ['rebase', '--abort'])
        if (!rebase.ok) {
            gitTry(['rebase', '--abort'], ['rebase', '--abort'])
            fail('rebase', `${branch} does not apply to ${base} any more.`,
                `${rebase.err.split('\n').slice(0, 6).map((l) => `  ${l}`).join('\n')}\n\n` +
                `  Nothing was changed — the rebase was aborted and you are back at ${wasAt.slice(0, 7)}.\n` +
                `  Resolve it deliberately: git rebase ${base}`)
        }
        log(`rebased onto ${base} ${DIM}(was ${wasAt.slice(0, 7)} — git reset --hard ${wasAt.slice(0, 7)} puts it back)${OFF}`)
    }
}

const sha = git(['rev-parse', 'HEAD'])

// ---------------------------------------------------------------------------
// 3. what did this branch touch?
// ---------------------------------------------------------------------------

const files = branch === base
    ? git(['diff', '--name-only', 'HEAD~1...HEAD']).split('\n').filter(Boolean)
    : git(['diff', '--name-only', `${base}...HEAD`]).split('\n').filter(Boolean)

if (!files.length) log('no files changed against the integration branch')

const touches = (prefixes) => files.some((file) => prefixes.some((prefix) => file.startsWith(prefix)))
const matching = (prefixes) => files.filter((file) => prefixes.some((prefix) => file.startsWith(prefix)))

// ---------------------------------------------------------------------------
// 4. obligations a clean merge would hide
// ---------------------------------------------------------------------------

/**
 * Committed artifacts that a generator owns.
 *
 * This is the category of failure neither a merge nor a test can see: a
 * generated file is committed, its source changes, nobody regenerates, and git
 * reports no conflict while every suite passes. The build simply keeps using
 * the stale artifact and the change is absent.
 *
 * REGENERATE AND COMPARE, rather than "these files must change together".
 * The pairing rule was the obvious design and it is wrong in both directions.
 * It fires falsely on a source edit that produces identical output — a comment
 * in `project.yml` regenerates byte-for-byte, so the rule would demand an edit
 * to the artifact that regenerating cannot produce. And it misses the case that
 * actually bites: an Xcode project globs its sources, so ADDING A FILE changes
 * the generated output without touching the generator's input at all. A new
 * Swift file that nobody regenerated for is not compiled, and the app builds.
 *
 * The generator must be deterministic for this to be usable, which is a
 * property to check before adding one here rather than assume — a generator
 * that embeds a timestamp would fail this on every run.
 *
 * THE TREE IS PUT BACK. The gate refuses a dirty tree, so it must not leave
 * one: a stale artifact is restored and reported rather than silently fixed.
 * Regenerating for you would mean the gate commits work nobody reviewed.
 */
// Declared here, above its first use: a generator's command is expanded the same way a
// step's is, so that a project can point either at a script of its own (`{repo}/tools/…`)
// rather than at a program that happens to be installed on the machine running the gate.
const expand = expanderFor(REPO, config)

const staleArtifacts = []
for (const artifact of config.gate?.generated ?? []) {
    if (!touches(artifact.when)) continue
    log(`checking ${artifact.what} is what its source generates…`)
    const cwd = artifact.cwd ? path.join(REPO, artifact.cwd) : REPO
    const generated = spawnSync(expand(artifact.command), (artifact.args ?? []).map(expand),
        { cwd, encoding: 'utf8' })
    if (generated.status !== 0) {
        fail('generate', `could not regenerate ${artifact.what}.`,
            `  ${(generated.stderr || generated.stdout || '').trim().split('\n').slice(0, 4).join('\n  ')}\n\n` +
            `  This check runs ${artifact.command} to compare the committed artifact\n` +
            '  against what its source produces. Install it, or drop the entry.')
    }
    const changed = gitTry(['status', '--porcelain', '--', ...artifact.outputs]).out
    if (changed) {
        gitTry(['checkout', '--', ...artifact.outputs], ['checkout', '--', ...artifact.outputs])
        staleArtifacts.push(artifact)
    }
}

if (staleArtifacts.length) {
    const detail = staleArtifacts.map((artifact) =>
        `  ${artifact.what}\n` +
        `    committed: ${artifact.outputs.join(', ')}\n` +
        `    ${artifact.why}\n` +
        `    fix: ${artifact.cwd ? `cd ${artifact.cwd} && ` : ''}${artifact.command} ${(artifact.args ?? []).join(' ')}`)
        .join('\n\n')
    fail('stale artifact',
        `${staleArtifacts.length} committed artifact${staleArtifacts.length === 1 ? ' is' : 's are'} not what ${staleArtifacts.length === 1 ? 'its source' : 'their sources'} generates.`,
        `${detail}\n\n  Nothing was changed — the working tree was put back as it was.`)
}
const artifactCount = (config.gate?.generated ?? []).length
log(`${artifactCount} generated artifact${artifactCount === 1 ? '' : 's'} checked`)

// ---------------------------------------------------------------------------
// 5. the tier
// ---------------------------------------------------------------------------

/**
 * WHY THE SEAM CANNOT EARN MORE THAN THE APP BUILD, YET.
 *
 * In the project this came from, a change on the client↔server seam earned the
 * full end-to-end pass, because there was one to run. Here there are no iOS
 * tests at all, so the most any tier can do is compile the app. The seam is
 * still reported — knowing a change can break the far side with nothing to
 * catch it is worth saying out loud, and it is the argument for the tests that
 * would let this mean something.
 *
 * `tierFor` is shared with the queue, so the tier predicted when ordering lanes
 * is the tier actually run here.
 */
const { tier: earned, seam, why } = tierFor(files, config)

const chosen = options.fast ? 1 : (options.tier ?? earned)
const short = chosen < earned

log(`${files.length} file${files.length === 1 ? '' : 's'} changed — ${why}`)
if (seam.length && chosen === earned) {
    console.log(`${YELLOW}  the seam is covered only by the app compiling — nothing here exercises it against the server${OFF}`)
}

const tiers = config.gate?.tiers ?? {}
const plan = tiers[String(chosen)]
if (!plan) fail('config', `no tier ${chosen} in lane.config.json.`)

log(`tier ${chosen}: ${plan.label}`)

// ---------------------------------------------------------------------------
// 6. run it
// ---------------------------------------------------------------------------

// The steps, as lib/steps.mjs runs them (verifying's own runner until the full suite needed one too, 26 Oct 2026): each
// with its output shown and its seconds kept, a failing one's last lines written down, every step run after a failure
// too, and what the tests' JUnit in LAB_RESULTS said, counted and shown.
const { steps, failures, tests } = await runSteps(plan.steps, { repo: REPO, config, log })
const tierEnded = Date.now()
// Counted at the tier's own end, so a sleep during the full suite that follows is not this record's.
const tierSlept = hold.slept()

/**
 * THE FULL SUITE, BEFORE A LAND (the owner, 26 Oct 2026). A project whose lane.config.json has `gate.full` with `when:
 * "before-land"` lands a lane only once a passing full run names its commit, from its worktree, as a passing tier run
 * must (lib/queue.mjs, landBlockers). So verifying runs it too, here, after the tier and only when the tier passed: a
 * person should never need a second command they could forget. Not for a narrowed run (--fast, a lower --tier), which
 * certifies nothing anyway; not again for a commit whose full run here passed already. Its record is a run of its own,
 * kind `full`, so the tier's record means what it always has.
 */
const full = fullOf(config)
let fullRun = null
if (full?.when === 'before-land') {
    if (short) {
        log(`the full suite (${fullLabelOf(full)}) is not run: a narrowed run certifies nothing, and a land needs both`)
    } else if (failures.length) {
        log(`the full suite (${fullLabelOf(full)}) is not run: tier ${chosen} failed first`)
    } else {
        const already = fullGreenFor({ branch, sha, worktree: REPO }, REPO)
        if (already) {
            log(`the full suite (${fullLabelOf(full)}) passed on ${sha.slice(0, 10)} already, ${already.startedAt}: not run again`)
        } else {
            log(`full suite: ${fullLabelOf(full)}`)
            const begun = Date.now()
            const ran = await runSteps(full.steps, { repo: REPO, config, log })
            fullRun = fullRecordOf({
                why: 'before-land', full, branch, sha, worktree: REPO, began: begun,
                ended: Date.now(), ...ran, slept: hold.slept()
            })
        }
    }
}

// ---------------------------------------------------------------------------
// 7. write it down, then say what happened
// ---------------------------------------------------------------------------

const passed = failures.length === 0
// A failure the machine slept through says nothing of the branch (see the header).
const sleptThrough = !passed && Boolean(tierSlept)
if (tierSlept) log(`${YELLOW}the machine slept ${timesSaid(tierSlept.count)} during this run: its times mean nothing${passed ? '' : ', and a failure is no verdict on the branch'}${OFF}`)
const record = {
    id: mintRunId(`tier${chosen}`),
    kind: `tier${chosen}`,
    tier: chosen,
    branch,
    sha,
    worktree: REPO,
    result: passed ? 'passed' : sleptThrough ? 'void' : 'failed',
    ...(tierSlept ? { slept: tierSlept } : {}),
    narrowed: short,
    earned,
    why,
    files: files.length,
    startedAt: new Date(started).toISOString(),
    // Up to the end of the tier's steps: a full suite run after them (before-land) keeps its own time in its own record.
    durationSeconds: Math.round((tierEnded - started) / 1000),
    steps,
    failures,
    // What the tests' JUnit said, where they wrote any: a run without it is recorded as it always was.
    ...(tests ? { tests } : {})
}

// Much slower than this kind's recent passing runs here (a tier's, or the full suite's): said, and kept with the run, and
// never a failure, so nothing in working it out may fail the gate either.
const noteSlowdown = (run, whose) => {
    try {
        const slowdown = slowdownOf(run, listRuns(REPO))
        if (!slowdown) return
        run.slowdown = slowdown
        const [first, ...rest] = slowdownLines(slowdown, whose)
        log(`${YELLOW}${first}${OFF}`)
        for (const line of rest) console.log(line)
    } catch (error) {
        log(`${YELLOW}could not compare this run's time with the runs before it: ${error.message}${OFF}`)
    }
}
noteSlowdown(record, chosen)
if (fullRun) noteSlowdown(fullRun, 'the full suite')

log('recording the result…')
const recordFile = recordRun(record, REPO)
const fullFile = fullRun ? recordRun(fullRun, REPO) : null
const fullPassed = !fullRun || fullRun.result === 'passed'

if (options.json) console.log(JSON.stringify({ ...record, certifies: passed && !short && fullPassed, ...(fullRun ? { full: fullRun } : {}) }, null, 2))

if (sleptThrough) {
    console.error(`\n${YELLOW}[verify] ${failures.map((f) => f.what).join(', ')} failed, but the machine slept through it${OFF}\n`)
    banner('SLEPT', YELLOW, `${branch}  ·  tier ${chosen}  ·  the machine slept ${timesSaid(tierSlept.count)}, so this is no verdict on the branch: gate again  ·  ${elapsed()}`)
    console.log(`  run  → ${path.relative(REPO, recordFile)}\n`)
    process.exit(1)
}

if (!passed) {
    console.error(`\n${RED}[verify] ${failures.map((f) => f.what).join(', ')} failed${OFF}\n`)
    banner('FAILED', RED, `${branch}  ·  tier ${chosen} failed  ·  ${elapsed()}`)
    console.log(`  run  → ${path.relative(REPO, recordFile)}\n`)
    process.exit(1)
}

if (short) {
    banner('INCOMPLETE', YELLOW, `${branch}  ·  tier ${chosen} green, but the diff earns ${earned}  ·  ${elapsed()}`)
    console.log(`  This run is green for what it covered and is ${YELLOW}not${OFF} a green for the branch.`)
    console.log(`  Verify in full before landing (verify, without --fast): that is what certifies the sha.\n`)
    process.exit(0)
}

if (fullRun?.result === 'void') {
    console.error(`\n${YELLOW}[verify] the full suite failed, but the machine slept through it: ${fullRun.failures.map((f) => f.what).join(', ')}${OFF}\n`)
    banner('SLEPT', YELLOW, `${branch}  ·  tier ${chosen} green, the full suite (${fullLabelOf(full)}) slept through  ·  no verdict: gate again  ·  ${elapsed()}`)
    console.log(`  run  → ${path.relative(REPO, fullFile)}\n`)
    process.exit(1)
}

if (!fullPassed) {
    console.error(`\n${RED}[verify] the full suite failed: ${fullRun.failures.map((f) => f.what).join(', ')}${OFF}\n`)
    banner('FAILED', RED, `${branch}  ·  tier ${chosen} green, the full suite (${fullLabelOf(full)}) failed  ·  ${elapsed()}`)
    console.log(`  run  → ${path.relative(REPO, fullFile)}`)
    console.log(`  ${base} takes a lane here only once the full suite passes on its commit (gate.full, before-land).\n`)
    process.exit(1)
}

const alsoFull = full?.when === 'before-land' ? ` and the full suite (${fullLabelOf(full)})` : ''
banner('VERIFIED', GREEN, `${branch}  ·  tier ${chosen}${alsoFull} green on ${sha.slice(0, 10)}  ·  ${elapsed()}`)
console.log(`  run  → ${path.relative(REPO, recordFile)}`)
if (fullFile) console.log(`  full → ${path.relative(REPO, fullFile)}`)
console.log(`\n  ${DIM}Nothing has been merged. From a checkout of ${base}:${OFF}`)
console.log(`    git merge --no-ff ${branch}\n`)
