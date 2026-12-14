import { assertEquals } from '@std/assert'
import { parseIcal } from '@spy4x/time/ical'
import { eventInRange, type TimeRange } from './range.ts'

const ZONE = 'UTC'
const OCTOBER: TimeRange = {
  start: new Date('2026-10-10T00:00:00Z'),
  end: new Date('2026-10-20T00:00:00Z'),
}

/** A VCALENDAR with one VEVENT per list of lines. */
function calendar(...events: string[][]) {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0']
  for (const event of events) lines.push('BEGIN:VEVENT', 'UID:e1', ...event, 'END:VEVENT')
  lines.push('END:VCALENDAR')
  const parsed = parseIcal(lines.join('\r\n') + '\r\n')
  if (!parsed.success) throw new Error(parsed.error.message)
  return parsed.output
}

const inOctober = (...events: string[][]) => eventInRange(calendar(...events), OCTOBER, ZONE)

Deno.test('an event that ends at the range start is out, one that ends after it is in', () => {
  assertEquals(inOctober(['DTSTART:20261009T220000Z', 'DTEND:20261010T000000Z']), false)
  assertEquals(inOctober(['DTSTART:20261009T220000Z', 'DTEND:20261010T000100Z']), true)
})

Deno.test('an event with DURATION lasts that long', () => {
  assertEquals(inOctober(['DTSTART:20261009T230000Z', 'DURATION:PT1H']), false)
  assertEquals(inOctober(['DTSTART:20261009T230000Z', 'DURATION:PT2H']), true)
})

Deno.test('a DURATION in any case is read, and an unreadable or negative one keeps the event', () => {
  assertEquals(inOctober(['DTSTART:20261009T230000Z', 'DURATION:pt1h']), false)
  assertEquals(inOctober(['DTSTART:20261001T090000Z', 'DURATION:soon']), true)
  assertEquals(inOctober(['DTSTART:20261001T090000Z', 'DURATION:-PT1H']), true)
})

Deno.test('a zero-length event at the range start is in, one at its end is out', () => {
  assertEquals(inOctober(['DTSTART:20261010T000000Z']), true)
  assertEquals(inOctober(['DTSTART:20261020T000000Z']), false)
})

Deno.test('a repeating event is in by a later instance, and out once COUNT ends it', () => {
  assertEquals(inOctober(['DTSTART;VALUE=DATE:20260915', 'RRULE:FREQ=MONTHLY']), true)
  assertEquals(inOctober(['DTSTART;VALUE=DATE:20260915', 'RRULE:FREQ=MONTHLY;COUNT=1']), false)
})

Deno.test('an override moved into the range keeps the event', () => {
  const master = ['DTSTART:20260901T090000Z', 'RRULE:FREQ=DAILY;COUNT=2']
  const moved = ['RECURRENCE-ID:20260902T090000Z', 'DTSTART:20261012T090000Z']
  assertEquals(inOctober(master), false)
  assertEquals(inOctober(master, moved), true)
})

Deno.test('an event whose start or end cannot be resolved is kept', () => {
  assertEquals(inOctober(['DTSTART;TZID=Mars/Olympus:20260101T090000']), true)
  assertEquals(inOctober(['DTSTART:20261001T090000Z', 'DTEND:not-a-date']), true)
  assertEquals(inOctober(['DTSTART:20261001T090000Z', 'RRULE:FREQ=SOMETIMES']), true)
})

Deno.test('a repeating instance that starts before the range and runs into it is in', () => {
  const monthly = ['DTSTART:20260809T230000Z', 'DTEND:20260810T010000Z', 'RRULE:FREQ=MONTHLY']
  assertEquals(inOctober(monthly), true)
  assertEquals(inOctober([...monthly.slice(0, 2), 'RRULE:FREQ=MONTHLY;COUNT=2']), false)
})

Deno.test('a whole-day event without an end lasts until the next local midnight', () => {
  const from = (start: string): TimeRange => ({ start: new Date(start) })
  // 25 October 2026 in Berlin is 25 hours long: 23:30 local (22:30Z) is still inside it.
  const october = calendar(['DTSTART;VALUE=DATE:20261025'])
  assertEquals(eventInRange(october, from('2026-10-25T22:30:00Z'), 'Europe/Berlin'), true)
  // 29 March 2026 is 23 hours long: it is over at midnight on the 30th (22:00Z).
  const march = calendar(['DTSTART;VALUE=DATE:20260329'])
  assertEquals(eventInRange(march, from('2026-03-29T22:00:00Z'), 'Europe/Berlin'), false)
})

Deno.test('a repeating event whose only instance in the range is listed in EXDATE is out', () => {
  const yearly = ['DTSTART;VALUE=DATE:20251012', 'RRULE:FREQ=YEARLY']
  assertEquals(inOctober(yearly), true)
  assertEquals(inOctober([...yearly, 'EXDATE;VALUE=DATE:20261012']), false)
  // Several dates on one line, or on several lines, are all read.
  assertEquals(inOctober([...yearly, 'EXDATE;VALUE=DATE:20251012,20261012']), false)
  assertEquals(
    inOctober([...yearly, 'EXDATE;VALUE=DATE:20251012', 'EXDATE;VALUE=DATE:20261012']),
    false,
  )
})

