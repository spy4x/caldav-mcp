// ── Time ranges applied here instead of by the server ──
// A calendar subscription is read whole (`readSubscription`), so the time range the server applies
// to a normal calendar's REPORT is applied here, with the same rule (RFC 4791 §9.9): an event is in
// the range when one of its instances overlaps it. When the answer is unsure, the event is kept: a
// missing event is a silent wrong answer, an extra one is one the model can see and skip.

import {
  getProperties,
  getProperty,
  type IcalComponent,
  IcalDateKind,
  type IcalDateValue,
  readDate,
  resolveInstant,
} from '@spy4x/time/ical'
import { type Duration, durationMs, readDuration } from '@spy4x/time/ical-duration'
import { nextOccurrence, parseRrule } from '@spy4x/time/rrule'
import { dayEndInstant } from './dates.ts'

/** A range of instants; a missing side is open. The end is exclusive. */
export interface TimeRange {
  start?: Date
  end?: Date
}

/** A non-negative DURATION, or `undefined` when it cannot be read. */
function readLength(text: string): Duration | undefined {
  const duration = readDuration(text)
  return duration && !duration.negative ? duration : undefined
}

/**
 * When one instance starts and how long it lasts; `ms` is unknown when its end cannot be read.
 * `end` is its end on the wall clock, set when start and end are both dates or local times: a
 * later instance then ends at the same wall-clock distance from its start, which is an hour more
 * or less than `ms` when the clocks change in between. `exact` is added to that end as elapsed
 * time: the hours of a DURATION such as `P1DT2H`, whose days count on the wall clock.
 */
interface Span {
  value: IcalDateValue
  start: Date
  ms: number | undefined
  end?: IcalDateValue
  exact?: number
}

/** A day in milliseconds: more than the clocks of any zone ever change at once. */
const DAY_MS = 24 * 60 * 60 * 1000

/** A date value's wall-clock reading as milliseconds, as if it were UTC. */
function wallMs(value: IcalDateValue): number {
  return Date.parse(`${value.date}T${value.time ?? '00:00:00'}Z`)
}

/** The wall-clock readings iCalendar dates can take: years 0001 to 9999. */
const FIRST_WALL_MS = Date.parse('0001-01-01T00:00:00Z')
const LAST_WALL_MS = Date.parse('9999-12-31T23:59:59Z')

/**
 * `value` moved by `ms` on its wall clock, keeping its kind and zone; `undefined` when it cannot
 * be read as a plain date and time (a leap second, `23:59:60`) or leaves the years 0001 to 9999.
 */
function shiftWall(value: IcalDateValue, ms: number): IcalDateValue | undefined {
  const at = wallMs(value) + ms
  if (!(at >= FIRST_WALL_MS && at <= LAST_WALL_MS)) return undefined
  const iso = new Date(at).toISOString()
  const shifted = { ...value, date: iso.slice(0, 10) }
  if (value.time !== undefined) shifted.time = iso.slice(11, 19)
  return shifted
}

function spanOf(event: IcalComponent, zone: string): Span | undefined {
  const dtstart = getProperty(event, 'DTSTART')
  const value = dtstart && readDate(dtstart)
  const start = value && resolveInstant(value, { zone })
  if (!value || !start) return undefined
  const dtend = getProperty(event, 'DTEND')
  if (dtend) {
    const endValue = readDate(dtend)
    const end = endValue && resolveInstant(endValue, { zone })
    const ms = end && end.getTime() - start.getTime()
    const wall = value.kind !== IcalDateKind.Utc && endValue?.kind !== IcalDateKind.Utc
    return wall && ms !== undefined ? { value, start, ms, end: endValue! } : { value, start, ms }
  }
  const duration = getProperty(event, 'DURATION')
  if (duration) return durationSpan(value, start, readLength(duration.value), zone)
  // RFC 5545 §3.6.1: no end means one day for a date, the moment itself for a time.
  if (value.kind !== IcalDateKind.Date) return { value, start, ms: 0 }
  const end = dayEndInstant(value.date, zone)
  const wallEnd = end && shiftWall(value, DAY_MS)
  if (!end || !wallEnd) return { value, start, ms: undefined }
  return { value, start, ms: end.getTime() - start.getTime(), end: wallEnd }
}

/**
 * The span of an event that lasts `duration`. RFC 5545 §3.3.6: its weeks and days are calendar
 * days, which last 23 or 25 hours when the clocks change, so they move the wall clock of a date,
 * floating or zoned start; its hours, minutes and seconds are exact. A UTC start has no clock
 * change, so all of it is exact.
 */
