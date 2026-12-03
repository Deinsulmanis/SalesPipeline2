'use strict';
// A recontact date from looser "later" wording, for ScaleLab replies already
// classified future_contact (booking flow, 2026-11-30). canonical-reply.js
// extractRecontactDate stays the strict rule every other path uses; this reads
// the phrasings it misses: "after the holidays", "Q1", "next year", "in a few
// weeks", "until January", "in the spring". A date that is not in the future
// gives ''. With no date at all, the router creates the task in
// DEFAULT_FOLLOW_UP_DAYS days, marked "date assumed".
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_FOLLOW_UP_DAYS = 30;
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october',
  'november', 'december'];
const MONTH_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const NUMBER_WORDS = { a: 1, an: 1, one: 1, two: 2, couple: 2, 'a couple': 2, 'a couple of': 2, three: 3, few: 3,
  'a few': 3, four: 4, five: 5, six: 6, several: 3 };

const iso = date => date.toISOString().slice(0, 10);
const utc = (year, month, day) => new Date(Date.UTC(year, month, day));

/** Weekend dates move to the Monday after. */
function businessDay(date) {
  const day = date.getUTCDay();
  if (day === 6) return new Date(date.getTime() + 2 * DAY_MS);
  if (day === 0) return new Date(date.getTime() + DAY_MS);
  return date;
}

function monthIndex(name) {
  const lower = String(name || '').toLowerCase();
  return MONTHS.findIndex(month => month.startsWith(lower.slice(0, 3)));
}

/** The next occurrence of month/day strictly after base. */
function nextOccurrence(base, month, day) {
  let date = utc(base.getUTCFullYear(), month, day);
  if (date.getTime() <= base.getTime()) date = utc(base.getUTCFullYear() + 1, month, day);
  return date;
}

function looseRecontactDate(text, { now } = {}) {
  const value = String(text || '').replace(/\s+/g, ' ');
  const baseMs = Date.parse(now || '');
  if (!value.trim() || !Number.isFinite(baseMs)) return '';
  const base = new Date(baseMs);
  const today = utc(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate());
  // New Year's week moves to January 5 (no one picks up on January 1).
  const settle = date => (date.getUTCMonth() === 0 && date.getUTCDate() < 5 ? utc(date.getUTCFullYear(), 0, 5) : date);
  const done = date => (date && date.getTime() > today.getTime() ? iso(businessDay(settle(date))) : '');

  // "in 2 weeks", "in a few weeks", "in a couple of months", "a few months from now"
  const span = /\b(?:in|after|give it|try (?:me|us|again) in)\s+(?:about |around |another )?(a couple of|a couple|a few|an?|one|two|three|four|five|six|several|couple|few|\d{1,2})\s+(weeks?|months?)\b/i.exec(value)
    || /\b(a couple of|a couple|a few|one|two|three|four|five|six|several|\d{1,2})\s+(weeks?|months?)\s+from now\b/i.exec(value);
  if (span) {
    const raw = span[1].toLowerCase();
    const count = /^\d+$/.test(raw) ? Number(raw) : NUMBER_WORDS[raw] || 0;
    if (count > 0 && count <= 12) {
      if (/^week/i.test(span[2])) return done(new Date(today.getTime() + count * 7 * DAY_MS));
      return done(utc(today.getUTCFullYear(), today.getUTCMonth() + count, today.getUTCDate()));
    }
  }
  if (/\bnext week\b/i.test(value)) return done(new Date(today.getTime() + 7 * DAY_MS));
  if (/\bnext month\b/i.test(value)) return done(utc(today.getUTCFullYear(), today.getUTCMonth() + 1, 1));

  // "Q1", "first quarter", "next quarter"
  const quarter = /\b(?:q([1-4])|(first|second|third|fourth|1st|2nd|3rd|4th) quarter)\b/i.exec(value);
  if (quarter) {
    const word = (quarter[2] || '').toLowerCase();
    const n = Number(quarter[1]) || ({ first: 1, '1st': 1, second: 2, '2nd': 2, third: 3, '3rd': 3, fourth: 4, '4th': 4 }[word]);
    return done(nextOccurrence(today, (n - 1) * 3, 1));
  }
  if (/\bnext quarter\b/i.test(value)) {
    return done(utc(today.getUTCFullYear(), (Math.floor(today.getUTCMonth() / 3) + 1) * 3, 1));
  }

  // "after the holidays", "after the new year", "in the new year", "next year", "early next year"
  if (/\b(?:after|past|following|once) (?:the )?(?:holidays?|new year(?:'s)?|first of the year|christmas)\b|\b(?:in|into|start of|beginning of|early) (?:the )?(?:new|next) year\b|\bnext year\b|\bafter (?:the )?(?:1st|first) of (?:the )?year\b/i.test(value)) {
    return done(nextOccurrence(today, 0, 5));
  }

  // "until January", "in March", "early April", "mid May", "end of June", "around September"
  const month = new RegExp(`\\b(until|till|til|after|in|around|by|early|mid|late|end of|beginning of|start of)\\s+(?:the\\s+)?(?:month of\\s+)?${MONTH_RE}\\b`, 'i').exec(value);
  if (month) {
    const index = monthIndex(month[2]);
    const when = month[1].toLowerCase();
    const day = when === 'mid' ? 15 : (when === 'late' || when === 'end of') ? 25 : 1;
    // "after March" means once March is over.
    if (when === 'after') return done(nextOccurrence(today, index + 1 > 11 ? 0 : index + 1, 1));
    if (index >= 0) return done(nextOccurrence(today, index, day));
  }

  // Seasons: "in the spring", "this summer", "in the fall"
  const season = /\b(?:in|this|next|by|around|until|after)\s+(?:the\s+)?(spring|summer|fall|autumn|winter)\b/i.exec(value);
  if (season) {
    const start = { spring: [2, 20], summer: [5, 21], fall: [8, 22], autumn: [8, 22], winter: [11, 21] }[season[1].toLowerCase()];
    return done(nextOccurrence(today, start[0], start[1]));
  }
  return '';
}

/** The default due date when a later reply names no date: base + 30 days, on a business day. */
function assumedRecontactDate(now) {
  const baseMs = Date.parse(now || '');
  if (!Number.isFinite(baseMs)) return '';
  const base = new Date(baseMs);
  return iso(businessDay(new Date(utc(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate()).getTime()
    + DEFAULT_FOLLOW_UP_DAYS * DAY_MS)));
}

module.exports = { DEFAULT_FOLLOW_UP_DAYS, looseRecontactDate, assumedRecontactDate, businessDay };
