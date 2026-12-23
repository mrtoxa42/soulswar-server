'use strict';

// Only joined sockets live in room.players. NPCs and account-only sockets never enter it.
function snapshot(rooms, now) {
  const people = new Set();
  let raid = false;
  for (const room of rooms.values()) {
    for (const player of room.players.values()) {
      const ws = player.ws;
      if (ws?.readyState !== 1 || !(now - ws.lastPong <= 60000)) continue;
      people.add(player.accountId == null ? ws : String(player.accountId));
    }
    if (room.zone === 'city' && room.cityRaids) {
      for (const state of room.cityRaids.values()) {
        if (state.phase === 'active' && state.until > now) raid = true;
      }
    }
  }
  return { online: people.size, raid };
}

let cached;
let expires = 0;
function respond(rooms, res) {
  const now = Date.now();
  if (now >= expires) {
    cached = JSON.stringify(snapshot(rooms, now));
    expires = now + 3000;
  }
  res.writeHead(200, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': 'https://www.studyo42.com',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(cached);
}

module.exports = { snapshot, respond };
