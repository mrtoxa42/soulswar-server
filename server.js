const WebSocket = require('ws');
const geoip = require('geoip-lite');
const crypto = require('crypto');
const fs = require('node:fs');
const path = require('node:path');
const { AdminService } = require('./admin_service');
const { level: competitiveLevel } = require('./competitive_power');
const { LiveDuel, syncSoul } = require('./live_duel');
const { Seasons } = require('./seasons');
const { SharedNpcs } = require('./shared_npcs');
const seasonStorage = process.env.SEASON_STORAGE || 'file';
if (!['file', 'memory'].includes(seasonStorage))
  throw Error('SEASON_STORAGE must be file or memory.');
if (process.env.RENDER && seasonStorage === 'file' && !process.env.SEASON_STATE_FILE)
  throw Error(
    'Set SEASON_STATE_FILE inside persistent storage, or explicitly choose SEASON_STORAGE=memory for reset-on-restart testing.',
  );
const seasons = new Seasons(
  seasonStorage === 'memory'
    ? null
    : process.env.SEASON_STATE_FILE || path.join(__dirname, '.state', 'seasons.json'),
);
if (seasonStorage === 'memory')
  console.warn(
    'Session-only season storage: restart clears scores, identities and undelivered season/raid receipts.',
  );
const sharedNpcs = new SharedNpcs();
const clientRelease = require('./client_release').releaseInfo(require('./client_release.json'));
const liveDuels = new LiveDuel((result) => {
  seasons.record(result);
  sharedNpcs.finish(result.room, result.duel, result.winner, result.loser);
});
const { TypingEvents } = require('./typing_events');
const typingEvents = new TypingEvents();
const { CityRaids } = require('./city_raids');
const cityRaids = new CityRaids(seasons, {
  busy: (room, p) =>
    typingEvents.active(room, p) ||
    [...room.duels.values()].some((d) => [d.first, d.second].includes(p.id)),
});
const { Presence } = require('./presence');
const presence = new Presence();
const { TowerDefense } = require('./tower_defense');
const towerDefense = new TowerDefense((p, data) => sendMiniGame(p, data), {
  busy: (p) => battleRoyale.busy(p) || notebookRacing.busy(p) || clans.busy(p),
});
const { BattleRoyale } = require('./battle_royale');
const battleRoyale = new BattleRoyale((p, data) => sendMiniGame(p, data), {
  busy: (p) => !!towerDefense.room(p) || notebookRacing.busy(p) || clans.busy(p),
});
const { NotebookRacing } = require('./notebook_racing');
const notebookRacing = new NotebookRacing((p, data) => sendMiniGame(p, data), {
  busy: (p) => !!towerDefense.room(p) || battleRoyale.busy(p) || clans.busy(p),
});
const tdTimer = setInterval(() => towerDefense.tick(), 50);
tdTimer.unref();
const brTimer = setInterval(() => battleRoyale.tick(), 50);
brTimer.unref();
const raceTimer = setInterval(() => notebookRacing.tick(), 50);
raceTimer.unref();
const { canDuel, pairKey, protectionReason, citySafe } = require('./duel_rules');
const Equipment = require('./equipment_rules');
const Regions = require('./region_rules');
const {
  Expeditions,
  WORLD: EXPEDITION_WORLD,
  RAID: EXPEDITION_RAID,
} = require('./expedition_rules');
const expeditions = new Expeditions((player, message) => {
  if (player.ws.readyState === WebSocket.OPEN) player.ws.send(JSON.stringify(message));
});
const expeditionTimer = setInterval(() => expeditions.tick(), 100);
expeditionTimer.unref();

const PORT = process.env.PORT || 8080;
const accounts = require('./accounts').createAccounts();
const matchMetrics = accounts.store?.pool
  ? new (require('./match_metrics').MatchMetrics)(accounts.store.pool)
  : null;
const rewardDelivery = accounts.store?.pool
  ? new (require('./durable_rewards').DurableRewards)(accounts.store.pool)
  : null;
function sendMiniGame(p, data) {
  if (matchMetrics) matchMetrics.record(p, data);
  // Departure metrics are internal and must not become a second client snapshot.
  if (data.metric_exit) return;
  const send = (player, message) => {
    if (player.ws.readyState === 1 && player.ws.bufferedAmount < 131072)
      player.ws.send(JSON.stringify(message));
  };
  if (rewardDelivery) rewardDelivery.deliver(p, data, send);
  else send(p, data);
}

