'use strict';

// Calendar months clamp to the last day of the target month. Use the same
// clock in the browser and on the host, independent of their local time zones.
function expiryDate(term, from = new Date()) {
  if (term?.unit === 'never') return null;
  const amount = term?.value;
  if (!Number.isSafeInteger(amount) || amount < 1 || !['days','months','years'].includes(term.unit)) return undefined;
  const offset = term.offset ?? 0;
  if (!Number.isInteger(offset) || Math.abs(offset)>840) return undefined;
  const date = new Date(new Date(from).getTime()+offset*60000);
  if (term.unit === 'days') date.setUTCDate(date.getUTCDate() + amount);
  else {
    const day = date.getUTCDate();
    date.setUTCMonth(date.getUTCMonth() + amount * (term.unit === 'years' ? 12 : 1), 1);
    const last = new Date(date);
    last.setUTCMonth(last.getUTCMonth() + 1, 0);
    date.setUTCDate(Math.min(day, last.getUTCDate()));
  }
  date.setTime(date.getTime()-offset*60000);
  return Number.isFinite(date.getTime()) && date.getUTCFullYear() <= 9999 ? date : undefined;
}

if (typeof module !== 'undefined') module.exports = {expiryDate};
