'use strict';
// Run-local economy. Never reads or writes the account's wallet.
const SHOP = {
  range: { name: 'Tower range', base: 20, step: 20, cap: 4 },
  health: { name: 'Castle walls + repair', base: 25, step: 20, cap: 4 },
  support: { name: 'Helper cannon', base: 55, step: 35, cap: 3 },
};
const range = (r) => 220 + (r.upgrades?.range || 0) * 45;
const maxHp = (r) => 20 + (r.upgrades?.health || 0) * 5;
function offers(r) {
  return Object.entries(SHOP).map(([id, spec]) => ({
    id,
    name: spec.name,
    level: r.upgrades[id],
    cap: spec.cap,
    cost: spec.base + spec.step * r.upgrades[id],
  }));
}
function buy(r, id) {
  if (r.phase !== 'shop' || !Object.hasOwn(SHOP, id)) return false;
  const offer = offers(r).find((o) => o.id === id);
  if (offer.level >= offer.cap || r.gold < offer.cost) return false;
  r.gold -= offer.cost;
  r.upgrades[id]++;
  if (id === 'health') r.hp = Math.min(maxHp(r), r.hp + 10);
  for (const m of r.players.values()) m.ready = false;
  return true;
}
module.exports = { range, maxHp, offers, buy };
