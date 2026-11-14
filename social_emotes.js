'use strict';
const DATA = require('./social_emotes.json');
const entries = new Map(DATA.map((x) => [x.id, x]));
function clear(p) {
  p.socialEmote = '';
}
function start(p, id, now, allowed = true) {
  if (id === '') {
    if (!p.socialEmote) return false;
    clear(p);
    return true;
  }
  if (!allowed || !entries.has(id) || now - (p.lastEmoteAt ?? -Infinity) < 900) return false;
  p.lastEmoteAt = now;
  p.socialEmote = id;
  p.emoteStarted = now;
  p.emoteSerial = ((p.emoteSerial || 0) + 1) % 1000000;
  return true;
}
function snapshot(p, now, allowed = true) {
  const info = entries.get(p.socialEmote);
  if (!allowed || !info || (info.seconds && now - p.emoteStarted >= info.seconds * 1000)) clear(p);
  if (!p.socialEmote) return { emote: '' };
  return {
    emote: p.socialEmote || '',
    emote_seq: p.emoteSerial || 0,
    emote_age: p.socialEmote ? Math.max(0, (now - p.emoteStarted) / 1000) : 0,
  };
}
module.exports = { start, snapshot, clear, entries };
