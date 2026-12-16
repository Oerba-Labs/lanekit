#!/usr/bin/env node
/**
 * The runner of this machine's gate turns (lib/turns.mjs): takes the waiting tickets one at a time, verifies each lane,
 * holds a green's turn for its landing, and exits when no ticket is left. Started detached by whoever asks for a turn
 * where none is running, never by a person; `lane turns` shows what it is doing, and starts it where tickets wait with
 * nothing to take them.
 *
 *     node <lanekit>/dev/turns.mjs run
 */

import { runRunner } from '../lib/turns.mjs'

if (process.argv[2] !== 'run') {
    console.error('\n  usage: node dev/turns.mjs run   (started by lanekit itself; `lane turns` is the command a person types)\n')
    process.exit(2)
}
await runRunner()
