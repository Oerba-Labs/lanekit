/**
 * What the page decides from the state alone, read from web/lanes.js as it is written there and run here: plain data
 * in and out. Why each of a lane's buttons is held, and until what (the owner, 2 Oct: they are drawn either way, held
 * until what they need is there); what a lane whose pull request was merged, or whose copy on origin moved on, asks for
 * next; and what the page no longer draws at all.
 *
 *     node --test
 *
 * Needs node; reads files only.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { HUES, hueOf, huesOf } from '../lib/colours.mjs'

const KIT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const page = fs.readFileSync(path.join(KIT, 'web', 'lanes.js'), 'utf8')
/** The source from `const <first> = ` to the end of `const <last> = …`, run, and the functions it defines handed back. */
const fromPage = (first, last, names) => {
    const start = page.indexOf(`const ${first} = `)
    const lastAt = page.indexOf(`const ${last} = `)
    assert.ok(start !== -1 && lastAt !== -1, `the page has ${first} and ${last}`)
    const end = page.indexOf('\n}\n', lastAt) + 2
    return new Function(`${page.slice(start, end)}; return { ${names.join(', ')} }`)()
}
const { mainBlockOf, gateBlockOf, landBlockOf, pullBlockOf } = fromPage('mainBlockOf', 'pullBlockOf', ['mainBlockOf', 'gateBlockOf', 'landBlockOf', 'pullBlockOf'])
const { prStepOf } = fromPage('prStepOf', 'prStepOf', ['prStepOf'])
const { approachOf } = fromPage('APPROACH_STAGES', 'approachOf', ['approachOf'])
const { fromHome } = fromPage('fromHome', 'fromHome', ['fromHome'])
const colours = fromPage('HUES', 'huesOf', ['HUES', 'hueOf', 'huesOf'])
// The command bar's own, of two of that name: the first is a form's words.
const typed = new Function(`${page.match(/^const typed = \(command\)[^\n]*\n[^\n]*\n/m)[0]}; return typed`)()

const repo = (main = {}, extra = {}) => ({
    integrationBranch: 'main',
    main: { onIntegration: true, branch: 'main', dirty: 0, operation: null, upstream: { name: 'origin/main', ahead: 0, behind: 0 }, ...main },
    github: { rules: { push: { allowed: true } } },
    ...extra
})
const lane = (extra = {}) => ({ name: 'feature', kind: 'working', ahead: 1, behind: 0, dirty: 0, operation: null, pull: null, upstream: null, queue: { verdict: 'gate now', collisions: [] }, gate: null, ...extra })

