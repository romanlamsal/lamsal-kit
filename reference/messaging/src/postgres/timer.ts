/** The longest wait `setTimeout` holds; a later moment is reached in steps of it. */
const LONGEST_WAIT_MS = 2_147_483_647

/** One timer, set to one moment at a time: setting it again replaces the moment, `undefined` clears it. */
export type Timer = {
    set: (moment: Date | undefined) => void
}

export const createTimer = (fire: () => void): Timer => {
    let handle: NodeJS.Timeout | undefined
    let due: number | undefined
    const arm = () => {
        clearTimeout(handle)
        handle = undefined
        if (due === undefined) {
            return
        }
        handle = setTimeout(
            () => {
                if (due !== undefined && due > Date.now()) {
                    arm()
                    return
                }
                due = undefined
                fire()
            },
            Math.min(Math.max(due - Date.now(), 0), LONGEST_WAIT_MS),
        )
    }
    return {
        set: moment => {
            due = moment?.getTime()
            arm()
        },
    }
}