const { Clans } = require('./clans');
const clans = new Clans(
  accounts,
  (p, data) => {
    if (p.ws.readyState === 1 && p.ws.bufferedAmount < 131072) p.ws.send(JSON.stringify(data));
  },
  {
    safe: (p) => p.zone === 'minigame_hub' || citySafe(p),
    filter: (text) => !containsBlockedTerm(text),
    busy: (p) =>
      !!towerDefense.room(p) ||
      battleRoyale.busy(p) ||
      notebookRacing.busy(p) ||
      p.cityRaidActive ||
      [...rooms.values()].some((r) =>
        [...r.duels.values()].some((d) => [d.first, d.second].includes(p.id)),
      ),
  },
);
const clanTimer = setInterval(() => clans.tick(), 50);
clanTimer.unref();
const { WebStats, cityRoom } = require('./web_site');
const webStats = new WebStats(accounts.store?.pool);
const httpServer = require('node:http').createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/portal-status') {
    return require('./portal_status').respond(rooms, res);
  }
  if (req.url.startsWith('/web-event/')) {
    req.resume();
    const ok = req.method === 'POST' && webStats.pool &&
      webStats.record(req.url.slice(11), require('./client_ip').clientIp(req));
    res.writeHead(ok ? 204 : 400, { 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  if (req.url.startsWith('/accounts/')) {
    accounts.handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(503);
      res.end();
    });
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end('{"status":"ok"}');
});
const wss = new WebSocket.Server({ noServer: true, maxPayload: 16384 });
require('./account_socket').attachAccountSocket(httpServer, wss, accounts, getClientIp);
httpServer.listen(PORT);

console.log(`WebSocket server starting on port ${PORT}`);

// Configuration
const ROOM_MAX_PLAYERS = 30;
const TARGET_ENTITIES = 25;
const MIN_BOTS = 5;
// Open background sockets are checked with protocol ping/pong, never position age.
const TICK_RATE = 100; // 10Hz
const MAX_USERNAME_LENGTH = 18;
const MAX_CHAT_LENGTH = 256;
const CHAT_WINDOW_MS = 10000;
const MAX_CHAT_MESSAGES_PER_WINDOW = 4;
const INTERNAL_MESSAGE_PREFIX = '__SYS__:';
const BLOCKED_TERMS = [
  'amk',
  'aq',
  'sik',
  'siker',
  'siktir',
  'sikik',
  'orospu',
  'orospucocu',
  'ibne',
  'pic',
  'piç',
  'yarrak',
  'gavat',
  'kahpe',
  'pezevenk',
  'fuck',
  'fucker',
  'shit',
  'bitch',
  'asshole',
  'cunt',
  'dick',
  'pussy',
  'nigger',
  'faggot',
  'retard',
  'kys',
];

const rooms = new Map();
const { SessionActivity } = require('./session_activity');
const activities = new SessionActivity((zone) => WORLD_ZONES.has(zone));
const keyFile =
  process.env.ADMIN_PUBLIC_KEYS_FILE || path.join(__dirname, 'admin_public_keys.json');
const admin = new AdminService({
  webStats,
  rooms,
  wss,
  activityPlayers: activities.players,
  keys: fs.existsSync(keyFile) ? JSON.parse(fs.readFileSync(keyFile, 'utf8')).keys : [],
  playerDetails: (p) => {
    if (![EXPEDITION_WORLD, EXPEDITION_RAID].includes(p.zone)) return {};
    const a = expeditions.account(p.id),
      s = expeditions.state(p);
    return {
      soul: Math.round(a.hp),
      max_soul: 100,
      carried_shards: a.carried,
      combat_target: a.target,
      raid_stage: p.zone === EXPEDITION_RAID ? (s?.stage ?? 0) : null,
      pending_rewards: a.receipts.length,
    };
  },
});

function rejectDuel(player, reason) {
  if (player && player.ws.readyState === WebSocket.OPEN) {
    player.ws.send(JSON.stringify({ type: 'duel_rejected', reason }));
  }
}

function cancelPlayerDuels(room, playerId, reason, onlyIncompatible = false) {
  for (const [key, duel] of room.duels) {
    if (duel.first !== playerId && duel.second !== playerId) continue;
    const first = liveDuels.actor(room, duel.first);
    const second = liveDuels.actor(room, duel.second);
    if (
      onlyIncompatible &&
      first &&
      second &&
      canDuel(competitiveLevel(first, second), competitiveLevel(second, first))
    )
      continue;
    room.duels.delete(key);
    rejectDuel(first, reason);
    rejectDuel(second, reason);
  }
}

async function refreshAccountPlayer(player) {
  if (
    !player.accountId ||
    !player.ws.accountToken ||
    Date.now() - (player.profileRefreshedAt || 0) < 500
  )
    return;
  player.profileRefreshedAt = Date.now();
  const account = await accounts.store.load(player.ws.accountToken);
  if (account) require('./game_identity').bind(player, account, player.accountClass);
  player.competitive_level = player.accountId ? player.level : 1;
}
function updatePlayerInfo(room, player, data) {
  if (player.accountId) {
    require('./game_identity').normalize(player);
    data.level = player.level;
    for (const field of Object.keys(Equipment.fields)) data[field] = player[field];
  }
  if (Number.isInteger(data.level) && data.level >= 1 && data.level <= 100000) {
    player.level = data.level;
  }
  data.level = player.level;
  for (const field of [
    'outfit',
    'vehicle',
    'hat',
    'face',
    'shoes',
    'accessory',
    'skin',
    'weapon',
  ]) {
    if (typeof data[field] === 'string') player[field] = data[field];
  }
  Equipment.normalize(player);
  data.class = player.class;
  for (const field of Object.keys(Equipment.fields)) data[field] = player[field];
  data.gear_stats = player.gear_stats;
  player.info_revision = (player.info_revision || 0) + 1;
  data.info_revision = player.info_revision;
  cancelPlayerDuels(room, player.id, 'street_group_changed', true);
}

