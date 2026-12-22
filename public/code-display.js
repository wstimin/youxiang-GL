'use strict';

// Only numeric message IDs and deadlines survive a reload in this tab.
function createCodeDisplay(storage, now = Date.now) {
  const cacheKey = 'codemail:display:v1';
  const deadlines = new Map();
  try {
    for (const [key, until, validUntil] of JSON.parse(storage?.getItem(cacheKey) || '[]')) {
      if (/^(single|batch):\d+$/.test(key) && Number.isFinite(until) &&
          Number.isFinite(validUntil) && validUntil > now()) deadlines.set(key,{until,validUntil});
    }
  } catch { /* Storage can be disabled by the browser. */ }

  function apply(items, mode) {
    const time = now();
    const duration = mode === 'batch' ? 300000 : 60000;
    let changed = false;
    for (const [key, entry] of deadlines) {
      if (entry.validUntil <= time) { deadlines.delete(key); changed = true; }
    }
    const visible = items.map(message => {
      const validUntil = Date.parse(message?.expiresAt);
      if (!message?.code || !(validUntil > time) || !/^\d+$/.test(message.id)) return null;
      const key = mode + ':' + message.id;
      if (!deadlines.has(key)) {
        deadlines.set(key,{until:Math.min(time + duration, validUntil),validUntil});
        changed = true;
      }
      const until = Math.min(deadlines.get(key).until, validUntil);
      return until > time ? {...message, displayUntil:until} : null;
    });
    if (changed) {
      const entries = Array.from(deadlines, ([key,value]) => [key,value.until,value.validUntil]);
      try { storage?.setItem(cacheKey, JSON.stringify(entries)); } catch { /* Use memory only. */ }
    }
    return visible;
  }
  return apply;
}

function tabCodeDisplay() {
  let storage;
  try { storage = window.sessionStorage; } catch { /* Private browsing. */ }
  return createCodeDisplay(storage);
}

if (typeof module !== 'undefined') module.exports = {createCodeDisplay};