Deno.test('an EXDATE on the first instance leaves the later ones in', () => {
  const daily = ['DTSTART:20261012T090000Z', 'RRULE:FREQ=DAILY;COUNT=2']
  assertEquals(inOctober([...daily, 'EXDATE:20261012T090000Z']), true)
  assertEquals(inOctober([...daily, 'EXDATE:20261012T090000Z,20261013T090000Z']), false)
  // Without a range start, too.
  const open = { end: OCTOBER.end }
  assertEquals(eventInRange(calendar([...daily, 'EXDATE:20261012T090000Z']), open, ZONE), true)
  assertEquals(
    eventInRange(calendar(['DTSTART:20261012T090000Z', 'EXDATE:20261012T090000Z']), open, ZONE),
    false,
  )
})

Deno.test('an EXDATE that cannot be read or matches no instance removes nothing', () => {
  const daily = ['DTSTART:20261012T090000Z', 'RRULE:FREQ=DAILY;COUNT=1']
  assertEquals(inOctober([...daily, 'EXDATE:not-a-date']), true)
  assertEquals(inOctober([...daily, 'EXDATE:20261012T100000Z']), true)
})

Deno.test('an event repeating by RDATE is kept, since RDATE dates are not read', () => {
  assertEquals(inOctober(['DTSTART:20260901T090000Z', 'RDATE:20261012T090000Z']), true)
})

/** A range from `start` to `end`, both instants. */
const between = (start: string, end: string): TimeRange => ({
  start: new Date(start),
  end: new Date(end),
})

Deno.test('a whole-day series is in on a day longer than its first one', () => {
  const daily = (start: string) => calendar([`DTSTART;VALUE=DATE:${start}`, 'RRULE:FREQ=DAILY'])
  // 29 March 2026 is 23 hours long in Berlin; 1 April lasts until 22:00Z, past 21:30Z.
  const spring = between('2026-04-01T21:30:00Z', '2026-04-01T21:45:00Z')
  assertEquals(eventInRange(daily('20260329'), spring, 'Europe/Berlin'), true)
  // 25 October 2026 is 25 hours long in Berlin: it lasts until 23:00Z, past 22:30Z.
  const fall = between('2026-10-25T22:30:00Z', '2026-10-25T22:45:00Z')
  assertEquals(eventInRange(daily('20261020'), fall, 'Europe/Berlin'), true)
})

Deno.test('a zoned series ends at its wall-clock DTEND when the clocks change', () => {
  const nightly = (start: string, end: string) =>
    calendar([
      `DTSTART;TZID=Europe/Berlin:${start}`,
      `DTEND;TZID=Europe/Berlin:${end}`,
      'RRULE:FREQ=DAILY',
    ])
  // The first night (22:00 to 04:00) loses an hour to the spring change; the night of 30 March
  // keeps all six and lasts until 04:00 local (02:00Z) on 31 March.
  const spring = between('2026-03-31T01:30:00Z', '2026-03-31T01:45:00Z')
  const fromSpring = nightly('20260328T220000', '20260329T040000')
  assertEquals(eventInRange(fromSpring, spring, 'Europe/Berlin'), true)
  // The night of 24 October (22:00 to 03:00) gains an hour and lasts until 02:00Z on 25 October.
  const fall = between('2026-10-25T01:30:00Z', '2026-10-25T01:45:00Z')
  const fromFall = nightly('20261020T220000', '20261021T030000')
  assertEquals(eventInRange(fromFall, fall, 'Europe/Berlin'), true)
})

Deno.test('a repeating instance that ends at the range start is out across a clock change', () => {
  // The last day, 25 October, ends at local midnight (23:00Z), not 24 hours after it starts.
  const days = calendar(['DTSTART;VALUE=DATE:20261020', 'RRULE:FREQ=DAILY;COUNT=6'])
  const afterDays = between('2026-10-25T23:00:00Z', '2026-10-26T00:00:00Z')
  assertEquals(eventInRange(days, afterDays, 'Europe/Berlin'), false)
  // The first night (22:00 to 03:00) gains an hour, six in all; the second keeps five and ends at
  // 03:00 local (02:00Z) on 26 October, not six hours after it starts.
  const nights = calendar([
    'DTSTART;TZID=Europe/Berlin:20261024T220000',
    'DTEND;TZID=Europe/Berlin:20261025T030000',
    'RRULE:FREQ=DAILY;COUNT=2',
  ])
  const afterNights = between('2026-10-26T02:00:00Z', '2026-10-26T02:30:00Z')
  assertEquals(eventInRange(nights, afterNights, 'Europe/Berlin'), false)
})