function validateSystemEvent(room, player, payload) {
  if (player.cityRaidActive && ['pvp_incoming', 'pvp_reserve'].includes(payload?.ev)) {
    rejectDuel(player, 'raid_active');
    return false;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  payload.role = player.role || '';
  if (payload.ev === 'update_info') updatePlayerInfo(room, player, payload);
  if (payload.ev === 'player_dead') {
    player.dead = true;
    cityRaids.leave(room, player);
    typingEvents.leave(room, player, 'soul_empty');
    cancelPlayerDuels(room, player.id, 'opponent_died');
  }
  if (payload.ev === 'player_respawn' || payload.ev === 'player_revive') player.dead = false;
  if (!String(payload.ev).startsWith('pvp_')) return true;
  if (!Regions.pvpAllowed(player.zone) && player.zone !== EXPEDITION_RAID) {
    rejectDuel(player, 'class_region_is_pve');
    return false;
  }
  if ([EXPEDITION_WORLD, EXPEDITION_RAID].includes(player.zone)) {
    rejectDuel(player, 'use_expedition_combat');
    return false;
  }
  const rival = liveDuels.actor(room, payload.target_id);
  if (!rival || rival.id === player.id) {
    rejectDuel(player, 'opponent_unavailable');
    return false;
  }
  if (player.duel_protocol !== 1 || rival.duel_protocol !== 1) {
    rejectDuel(player, 'client_update_required');
    return false;
  }
  const key = pairKey(player.id, rival.id);
  if (!canDuel(competitiveLevel(player, rival), competitiveLevel(rival, player))) {
    cancelPlayerDuels(room, player.id, 'different_street_group', true);
    rejectDuel(player, 'different_street_group');
    return false;
  }
  if (rival.cityRaidActive) {
    rejectDuel(player, 'opponent_in_combat');
    return false;
  }
  const protection = protectionReason(player, rival);
  if (protection) {
    cancelPlayerDuels(room, player.id, protection);
    rejectDuel(player, protection);
    return false;
  }
  if (player.dead || rival.dead) {
    rejectDuel(player, 'opponent_unavailable');
    return false;
  }
  if (payload.ev === 'pvp_reserve') {
    if (!rival.npc || !player.shared_npcs) return false;
    const busy = [...room.duels.values()].some(
      (d) => [d.first, d.second].includes(player.id) || [d.first, d.second].includes(rival.id),
    );
    if (busy) {
      rejectDuel(player, 'opponent_in_combat');
      return false;
    }
    if (
      Math.hypot(player.x - rival.x, player.y - rival.y) > 350 ||
      Date.now() < (rival.resumeAt || 0)
    ) {
      rejectDuel(player, 'opponent_unavailable');
      return false;
    }
    room.duels.set(key, {
      first: player.id,
      second: rival.id,
      phase: 'reserved',
      ratio: 0.5,
      reservedUntil: Date.now() + 10000,
    });
    rival.busy = true;
    rival.vx = rival.vy = 0;
    rival.anim = 'idle';
    return false;
  }
  if (payload.ev === 'pvp_incoming') {
    if (
      rival.npc &&
      (!player.shared_npcs ||
        Math.hypot(player.x - rival.x, player.y - rival.y) > 350 ||
        Date.now() < (rival.resumeAt || 0))
    ) {
      rejectDuel(player, 'opponent_unavailable');
      return false;
    }
    const reserved = room.duels.get(key);
    const ownReservation =
      reserved?.phase === 'reserved' && reserved.first === player.id && rival.npc;
    const busy = [...room.duels.values()].some(
      (d) =>
        !(ownReservation && d === reserved) &&
        ([d.first, d.second].includes(player.id) || [d.first, d.second].includes(rival.id)),
    );
    if (busy) {
      rejectDuel(player, 'opponent_in_combat');
      return false;
    }
    room.duels.set(key, { first: player.id, second: rival.id, phase: 'pending', ratio: 0.5 });
    typingEvents.leave(room, player, 'pvp_challenge');
    if (rival.npc) {
      const duel = room.duels.get(key);
      duel.phase = 'active';
      duel.npcNext = Date.now() + 1200;
      rival.busy = true;
      liveDuels.start(room, duel);
      return false;
    }
    typingEvents.leave(room, rival, 'pvp_challenge');
    return true;
  }
  const duel = room.duels.get(key);
  if (!duel) return false;
  if (payload.ev === 'pvp_engage') {
    if (duel.phase !== 'pending' || player.id !== duel.second) return false;
    duel.phase = 'active';
    liveDuels.start(room, duel);
    return true;
  }
  if (payload.ev === 'pvp_push') {
    if (duel.phase !== 'active') return false;
    if (duel.live) {
      liveDuels.input(room, duel, player, rival, payload);
      return false;
    }
    if (
      Number.isInteger(payload.word_length) &&
      payload.word_length >= 6 &&
      payload.word_length <= 64 &&
      typeof payload.completed === 'boolean'
    ) {
      const boost = Number.isFinite(payload.beam_boost) ? payload.beam_boost : 1;
      payload.push = Equipment.combatPush(
        player,
        rival,
        payload.word_length,
        payload.completed,
        boost,
      );
      duel.ratio = Math.max(
        0,
        Math.min(1, duel.ratio + (player.id === duel.first ? payload.push : -payload.push)),
      );
      payload.ratio = player.id === duel.first ? duel.ratio : 1 - duel.ratio;
      return true;
    }
    // Older clients remain compatible within the bounded pre-equipment push range.
    if (!Number.isFinite(payload.push) || payload.push < 0 || payload.push > 0.208) return false;
    duel.ratio = Math.max(
      0,
      Math.min(1, duel.ratio + (player.id === duel.first ? payload.push : -payload.push)),
    );
    payload.ratio = player.id === duel.first ? duel.ratio : 1 - duel.ratio;
    return true;
  }
  if (payload.ev === 'pvp_dodged' || payload.ev === 'pvp_cancel' || payload.ev === 'pvp_finish') {
    if (payload.ev === 'pvp_dodged' && duel.phase !== 'pending') return false;
    if (payload.ev === 'pvp_finish' && duel.phase !== 'active') return false;
    if (payload.ev === 'pvp_finish' && duel.live) {
      if (payload.sender_won === false) liveDuels.finish(room, duel, rival.id, 'forfeit');
      return false;
    }
    room.duels.delete(key);
    return true;
  }
  return false;
}

function cleanText(value, maxLength) {
  if (typeof value !== 'string') return '';
  return Array.from(
    value
      .replace(/[\x00-\x1F\x7F]/g, '')
      .replace(/[\[\]]/g, '')
      .trim(),
  )
    .slice(0, maxLength)
    .join('');
}

function normalizeForModeration(value) {
  return value
    .toLocaleLowerCase('tr-TR')
    .replace(/[@4]/g, 'a')
    .replace(/0/g, 'o')
    .replace(/[1!]/g, 'i')
    .replace(/\$/g, 's')
    .replace(/[^a-zçğıöşü]/g, '')
    .replace(/(.)\1+/g, '$1');
}

function containsBlockedTerm(value) {
  const normalized = normalizeForModeration(value);
  return BLOCKED_TERMS.some((term) => normalized.includes(term));
}

function safeUsername(value) {
  const cleaned = cleanText(value, MAX_USERNAME_LENGTH);
  return cleaned && !containsBlockedTerm(cleaned) ? cleaned : 'ShadowTyper';
}

function sendChatError(ws, reason) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'chat_error', reason }));
  }
}