function durationSpan(
  value: IcalDateValue,
  start: Date,
  duration: Duration | undefined,
  zone: string,
): Span {
  if (!duration) return { value, start, ms: undefined }
  const [weeks = 0, days = 0] = duration.units
  const total = durationMs(duration)
  if (value.kind === IcalDateKind.Utc || weeks + days === 0) return { value, start, ms: total }
  const dayMs = (weeks * 7 + days) * DAY_MS
  const wallEnd = shiftWall(value, dayMs)
  const end = wallEnd && resolveInstant(wallEnd, { zone })
  if (!wallEnd || !end) return { value, start, ms: undefined }
  const exact = total - dayMs
  return { value, start, ms: end.getTime() + exact - start.getTime(), end: wallEnd, exact }
}

/** Whether an instance overlaps the range; one with an unknown end counts once it has started. */
function overlaps(start: Date, ms: number | undefined, range: TimeRange): boolean {
  if (range.end && start >= range.end) return false
  if (!range.start || ms === undefined) return true
  return ms > 0 ? start.getTime() + ms > range.start.getTime() : start >= range.start
}

/**
 * The start instants, in milliseconds, that the EXDATE lines of `event` remove. An item that
 * cannot be read removes nothing, so its instance is kept.
 */
function excludedStarts(event: IcalComponent, zone: string): Set<number> {
  const starts = new Set<number>()
  for (const property of getProperties(event, 'EXDATE')) {
    for (const item of property.value.split(',')) {
      const value = readDate({ ...property, value: item })
      const at = value && resolveInstant(value, { zone })
      if (at) starts.add(at.getTime())
    }
  }
  return starts
}

/**
 * Whether the event in `root` (a master VEVENT and its RECURRENCE-ID overrides) has an instance in
 * `range`. Dates and floating times are read in `zone`. An instance whose start an EXDATE lists
 * does not count. Kept, never dropped, when its start, end or repeat rule cannot be read, and
 * when it repeats by RDATE (not expanded here): each of those may be in range.
 */
export function eventInRange(root: IcalComponent, range: TimeRange, zone: string): boolean {
  const events = root.components.filter((c) => c.name === 'VEVENT')
  const master = events.find((c) => getProperty(c, 'RECURRENCE-ID') === undefined)
  for (const override of events) {
    if (override === master) continue
    const span = spanOf(override, zone)
    if (!span || overlaps(span.start, span.ms, range)) return true
  }
  const span = master && spanOf(master, zone)
  if (!span) return true
  const excluded = excludedStarts(master!, zone)
  const first = !excluded.has(span.start.getTime())
  if (first && overlaps(span.start, span.ms, range)) return true
  // No instance comes before the first one, which was just checked.
  if (range.end && span.start >= range.end) return false
  if (first && (!range.start || span.ms === undefined)) return false
  if (span.ms === undefined) return true
  if (getProperty(master!, 'RDATE')) return true
  const rrule = getProperty(master!, 'RRULE')
  if (!rrule) return false
  const rule = parseRrule(rrule.value)
  if (!rule.success) return true
  // An instance can last up to a day longer than the first one when the clocks change in between
  // (a whole day of 25 hours after a first one of 23), so the search starts that much earlier and
  // checks each instance's own end.
  // A DTEND before DTSTART makes `ms` negative; each instance then counts as its start moment, so
  // the search must not start later than the range does.
  let after = range.start
    ? new Date(range.start.getTime() - Math.max(span.ms, 0) - DAY_MS)
    : span.start
  // Instances come at most one a day, so the few that end before the range are passed quickly.
  for (;;) {
    const next = nextOccurrence(rule.output, { start: span.value, after, timeZone: zone })
    if (!next.success) return true
    if (next.output === null) return false
    const at = resolveInstant(next.output, { zone })
    if (!at) return true
    if (range.end && at >= range.end) return false
    after = at
    if (excluded.has(at.getTime())) continue
    const end = span.end ? endOf(span, next.output, zone) : new Date(at.getTime() + span.ms)
    if (!end) return true
    if (overlaps(at, end.getTime() - at.getTime(), range)) return true
  }
}

/** When the instance of `span` that starts at the wall-clock `value` ends; dates read in `zone`. */
function endOf(span: Span, value: IcalDateValue, zone: string): Date | undefined {
  const wallEnd = shiftWall(span.end!, wallMs(value) - wallMs(span.value))
  const end = wallEnd && resolveInstant(wallEnd, { zone })
  return end && new Date(end.getTime() + (span.exact ?? 0))
}
