'use strict';
const events = new Set(['visit','play','menu','tutorial','lobby','city','invite','invited','joined',
  'registered','login','logout','reward','active_60','active_180','active_300','load_error']);
function cityRoom(rooms, zone, id, capacity) {
  const room = zone === 'city' && typeof id === 'string' && rooms.get(id);
  return room && room.zone === 'city' && !room.instance && room.players.size < capacity ? room : null;
}
class WebStats {
  constructor(pool) {
    this.pool = pool;
    this.pending = new Map();
    this.limits = new Map();
    this.recent = [];
    this.lastRead = 0;
    if (pool) setInterval(() => this.flush(), 15000).unref();
  }
  record(event, ip, now = Date.now()) {
    if (!events.has(event)) return false;
    if (this.minute !== Math.floor(now / 60000)) {
      this.limits.clear();
      this.minute = Math.floor(now / 60000);
    }
    const count = this.limits.get(ip) || 0;
    if (count >= 120 || (!count && this.limits.size >= 10000)) return false;
    this.limits.set(ip, count + 1);
    const key = new Date(now).toISOString().slice(0,10) + '/' + event;
    this.pending.set(key, (this.pending.get(key) || 0) + 1);
    return true;
  }
  async flush() {
    if (!this.pool || !this.pending.size || this.writing) return;
    this.writing = true;
    const batch = this.pending;
    this.pending = new Map();
    try {
      await this.pool.query(
        `INSERT INTO sw_web_stats(day,event,total)
         SELECT split_part(k,'/',1)::date,split_part(k,'/',2),v::bigint
         FROM jsonb_each_text($1::jsonb) AS t(k,v)
         ON CONFLICT(day,event) DO UPDATE SET total=sw_web_stats.total+excluded.total`,
        [JSON.stringify(Object.fromEntries(batch))]);
    } catch {
      for (const [k,v] of batch) this.pending.set(k,(this.pending.get(k)||0)+v);
      console.warn('Web counters pending retry');
    } finally { this.writing = false; }
  }
  snapshot() {
    if (this.pool && Date.now()-this.lastRead > 30000) {
      this.lastRead = Date.now();
      this.pool.query(`SELECT day::text AS day,jsonb_object_agg(event,total) AS counts
        FROM sw_web_stats WHERE day >= (now() AT TIME ZONE 'UTC')::date - 6
        GROUP BY day ORDER BY day DESC`).then(r => { this.recent = r.rows; })
        .catch(() => console.warn('Web report unavailable'));
    }
    return this.recent;
  }
}
module.exports = { WebStats, cityRoom };