const WORLD_ZONES = new Set([
  'city',
  'ink_forest',
  'simulation',
  'medieval',
  'dustlands',
  'orbit',
  'underworld',
  'archive',
  'forest_hut',
]);
WORLD_ZONES.add('minigame_hub');
WORLD_ZONES.add(EXPEDITION_WORLD);
WORLD_ZONES.add(EXPEDITION_RAID);
for (const zone of Object.keys(Regions.classes)) WORLD_ZONES.add(zone);

function getOrCreateRoom(zone = 'city', instance = '') {
  for (const [roomId, room] of rooms.entries()) {
    if (
      room.zone === zone &&
      room.instance === instance &&
      room.players.size < (zone === EXPEDITION_RAID ? 4 : ROOM_MAX_PLAYERS)
    ) {
      return room;
    }
  }
  const newRoomId = crypto.randomUUID();
  const newRoom = {
    id: newRoomId,
    zone,
    instance,
    players: new Map(),
    duels: new Map(),
    botCount:
      Regions.classes[zone] || [EXPEDITION_WORLD, EXPEDITION_RAID].includes(zone)
        ? 0
        : TARGET_ENTITIES,
    interval: null,
  };
  rooms.set(newRoomId, newRoom);
  sharedNpcs.ensure(newRoom);

  // Start tick loop for this room
  newRoom.interval = setInterval(() => tickRoom(newRoom), TICK_RATE);
  return newRoom;
}

function getClientIp(req) {
  return require('./client_ip').clientIp(req);
}

