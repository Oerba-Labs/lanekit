/**
 * Whether a process lanekit wrote down is still there, and still that process.
 *
 * A NUMBER ALONE PROVES NOTHING. A process id is given out again once its process has gone, so a record that names one
 * (the runner's lock, a turn's verifying, a full run, a scratch copy's lock) may be naming somebody else's program by the
 * time it is read. On 24 Dec 2026 a full run left `running` on 2 Dec had its number given to the iOS Simulator, and every
 * lane of its project waited six hours for it. So the command is asked for too. Not the process's start time beside the
 * number, which would be surer still: no record written so far holds one, and macOS and Linux each say it their own way.
 */

import { spawnSync } from 'node:child_process'

/** Whether a process of this machine's is still there: one owned by somebody else still counts. */
export const alive = (pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}

/** A ps that has not answered by now will not, and one command line is never this long. */
const PS_LIMITS = { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 }

/**
 * Whether a process is there and its command is the one expected.
 *
 * `-ww` because a command is looked for by the script it names, which is far along the line: procps cuts its lines to
 * COLUMNS where that is set, a pipe or not, and a cut line would make a real process a stranger.
 *
 * WHERE ps CANNOT SAY (not there, too slow, or a ps that takes no -p) THE PROCESS IS BELIEVED. The two mistakes are not
 * alike: believing a stranger keeps something waiting, which `lanes` shows and a person can end; disbelieving the real
 * one starts a second runner, or a verifying beside a full suite, and the red that follows reads as the branch's fault.
 */
export const running = (pid, command, ps = spawnSync) => {
    if (!alive(pid)) return false
    const asked = ps('ps', ['-ww', '-o', 'command=', '-p', String(pid)], PS_LIMITS)
    const said = String(asked.stdout ?? '').trim()
    // Asked again: a ps that found nothing because the process has just gone ends the same way as one that failed.
    if (asked.error || (asked.status !== 0 && !said)) return alive(pid)
    return command.test(said)
}
