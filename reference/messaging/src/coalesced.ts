/**
 * Runs `work` soon, never twice at once: a call while it runs has it run once more after. Stopped, it runs no more and
 * `stop` waits for the run in flight. `work` throws nothing: it handles its own errors.
 */
export const coalesced = (work: () => Promise<void>): { run: () => void; stop: () => Promise<void> } => {
    let running: Promise<void> | undefined
    let again = false
    let stopped = false
    return {
        run: () => {
            if (stopped) {
                return
            }
            if (running !== undefined) {
                again = true
                return
            }
            running = (async () => {
                do {
                    again = false
                    await work()
                } while (again && !stopped)
            })().finally(() => {
                running = undefined
            })
        },
        stop: async () => {
            stopped = true
            await running
        },
    }
}