function getCountry(ip) {
  // Localhost fallback
  if (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1') return 'US';
  const geo = geoip.lookup(ip);
  return geo ? geo.country : 'US';
}

function calculateBotCount(playerCount) {
  return Math.max(MIN_BOTS, TARGET_ENTITIES - playerCount);
}

function broadcast(room, message, excludeId = null) {
  const data = JSON.stringify({ ...message, zone: room.zone, room_id: room.id });
  for (const [id, player] of room.players.entries()) {
    if (id !== excludeId && player.ws.readyState === WebSocket.OPEN) {
      // Drop replaceable snapshots instead of building a stale TCP backlog.
      if (['state', 'roster'].includes(message.type) && player.ws.bufferedAmount > 65536) continue;
      if (
        message.type === 'state' &&
        (player.background || Date.now() - player.lastUpdate > 2000)
      ) {
        if (Date.now() - (player.lastBackgroundState || 0) < 1000) continue;
        player.lastBackgroundState = Date.now();
      }
      player.ws.send(data);
    }
  }
}

// One public representation for joins and recovery; never include ws, IP or
// private expedition/admin data. Missing one join/update must be recoverable.
function publicPlayer(p) {
  const result = {};
  for (const key of [
    'id',
    'zone',
    'name',
    'role',
    'duel_protocol',
    'class',
    'level',
    'country',
    'competitive_level',
    'x',
    'y',
    'vx',
    'vy',
    'anim',
    'flip',
    'dead',
    'outfit',
    'vehicle',
    'hat',
    'face',
    'shoes',
    'accessory',
    'weapon',
    'gear_stats',
    'skin',
    'info_revision',
  ])
    result[key] = p[key];
  Object.assign(
    result,
    require('./social_emotes').snapshot(
      p,
      Date.now(),
      !p.dead && Math.hypot(p.vx || 0, p.vy || 0) < 1 && !String(p.anim || '').startsWith('mount:'),
    ),
  );
  result.role = p.role || '';
  return result;
}

function sendRoster(room, recipient = null) {
  const message = { type: 'roster', players: [...room.players.values()].map(publicPlayer) };
  if (recipient)
    recipient.ws.send(JSON.stringify({ ...message, zone: room.zone, room_id: room.id }));
  else {
    const index = JSON.stringify({
      type: 'roster_index',
      zone: room.zone,
      room_id: room.id,
      players: [...room.players.values()].map((p) => ({
        id: p.id,
        info_revision: p.info_revision || 1,
      })),
    });
    let full;
    for (const p of room.players.values()) {
      if (p.ws.readyState !== WebSocket.OPEN || p.ws.bufferedAmount > 65536) continue;
      if (p.roster_index) p.ws.send(index);
      else {
        full ||= JSON.stringify({ ...message, zone: room.zone, room_id: room.id });
        p.ws.send(full);
      }
    }
  }
}

function tickRoom(room) {
  const now = Date.now();
  typingEvents.tick(room, now);
  cityRaids.tick(room);
  sharedNpcs.tick(room, liveDuels, now);
  sharedNpcs.sendStates(room, now);
  const stateUpdate = [];
  const staleIds = [];
  for (const duel of room.duels.values()) if (duel.phase === 'active') liveDuels.tick(room, duel);

  for (const [id, player] of room.players.entries()) {
    presence.tick(
      player,
      cityRaids.active(room, player) ||
        typingEvents.active(room, player) ||
        [...room.duels.values()].some((d) => d.live && [d.first, d.second].includes(id)),
    );
    if (player.ws.readyState !== WebSocket.OPEN) {
      staleIds.push(id);
    } else {
      stateUpdate.push({
        ...require('./social_emotes').snapshot(
          player,
          now,
          !player.dead &&
            Math.hypot(player.vx || 0, player.vy || 0) < 1 &&
            !String(player.anim || '').startsWith('mount:') &&
            !cityRaids.active(room, player) &&
            !typingEvents.active(room, player) &&
            ![...room.duels.values()].some((d) => d.live && [d.first, d.second].includes(id)),
        ),
        id: id,
        x: player.x,
        y: player.y,
        vx: player.vx,
        vy: player.vy,
        anim: player.anim,
        flip: player.flip,
      });
    }
  }

  // Handle stale players
  for (const id of staleIds) {
    const p = room.players.get(id);
    if (p.ws.readyState === WebSocket.OPEN) p.ws.close();
    handleDisconnect(room, id, true);
  }

  if (stateUpdate.length > 0) {
    broadcast(room, { type: 'state', zone: room.zone, players: stateUpdate });
  }
  if (now - (room.lastRoster || 0) >= 5000) {
    room.lastRoster = now;
    sendRoster(room);
  }

  // Update bot count if needed
  const currentBotCount =
    Regions.classes[room.zone] || [EXPEDITION_WORLD, EXPEDITION_RAID].includes(room.zone)
      ? 0
      : calculateBotCount(room.players.size);
  if (currentBotCount !== room.botCount) {
    room.botCount = currentBotCount;
    broadcast(room, { type: 'bot_count', count: currentBotCount });
  }

  // Cleanup empty room
  if (room.players.size === 0) {
    clearInterval(room.interval);
    rooms.delete(room.id);
    console.log(`Room ${room.id} deleted (empty)`);
  }
}

function handleDisconnect(room, playerId, disconnect = false) {
  if (room.players.has(playerId)) {
    towerDefense.leave(room.players.get(playerId));
    if (disconnect) battleRoyale.disconnect(room.players.get(playerId));
    else battleRoyale.leave(room.players.get(playerId));
    if (disconnect) notebookRacing.disconnect(room.players.get(playerId));
    else notebookRacing.leave(room.players.get(playerId));
    clans.leave(room.players.get(playerId));
    cancelPlayerDuels(room, playerId, 'opponent_disconnected');
    cityRaids.leave(room, room.players.get(playerId));
    expeditions.leave(room.players.get(playerId), disconnect);
    typingEvents.leave(room, room.players.get(playerId), 'left_region', disconnect);
    room.players.delete(playerId);
    console.log(`Player ${playerId} left room ${room.id}`);
    broadcast(room, { type: 'player_left', id: playerId });
  }
}

const presenceTimer = setInterval(() => {
  for (const ws of wss.clients) presence.probe(ws);
}, 15000);
presenceTimer.unref();
const seasonTimer = setInterval(() => {
  try {
    seasons.tick();
    for (const room of rooms.values())
      for (const p of room.players.values())
        if (p.seasonKey && p.ws.readyState === 1 && p.ws.bufferedAmount < 65536)
          p.ws.send(JSON.stringify(seasons.snapshot(p)));
  } catch (error) {
    console.error('Season state unavailable:', error.message);
  }
}, 2000);
seasonTimer.unref();

wss.on('connection', (ws, req) => {
  presence.attach(ws);
  const ip = getClientIp(req);
  const country = getCountry(ip);
  const playerId = crypto.randomUUID();
  const connectedAt = Date.now();
  let playerRoom = null;

  console.log(`New connection from ${ip} (${country}), assigned ID: ${playerId}`);

  ws.on('message', async (message) => {
    try {
      const data = JSON.parse(message);
      const now = Date.now();
      if (admin.handle(ws, data, playerId, ip)) return;
      if (admin.isAdminSocket(ws)) return;

      if (data.type === 'client_release_check') {
        if (!ws.releaseCheckAt || now - ws.releaseCheckAt >= 10000) {
          ws.releaseCheckAt = now;
          ws.send(JSON.stringify(clientRelease));
        }
        return;
      }

      if (data.type === 'session_activity') {
        const updated = activities.update(ws, playerId, data, {
          country,
          connectedAt,
          name: safeUsername(data.name),
        });
        if (updated?.first)
          ws.send(
            JSON.stringify({
              type: 'activity_ready',
              id: playerId,
              country,
              role: ws.developerRole ? 'Developer' : '',
              activity_protocol: 1,
              developer_support_protocol: 2,
            }),
          );
        return;
      }
      if (data.type === 'leave_room') {
        if (playerRoom) handleDisconnect(playerRoom, playerId);
        playerRoom = null;
        return;
      }

      if (data.type === 'join') {
        const joinSerial = (ws.joinSerial = (ws.joinSerial || 0) + 1);
        const zone = data.zone === undefined ? 'city' : data.zone;
        if (!WORLD_ZONES.has(zone)) {
          ws.send(JSON.stringify({ type: 'join_error', reason: 'unknown_zone' }));
          return;
        }
        if (!Regions.allowed(zone, data.class) && !ws.developerRole) {
          ws.send(JSON.stringify({ type: 'join_error', reason: 'class_restricted' }));
          return;
        }
        if (zone === EXPEDITION_RAID && !expeditions.authorize(playerId, data.expedition_ticket)) {
          ws.send(
            JSON.stringify({ type: 'expedition', event: 'error', reason: 'raid_ticket_required' }),
          );
          return;
        }
        let account = null;
        if (typeof data.account_token === 'string' && data.account_token) {
          if (!accounts.store) {
            ws.send(JSON.stringify({ type: 'join_error', reason: 'accounts_unavailable' }));
            return;
          }
          account = await accounts.store.load(data.account_token);
          if (!account || ws.readyState !== 1) {
            if (ws.readyState === 1)
              ws.send(JSON.stringify({ type: 'join_error', reason: 'sign_in_required' }));
            return;
          }
        }
        if (ws.joinSerial !== joinSerial || ws.readyState !== 1) return;
        if (playerRoom) handleDisconnect(playerRoom, playerId);
        const invitedRoom = cityRoom(rooms, zone, data.invite_room, ROOM_MAX_PLAYERS);
        playerRoom = invitedRoom || getOrCreateRoom(zone, zone === EXPEDITION_RAID ? data.expedition_ticket : '');
        const newPlayer = {
          ws: ws,
          id: playerId,
          role: ws.developerRole ? 'Developer' : '',
          info_revision: 1,
          city_raid_protocol: data.city_raid_protocol === 1 ? 1 : 0,
          roster_index: data.roster_index === 1,
          duel_protocol: data.duel_protocol === 1 ? 1 : 0,
          connectedAt,
          zone,
          name: safeUsername(data.name),
          class: data.class,
          level:
            Number.isInteger(data.level) && data.level >= 1 && data.level <= 100000
              ? data.level
              : 1,
          dead: false,
          country: country,
          outfit: data.outfit,
          vehicle: data.vehicle,
          hat: data.hat,
          face: data.face,
          shoes: data.shoes,
          accessory: data.accessory,
          weapon: data.weapon,
          skin: data.skin,
          x: Number.isFinite(data.x) ? data.x : 0,
          y: Number.isFinite(data.y) ? data.y : 0,
          vx: 0,
          vy: 0,
          anim: 'idle',
          flip: false,
          lastUpdate: now,
          chatTimestamps: [],
        };

        if (account) {
          ws.accountToken = data.account_token;
          require('./game_identity').bind(newPlayer, account, data.class);
        }
        newPlayer.competitive_level = newPlayer.accountId ? newPlayer.level : 1;
        Equipment.normalize(newPlayer);
        syncSoul(newPlayer, data);
        newPlayer.shared_npcs = data.shared_npcs === 1 && zone === 'city';
        const seasonToken =
          data.season_protocol === 1 ? seasons.attach(newPlayer, data.season_token) : '';
        presence.init(newPlayer, data);
        battleRoyale.reconnect(newPlayer);
        notebookRacing.reconnect(newPlayer);
        playerRoom.players.set(playerId, newPlayer);
        expeditions.join(newPlayer, playerRoom);
        console.log(`Player ${playerId} joined room ${playerRoom.id}`);

        // Send welcome to the new player
        const otherPlayers = [];
        for (const [id, p] of playerRoom.players.entries()) {
          if (id !== playerId) {
            otherPlayers.push(publicPlayer(p));
          }
        }

        ws.send(
          JSON.stringify({
            type: 'welcome',
            web_site: 1,
            invite_joined: Boolean(invitedRoom),
            competitive_level: newPlayer.competitive_level,
            account_economy: 1,
            durable_minigame_rewards: rewardDelivery ? 1 : 0,
            minigame_reconnect_seconds: 60,
            guest_pvp_power: 'starter',
            protocol: 2,
            server_version: '0.6.17',
            season_protocol: 1,
            developer_support_protocol: 2,
            season_token: seasonToken,
            season: seasons.snapshot(newPlayer),
            shared_npcs: newPlayer.shared_npcs ? 1 : 0,
            npcs: newPlayer.shared_npcs ? sharedNpcs.roster(playerRoom) : [],
            city_raids: 1,
            tower_defense: 1,
            battle_royale: 1,
            notebook_racing: 1,
            clans: 1,
            typing_events: 1,
            typing_event_soul: 1,
            presence_protocol: 1,
            duel_protocol: 1,
            typing_input_protocol: 2,
            activity_protocol: 1,
            role: newPlayer.role,
            room_id: playerRoom.id,
            roster_protocol: 1,
            join_revision: data.join_revision,
            zone,
            id: playerId,
            country: country,
            players: otherPlayers,
            serverTime: Date.now(),
            botCount: newPlayer.shared_npcs ? 0 : playerRoom.botCount,
          }),
        );

        // Broadcast player_joined to others
        broadcast(playerRoom, { type: 'player_joined', ...publicPlayer(newPlayer) }, playerId);
      } else if (playerRoom && playerRoom.players.has(playerId)) {
        const p = playerRoom.players.get(playerId);
        p.lastUpdate = now;

        if (data.type === 'clan') {
          clans.action(p, data);
        } else if (data.type === 'season_ack') {
          seasons.ack(p, data.id);
        } else if (data.type === 'npc_roster_request') {
          if (p.shared_npcs && now - (p.lastNpcRoster || 0) > 5000) {
            p.lastNpcRoster = now;
            ws.send(
              JSON.stringify({
                type: 'npc_roster',
                zone: p.zone,
                room_id: playerRoom.id,
                npcs: sharedNpcs.roster(playerRoom),
              }),
            );
          }
        } else if (data.type === 'roster_request') {
          if (now - (p.lastRosterRequest || 0) >= 1000) {
            p.lastRosterRequest = now;
            sendRoster(playerRoom, p);
          }
        } else if (data.type === 'city_raid') {
          if (p.city_raid_protocol === 1) cityRaids.action(playerRoom, p, data);
        } else if (data.type === 'tower_defense') {
          if (data.action === 'previews' && p.zone === 'minigame_hub') {
            if (now - (p.tdPreviewAt || 0) > 900) {
              p.tdPreviewAt = now;
              towerDefense.previews(p);
            }
          } else towerDefense.action(p, data);
        } else if (data.type === 'battle_royale') {
          if (data.action === 'previews' && p.zone === 'minigame_hub') {
            if (now - (p.brPreviewAt || 0) > 900) {
              p.brPreviewAt = now;
              battleRoyale.previews(p);
            }
          } else battleRoyale.action(p, data);
        } else if (data.type === 'notebook_racing') {
          if (data.action === 'previews' && p.zone === 'minigame_hub') {
            if (now - (p.racePreviewAt || 0) > 900) {
              p.racePreviewAt = now;
              notebookRacing.previews(p);
            }
          } else notebookRacing.action(p, data);
        } else if (data.type === 'typing_event') {
          if (!p.cityRaidActive) typingEvents.action(playerRoom, p, data);
        } else if (data.type === 'expedition') {
          if ([EXPEDITION_WORLD, EXPEDITION_RAID].includes(p.zone)) expeditions.action(p, data);
        } else if (data.type === 'presence') {
          presence.tick(
            p,
            cityRaids.active(playerRoom, p) ||
              typingEvents.active(playerRoom, p) ||
              [...playerRoom.duels.values()].some(
                (d) => d.live && [d.first, d.second].includes(playerId),
              ),
          );
          presence.policy(p, data);
        } else if (data.type === 'emote') {
          require('./social_emotes').start(
            p,
            data.id,
            now,
            p.zone === 'city' &&
              !p.dead &&
              Math.hypot(p.vx || 0, p.vy || 0) < 1 &&
              !String(p.anim || '').startsWith('mount:') &&
              !cityRaids.active(playerRoom, p) &&
              !typingEvents.active(playerRoom, p) &&
              ![...playerRoom.duels.values()].some(
                (d) => d.live && [d.first, d.second].includes(playerId),
              ),
          );
        } else if (data.type === 'pos') {
          if (!Number.isFinite(data.x) || !Number.isFinite(data.y)) return;
          presence.tick(
            p,
            cityRaids.active(playerRoom, p) ||
              typingEvents.active(playerRoom, p) ||
              [...playerRoom.duels.values()].some(
                (d) => d.live && [d.first, d.second].includes(playerId),
              ),
          );
          const acceptsSoul = presence.position(p, data);
          if (
            acceptsSoul &&
            now >= (p.soul_lock_until || 0) &&
            !cityRaids.active(playerRoom, p) &&
            !typingEvents.active(playerRoom, p) &&
            ![...playerRoom.duels.values()].some(
              (d) => d.live && [d.first, d.second].includes(playerId),
            )
          )
            syncSoul(p, data);
          if ([EXPEDITION_WORLD, EXPEDITION_RAID].includes(p.zone)) {
            const width = p.zone === EXPEDITION_RAID ? 5800 : 6000,
              height = p.zone === EXPEDITION_RAID ? 2200 : 4800;
            if (
              !Number.isFinite(data.x) ||
              !Number.isFinite(data.y) ||
              data.x < 150 ||
              data.y < 200 ||
              data.x > width - 100 ||
              data.y > height - 100
            )
              return;
            const stage = expeditions.state(p)?.stage || 0;
            if (
              p.zone === EXPEDITION_RAID &&
              ((stage === 0 && data.x > 1850) || (stage === 1 && data.x > 3850))
            )
              return;
          }
          p.x = data.x;
          p.y = data.y;
          p.vx = Number.isFinite(data.vx) ? data.vx : 0;
          p.vy = Number.isFinite(data.vy) ? data.vy : 0;
          p.anim = typeof data.anim === 'string' ? data.anim.slice(0, 64) : 'idle';
          p.flip = data.flip === true;
          if (citySafe(p)) cancelPlayerDuels(playerRoom, p.id, 'safe_zone');
        } else if (data.type === 'chat') {
          // Internal state messages are not displayed as chat by clients.
          // All human-written messages are validated and rate limited here,
          // not just in the client, so modified clients cannot bypass it.
          if (typeof data.msg !== 'string') {
            sendChatError(ws, 'invalid_message');
            return;
          }
          if (data.msg.startsWith(INTERNAL_MESSAGE_PREFIX)) {
            if (data.msg.length > 4096) return;
            const payload = JSON.parse(data.msg.slice(INTERNAL_MESSAGE_PREFIX.length));
            if (payload?.ev === 'update_info') await refreshAccountPlayer(p);
            if (playerRoom?.players.get(playerId) !== p) return;
            if (!validateSystemEvent(playerRoom, p, payload)) return;
            broadcast(playerRoom, {
              type: 'chat',
              id: playerId,
              name: p.name,
              class: p.class,
              msg: INTERNAL_MESSAGE_PREFIX + JSON.stringify(payload),
              country: p.country,
            });
            return;
          }
          const messageText = cleanText(data.msg, MAX_CHAT_LENGTH);
          const channel = data.channel === undefined ? 'global' : data.channel;
          if (
            !['global', 'region', 'team'].includes(channel) ||
            (channel === 'team' && !expeditions.account(p.id).party)
          ) {
            sendChatError(ws, channel === 'team' ? 'team_unavailable' : 'invalid_channel');
            return;
          }
          if (!messageText || containsBlockedTerm(messageText)) {
            sendChatError(ws, 'blocked_content');
            return;
          }
          p.chatTimestamps = p.chatTimestamps.filter(
            (timestamp) => now - timestamp < CHAT_WINDOW_MS,
          );
          if (p.chatTimestamps.length >= MAX_CHAT_MESSAGES_PER_WINDOW) {
            sendChatError(ws, 'rate_limited');
            return;
          }
          p.chatTimestamps.push(now);
          const chatMessage = {
            type: 'chat',
            channel,
            zone: p.zone,
            id: playerId,
            name: p.name,
            class: p.class,
            msg: messageText,
            country: p.country,
          };
          const encoded = JSON.stringify(chatMessage);
          for (const room of rooms.values()) {
            if (channel !== 'team' && !Regions.hears(channel, p.zone, room.zone)) continue;
            for (const recipient of room.players.values()) {
              if (
                channel === 'team' &&
                expeditions.account(recipient.id).party !== expeditions.account(p.id).party
              )
                continue;
              if (recipient.ws.readyState === WebSocket.OPEN) recipient.ws.send(encoded);
            }
          }
        } else if (data.type === 'update_info') {
          await refreshAccountPlayer(p);
          if (playerRoom?.players.get(playerId) !== p) return;
          updatePlayerInfo(playerRoom, p, data);
        }
      }
    } catch (e) {
      console.error('Invalid message received:', e);
    }
  });

  ws.on('close', () => {
    activities.close(playerId);
    admin.close(playerId);
    if (playerRoom) {
      handleDisconnect(playerRoom, playerId, true);
    }
  });

  ws.on('error', (error) => {
    console.error(`WebSocket error for ${playerId}:`, error);
  });
});
