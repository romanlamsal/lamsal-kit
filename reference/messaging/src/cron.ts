// How the clock reads a scheduled task's cron: in the task's time zone, across DST changes, by cron-parser.
import { CronExpressionParser } from "cron-parser"
import type { ScheduledTask } from "./ports.ts"

type Schedule = Pick<ScheduledTask, "cron" | "timeZone">

/** The first Slot of `schedule` later than `after`. */
export const slotAfter = ({ cron, timeZone }: Schedule, after: Date): Date =>
    CronExpressionParser.parse(cron, { currentDate: after, tz: timeZone }).next().toDate()

/** Whether `moment` is a Slot of `schedule`: a cron changed since its Firing was written may no longer have it. */
export const isSlot = (schedule: Schedule, moment: Date): boolean =>
    slotAfter(schedule, new Date(moment.getTime() - 1)).getTime() === moment.getTime()
