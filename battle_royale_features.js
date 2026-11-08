'use strict';
const RULES = require('./battle_royale.json');
function stats(m) {
  const outfit = RULES.equipment[m.outfit] || {},
    hand = RULES.equipment[m.weapon] || {};
  return {
    maxHp: 100 + (outfit.health || 0),
    armor: Math.min(25, (outfit.armor || 0) + (hand.armor || 0)),
    speed: RULES.speed + (outfit.speed || 0) + (m.boots ? 25 : 0),
    attack: RULES.baseDamage + (m.power || 0) * 10 + (outfit.attack || 0) + (hand.attack || 0),
    range: RULES.range + (hand.range || 0),
    siphon: 2 + (hand.siphon || 0),
  };
}
function useful(m, loot) {
  if (loot.kind === 'heal') return m.hp < stats(m).maxHp;
  if (loot.kind === 'shield') return m.shield < 75;
  if (loot.kind === 'power') return m.power < RULES.maxPower;
  if (loot.kind === 'boots') return !m.boots;
  if (loot.kind === 'outfit') return m.outfit !== loot.item;
  if (loot.kind === 'weapon') return m.weapon !== loot.item;
  return true;
}
function chat(r, m, d, now) {
  if (typeof d.text !== 'string' || now - (m.chatAt || 0) < 900) return;
  const text = d.text
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .trim()
    .slice(0, 180);
  if (!text) return;
  m.chatAt = now;
  r.chat ||= [];
  r.chat.push({
    id: ++r.chatId,
    name: m.name,
    text,
    team: m.team,
    scope: m.status === 'dead' ? 'spectators' : d.scope === 'team' ? 'team' : 'match',
  });
  r.chat = r.chat.slice(-30);
}
function podium(r) {
  const teams = new Map();
  for (const actor of r.actors.values()) {
    const previous = teams.get(actor.team);
    if (!previous)
      teams.set(actor.team, { rank: actor.team === r.winner ? 0 : actor.rank || 99, actor });
    else {
      previous.rank = Math.min(previous.rank, actor.team === r.winner ? 0 : actor.rank || 99);
      if (actor.kills > previous.actor.kills) previous.actor = actor;
    }
  }
  return [...teams.values()]
    .sort((a, b) => a.rank - b.rank || b.actor.kills - a.actor.kills)
    .slice(0, 3)
    .map((t) => t.actor);
}
module.exports = { stats, useful, chat, podium };