test('Verify is held until there is a commit of the lane\'s own to name, with nothing uncommitted beside it', () => {
    assert.equal(gateBlockOf(lane()), null)
    assert.match(gateBlockOf(lane({ ahead: 0, kind: 'fresh', dirty: 2 })), /^Commit first/)
    assert.match(gateBlockOf(lane({ dirty: 1 })), /^Commit first: a verification names a commit/)
    assert.match(gateBlockOf(lane({ ahead: 0, kind: 'fresh' })), /Nothing committed yet to verify/)
    assert.match(gateBlockOf(lane({ operation: 'rebase' })), /Finish its rebase first/)
    assert.match(gateBlockOf(lane({ pull: { state: 'MERGED', number: 4 } })), /#4 is merged on GitHub already/)
})

test('Land is held until the lane is verified on its newest commit, first in its order, with main ready for it', () => {
    assert.equal(landBlockOf(repo(), lane({ queue: { verdict: 'land now' } })), null, 'verified, nothing in the way')
    assert.match(landBlockOf(repo(), lane()), /^Verify it first: a land needs its newest commit verified/)
    assert.match(landBlockOf(repo(), lane({ gate: { result: 'failed', current: true } })), /Verification failed on this commit/)
    assert.match(landBlockOf(repo(), lane({ ahead: 0, kind: 'fresh' })), /Nothing committed yet to land/)
    assert.match(landBlockOf(repo(), lane({ dirty: 3, queue: { verdict: 'commit first' } })), /^Commit first: a land takes commits/)
    assert.match(landBlockOf(repo(), lane({ queue: { verdict: 'hold the gate', collisions: [{ lane: 'dark-mode' }] } })), /Wait for dark-mode to land first/)
    assert.match(landBlockOf(repo(), lane({ queue: { verdict: 'rebase first' } })), /Rebase it first: it no longer merges cleanly with main/)
    assert.match(landBlockOf(repo(), lane({ queue: null })), /no word on it yet/)
    const ready = lane({ queue: { verdict: 'land now' } })
    assert.match(landBlockOf(repo({ dirty: 2 }), ready), /The main checkout has 2 uncommitted files: move them to a lane, or discard them, first/)
    assert.match(landBlockOf(repo({ onIntegration: false, branch: 'hotfix' }), ready), /The main checkout is on hotfix, not main/)
    assert.match(landBlockOf(repo({ operation: 'merge' }), ready), /part-way through a merge/)
    assert.match(landBlockOf(repo(), lane({ queue: { verdict: 'land now' }, pull: { state: 'MERGED', number: 9 } })), /#9 is merged on GitHub already/)
})

test('Pull is offered whenever origin has commits main lacks, and held while it cannot fast-forward, saying why', () => {
    assert.match(pullBlockOf(repo()), /Nothing to pull/)
    const behind = { upstream: { name: 'origin/main', ahead: 0, behind: 3 } }
    assert.equal(pullBlockOf(repo(behind)), null)
    assert.match(pullBlockOf(repo({ ...behind, dirty: 1 })), /The main checkout has 1 uncommitted file: move them to a lane, or discard them, first/)
    assert.match(pullBlockOf(repo({ upstream: { name: 'origin/main', ahead: 1, behind: 3 } })), /main and origin\/main have diverged, 1 here and 3 there/)
    assert.match(pullBlockOf(repo({ ...behind, onIntegration: false, branch: 'hotfix' })), /on hotfix, not main/)
    assert.equal(mainBlockOf(repo()), null)
})

test('a pull request merged on GitHub, with work made since, asks for that work to move to a new lane, wherever main lands', () => {
    const merged = (extra) => lane({ pull: { state: 'MERGED', number: 4, head: 'a'.repeat(40) }, sinceMerge: 0, ...extra })
    assert.equal(prStepOf(repo(), merged()).next, 'drop', 'nothing since: squashed there, so drop it')
    const dirty = prStepOf(repo(), merged({ dirty: 2 }))
    assert.equal(dirty.next, 'carry')
    assert.equal(dirty.word, 'Merged on GitHub, with work since')
    assert.match(dirty.detail, /#4 was merged without 2 uncommitted files, which no pull request has: move them to a new lane/)
    const since = prStepOf(repo(), merged({ sinceMerge: 1 }))
    assert.equal(since.next, 'carry')
    assert.match(since.detail, /without 1 commit made since/)
    const both = prStepOf(repo(), merged({ sinceMerge: 2, dirty: 1 }))
    assert.match(both.detail, /2 commits made since and 1 uncommitted file/)
    // Main here behind GitHub's (merged by a merge commit, not brought here yet): pull first, then move it.
    const behind = repo({ upstream: { name: 'origin/main', ahead: 0, behind: 1 } })
    assert.equal(prStepOf(behind, merged({ dirty: 1 })).next, 'pull')
    assert.match(prStepOf(behind, merged({ dirty: 1 })).detail, /pull main, then move it to a new lane/)
    assert.equal(prStepOf(behind, merged()).next, 'pull')
    assert.equal(prStepOf(repo(), merged({ operation: 'rebase', dirty: 1 })), null, 'part-way through a rebase: that first')
})

test('a lane whose copy on origin has commits it lacks pulls them, and is never offered a push over somebody else\'s', () => {
    const up = (ahead, behind, foreign) => lane({ queue: { verdict: 'land now' }, upstream: { name: 'origin/feature', ahead, behind, foreign } })
    const pull = prStepOf(repo(), up(0, 2, 2))
    assert.equal(pull.next, 'update', 'somebody pushed to it, and it has nothing new: a fast-forward')
    assert.equal(pull.word, '2 new on origin/feature')
    const diverged = prStepOf(repo(), up(1, 1, 1))
    assert.equal(diverged.next, null, 'diverged with somebody else\'s commits: a person brings them in')
    assert.equal(diverged.tone, 'risk')
    assert.match(diverged.detail, /1 commit of somebody else's that this lane lacks: bring it in \(git pull --rebase, in the lane\) before pushing/)
    assert.equal(prStepOf(repo(), up(1, 1, 0)), null, 'rebased since pushed, where main lands here: the usual words, and Push… asks')
    const byPr = repo({}, { github: { rules: { push: { allowed: false } } } })
    const open = { state: 'OPEN', number: 5, draft: false, review: 'APPROVED', checks: 'passing', mergeState: 'CLEAN', requested: [] }
    assert.equal(prStepOf(byPr, { ...up(1, 1, 0), pull: open }).next, 'push-force', 'rebased since it was pushed, its old commits all its own')
    assert.equal(prStepOf(byPr, { ...up(0, 1, 1), pull: open }).next, 'update', 'GitHub\'s Update branch: pulled, not pushed over')
    assert.equal(prStepOf(byPr, { ...up(2, 1, 1), pull: open }).next, null)
    assert.equal(prStepOf(repo(), up(0, 2, 2)).next, 'update', 'where main lands here too')
    assert.equal(prStepOf(repo(), { ...up(0, 2, 2), dirty: 1 }), null, 'uncommitted work first: a fast-forward may touch it')
})

test('the page no longer says where you are, nor Goto, nor that a repository has no lanes, nor a count of files changed', () => {
    assert.doesNotMatch(page, /You are here/)
    assert.doesNotMatch(page, /iconButton\('goto'|'Goto'/, 'a lane\'s terminal is an icon, called what it is')
    assert.match(page, /iconButton\('terminal', `Terminal in /)
    assert.doesNotMatch(page, /No lanes yet\. A lane is a folder/)
    assert.doesNotMatch(page, /\$\{plural\(files\.length, 'file'\)\} changed/)
    assert.doesNotMatch(page, /host\.on\('here'/)
})

test('a review of somebody\'s pull request asks what you make of it, pulls what its author pushed first, and goes once it is merged', () => {
    const review = (extra) => lane({ review: 7, pull: { state: 'OPEN', number: 7, author: 'zoe', title: 'Add the feature' }, upstream: { name: 'origin/feature-x', ahead: 0, behind: 0, foreign: 0 }, ...extra })
    const asked = prStepOf(repo(), review())
    assert.deepEqual([asked.word, asked.next, asked.detail], ['Reviewing #7 by zoe', 'verdict', 'Add the feature'])
    const behind = prStepOf(repo(), review({ upstream: { name: 'origin/feature-x', ahead: 0, behind: 2, foreign: 2 } }))
    assert.equal(behind.next, 'update')
    assert.match(behind.detail, /2 new from its author: pull them first/)
    assert.equal(prStepOf(repo(), review({ pull: { state: 'MERGED', number: 7 } })).next, 'drop')
    assert.equal(prStepOf(repo(), review({ pull: null, upstream: null })).next, 'verdict', 'a fork\'s, before GitHub has said anything of it')
    assert.equal(prStepOf(repo(), review({ dirty: 3 })).next, 'verdict', 'a reviewer\'s own changes beside it change nothing')
    assert.equal(prStepOf(repo(), review({ operation: 'rebase' })), null, 'part-way through a rebase: that first')
})

test('a commit pressed is drawn at once, dashed, its files gone from the list; once a reading has it, it is drawn once, never beside itself', () => {
    // viewOf, read from the page as it is written there and run here, with the presses it draws handed to it.
    const start = page.indexOf('const viewOf = ')
    assert.notEqual(start, -1, 'the page has viewOf')
    const drawing = (optimistic) => new Function('optimistic', `${page.slice(start, page.indexOf('\n}\n', start) + 2)}; return viewOf`)(optimistic)
    const shown = (lane) => lane.stack.map((commit) => `${commit.subject}${commit.pending ? ' (dashed)' : ''}`)
    const feature = { name: 'feature', stack: [{ sha: 'a1', subject: 'Start the feature' }], changes: [{ path: 'x.txt', status: 'M' }], conflicts: [], dirty: 1, ahead: 1 }
    const read = (lane) => ({ id: 'demo', spine: [{ sha: 'm1' }], main: { changes: [] }, lanes: [lane] })
    // Pressed with the lane's newest commit a1: the page draws what the press will do.
    const committing = drawing([{ jobId: 1, at: 5, head: 'a1', body: { repo: 'demo', verb: 'commit', lane: 'feature', message: 'Make it better\n\nWhy' } }])
    const before = committing(read(feature)).lanes[0]
    assert.deepEqual(shown(before), ['Make it better (dashed)', 'Start the feature'])
    assert.deepEqual([before.changes, before.dirty, before.pending], [[], 0, 'Committing…'])
    // A reading taken while its job is still finishing has the commit already: drawn once, as it is.
    const made = { ...feature, stack: [{ sha: 'b2', subject: 'Make it better' }, ...feature.stack], changes: [], dirty: 0, ahead: 2 }
    const after = committing(read(made)).lanes[0]
    assert.deepEqual(shown(after), ['Make it better', 'Start the feature'], 'not the dashed one beside it')
    assert.equal(after.pending, 'Committing…', 'said to be under way until its job is done')
    // Uncommit likewise: its newest taken off at once, and not a second one once the reading has it gone.
    const uncommitting = drawing([{ jobId: 2, at: 6, head: 'b2', body: { repo: 'demo', verb: 'uncommit', lane: 'feature' } }])
    assert.deepEqual(shown(uncommitting(read(made)).lanes[0]), ['Start the feature'])
    assert.deepEqual(shown(uncommitting(read(feature)).lanes[0]), ['Start the feature'], 'Start the feature stays')
})

test('a gate whose tests wrote JUnit says their counts beside it, and a failed one names the tests that did not pass', () => {
    const { testsSaidOf } = fromPage('testsSaidOf', 'testsSaidOf', ['testsSaidOf'])
    const { failingOf } = fromPage('failingOf', 'failingOf', ['failingOf'])
    const tests = {
        files: 2, total: 1626, passed: 1617, failed: 5, errored: 1, skipped: 3, more: 1, said: '1,617 passed, 5 failed, 1 errored, 3 skipped', unread: null,
        failing: [
            { name: 'tests.test_api::test_login', outcome: 'failed' }, { name: 'tests.test_api::test_upload', outcome: 'failed' },
            { name: 'tests.test_db::test_migrations', outcome: 'errored' }, { name: 'tests.test_api::test_logout', outcome: 'failed' },
            { name: 'tests.test_api::test_refresh', outcome: 'failed' }
        ]
    }
    assert.equal(testsSaidOf({ current: true, tests }), ' · 1,617 passed, 5 failed, 1 errored, 3 skipped')
    assert.equal(testsSaidOf({ current: false, tests }), '', 'an older commit\'s counts are not this one\'s')
    assert.equal(testsSaidOf({ current: true }), '', 'a gate whose tests wrote no JUnit reads as it did')
    assert.equal(testsSaidOf(null), '')
    assert.deepEqual(failingOf(tests), {
        head: '6 tests did not pass',
        names: ['tests.test_api::test_login', 'tests.test_api::test_upload', 'tests.test_db::test_migrations (errored)', 'tests.test_api::test_logout', 'tests.test_api::test_refresh'],
        more: 'and 1 more'
    })
    assert.equal(failingOf({ ...tests, failing: [] }), null)
    assert.equal(failingOf(undefined), null)
})

test('a path is said from home, as the page says one, and left alone where home is not known or not above it', () => {
    assert.equal(fromHome('/Users/ada/code/piano-sheets', '/Users/ada'), '~/code/piano-sheets')
    assert.equal(fromHome('/Users/ada', '/Users/ada'), '~')
    assert.equal(fromHome('/Users/ada/code', '/Users/ada/'), '~/code', 'a home said with a slash at its end')
    assert.equal(fromHome('/Users/adam/code', '/Users/ada'), '/Users/adam/code', 'somebody else\'s folder, however it begins')
    assert.equal(fromHome('/work/api', null), '/work/api')
    assert.equal(fromHome('/work/api', ''), '/work/api')
    assert.equal(fromHome('C:\\Users\\ada\\code\\api', 'C:\\Users\\ada'), '~\\code\\api', 'Windows, with its own slashes')
    assert.equal(fromHome(undefined, '/Users/ada'), undefined)
})

test('a lane\'s colour is the one its terminals wear, the page\'s copy of the rule being the editor\'s, and two lanes whose names fall together take different ones', () => {
    assert.deepEqual(colours.HUES, HUES)
    const names = Array.from({ length: 200 }, (_, i) => `lane-${i}`)
    assert.deepEqual(names.map(colours.hueOf), names.map(hueOf), 'the same colour for every name')
    assert.deepEqual([...colours.huesOf(names.slice(0, 9))], [...huesOf(names.slice(0, 9))], 'and the same way apart')
    const twins = names.find((a) => names.some((b) => a !== b && hueOf(a) === hueOf(b)))
    const twin = names.find((b) => b !== twins && hueOf(b) === hueOf(twins))
    const apart = huesOf([twins, twin])
    assert.notEqual(apart.get(twins), apart.get(twin), 'names on one colour take two')
    assert.equal(new Set(huesOf(names.slice(0, 6)).values()).size, 6, 'six lanes, six colours')
    assert.equal(huesOf(['a']).get('a'), hueOf('a'), 'alone, a lane keeps the colour its name falls on')
    assert.deepEqual([...huesOf(['b', 'a'])], [...huesOf(['a', 'b'])], 'whatever the order they are named in')
})

test('the command bar says a press as it would be typed: verify, lane and lane adopt, wherever lanekit is', () => {
    assert.equal(typed('node /opt/lanekit/dev/gate.mjs'), 'verify')
    assert.equal(typed('node dev/gate.mjs --tier 2'), 'verify --tier 2')
    assert.equal(typed('node /opt/lanekit/dev/lane.mjs land feature'), 'lane land feature')
    assert.equal(typed('node /opt/lanekit/bin/adopt.mjs --commit'), 'lane adopt --commit')
    assert.equal(typed('git fetch'), 'git fetch')
})

const { secondsSaid, timesSaid, grownSaid, slowerSaid } = fromPage('secondsSaid', 'slowerSaid', ['secondsSaid', 'timesSaid', 'grownSaid', 'slowerSaid'])

test('where the full suite runs before a land, Land held on a verified lane says the full suite has not passed on this commit, or failed on it, by the project\'s name for it', () => {
    const before = (label) => repo({}, { fullSuite: { when: 'before-land', label, main: null } })
    const verified = { result: 'passed', current: true, narrowed: false, tier: 1 }
    const waiting = { verdict: 'gate now', fullGreen: false, collisions: [] }
    assert.equal(landBlockOf(before('the full suite'), lane({ gate: verified, queue: waiting, full: null })),
        'The full suite has not passed on this commit: a land needs it, and Verify runs it after the tier')
    assert.match(landBlockOf(before('every selftest'), lane({ gate: verified, queue: waiting, full: { result: 'passed', current: false } })),
        /^The full suite \(every selftest\) has not passed on this commit/, 'a run of it on an older commit is no run of it on this one')
    assert.equal(landBlockOf(before('the full suite'), lane({ gate: verified, queue: waiting, full: { result: 'failed', current: true } })),
        'The full suite failed on this commit: fix it, commit, and verify it again')
    assert.match(landBlockOf(before('the full suite'), lane({ gate: { ...verified, result: 'failed' }, queue: waiting })), /^Verification failed on this commit/, 'the tier failing is said first')
    assert.match(landBlockOf(before('the full suite'), lane({ queue: waiting })), /^Verify it first/, 'not verified at all: verify it')
    assert.match(landBlockOf(repo(), lane({ gate: verified })), /^Verify it first/, 'a project without one reads as before')
    assert.equal(landBlockOf(before('the full suite'), lane({ gate: verified, queue: { verdict: 'land now', fullGreen: true } })), null)
})

test('a slow-down is said as the gate says it: "4.4× slower than usual", seconds as 0.4s and 1,100s, a test grown as "0.4s → 612s"', () => {
    assert.equal(slowerSaid({ ratio: 4.4 }), '4.4× slower than usual')
    assert.equal(slowerSaid({ ratio: 44.4 }), '44× slower than usual')
    assert.equal(slowerSaid({ ratio: null }), 'Much slower than usual', 'a usual run of no time at all')
    assert.deepEqual([0.44, 9.5, 12.4, 1100].map(secondsSaid), ['0.4s', '9.5s', '12s', '1,100s'])
    assert.equal(timesSaid(2), '2.0×')
    assert.equal(grownSaid({ seconds: 612, was: 0.4, since: 'was' }), '0.4s → 612s')
    assert.equal(grownSaid({ seconds: 300, was: 0.2, since: 'at most' }), 'at most 0.2s → 300s')
    assert.equal(grownSaid({ seconds: 120, was: 0, since: 'new' }), 'new → 120s')
})

test('Approach places each lane by what is known of it, and waits on you by the strip\'s rules, but for a failure its agent is at work on', () => {
    const repo = (...lanes) => ({ id: 'demo', lanes: lanes.map((lane) => ({ kind: 'working', ahead: 1, dirty: 0, queue: { verdict: 'gate now' }, ...lane })) })
    const agent = (lane, state, tool = null) => ({ repo: 'demo', lane, state, tool })
    const one = (plan, name) => [...plan.up, ...plan.down].find((entry) => entry.name === name)
    const lanes = repo(
        { name: 'empty', kind: 'fresh', ahead: 0, queue: null },
        { name: 'typing', dirty: 2, queue: { verdict: 'commit first' } },
        { name: 'committed' },
        { name: 'green', queue: { verdict: 'land now', green: true } },
        { name: 'held', queue: { verdict: 'hold the gate', green: true, position: 1 } },
        { name: 'full-missing', queue: { verdict: 'gate now', green: true, fullGreen: false } },
        { name: 'gone', kind: 'landed' },
        { name: 'asleep', aside: '2026-11-01' }
    )
    const plan = approachOf(lanes)
    assert.deepEqual([...plan.up, ...plan.down].map((entry) => [entry.name, entry.stage]).sort(), [
        ['committed', 'committed'], ['empty', 'started'], ['full-missing', 'committed'], ['green', 'verified'], ['held', 'verified'], ['typing', 'uncommitted']
    ], 'a landed lane and one set aside are not on the field; a full suite still to pass keeps a verified tier at Committed')
    assert.deepEqual(plan.up.map((entry) => [entry.name, entry.waits]), [['green', 'ready']], 'ready to land waits on you; verified but held behind another does not')
    assert.ok(one(plan, 'typing').open && one(plan, 'empty').open && !one(plan, 'committed').open, 'nothing committed yet draws an open ring')

    // Inside Verifying, and only there, the ring moves by a real step; an agent verifying through its tool has none to read.
    const verifying = repo({ name: 'pressed' }, { name: 'by-agent' })
    const job = (phase) => ({ state: 'running', repo: 'demo', lane: 'pressed', verb: 'gate', verify: { phase } })
    const at = (phase) => one(approachOf(verifying, [], [job(phase)]), 'pressed').at
    assert.ok(at('rebase') < at('tests') && at('tests') < at('record'), 'rebase, tests, record, left to right')
    const asked = one(approachOf(verifying, [agent('by-agent', 'running', 'mcp__plugin_lanekit_lanekit__verify')]), 'by-agent')
    assert.deepEqual([asked.stage, asked.phase, asked.atWork], ['verifying', null, true])
    assert.equal(one(approachOf(repo({ name: 'x', dirty: 1 }), [agent('x', 'running', 'gate')]), 'x').stage, 'uncommitted', 'nothing can be verified with files uncommitted')

    const again = approachOf(repo({ name: 'green', queue: { verdict: 'land now', green: true } }), [], [{ state: 'running', repo: 'demo', lane: 'green', verb: 'gate', verify: { phase: 'record' } }])
    assert.deepEqual([again.up.length, again.down[0].stage], [0, 'verifying'], 'being verified, it is not ready yet, even where the queue already says so')

    // Who it waits on.
    const failed = repo({ name: 'broke', gate: { current: true, result: 'failed' } })
    assert.equal(approachOf(failed).up[0]?.waits, 'failed', 'a failure nobody is at work on waits on you')
    assert.equal(approachOf(failed, [agent('broke', 'done')]).up[0]?.waits, 'failed', 'one whose agent has finished, too')
    for (const state of ['thinking', 'running']) {
        const handled = approachOf(failed, [agent('broke', state, 'Edit')])
        assert.deepEqual([handled.up.length, handled.down[0].failed], [0, 'verification'], `its agent ${state}: in hand, still said to have failed`)
    }
    assert.equal(approachOf(failed, [agent('broke', 'running', 'Edit'), agent('broke', 'needs-you', 'Bash')]).up[0].waits, 'agent', 'an agent that needs you comes first, whatever else is at work')
    assert.equal(approachOf(repo({ name: 'stale', gate: { current: false, result: 'failed' } })).up.length, 0, 'a failure on an older commit says nothing of this one')
    const reviewed = approachOf(repo({ name: 'review-8', review: 8, queue: { verdict: 'land now', green: true } }))
    assert.deepEqual([reviewed.up.length, reviewed.down[0].stage, reviewed.down[0].toMain], [0, 'verified', false], 'a review lane never lands, so it does not wait on you to, and has no way to main')
    assert.equal(approachOf(repo({ name: 'x' }), [{ repo: 'other', lane: 'x', state: 'needs-you' }]).up.length, 0, 'another repository\'s agent is not this lane\'s')

    // What joins them, the first to land named first, whichever way round the two were found, and once.
    const colliding = repo(
        { name: 'alpha', queue: { verdict: 'hold the gate', position: 1, collisions: [{ lane: 'beta', paths: ['a.js'] }, { lane: 'gone', paths: ['b.js'] }] } },
        { name: 'beta', queue: { verdict: 'gate now', position: 0, collisions: [{ lane: 'alpha', paths: ['a.js'] }] } }
    )
    assert.deepEqual(approachOf(colliding).pairs, [{ first: 'beta', then: 'alpha', paths: ['a.js'] }], 'a lane no longer on the field joins nothing')
    assert.deepEqual(approachOf({ id: 'demo', error: 'no', lanes: [] }), { up: [], down: [], pairs: [] }, 'a repository that cannot be read has nothing on the field')
})
