/**
 * Lua for the admin control plane in Valkey, one script per operation (atomic on the server; time from the server's `TIME`
 * where a deadline matters, so instances agree whatever their own clocks say).
 *
 * Keys (all under `<prefix>:{petriflow}:admin:`, so a cluster keeps them in one slot): `state` (the shared desired state,
 * one JSON text), `commands` (sorted set of `<seq>|<json>`, score = seq), `cmdseq` (the counter), `instances` (sorted set of
 * instance ids, score = the moment the report expires) and `instance:<id>` (one report each, with a TTL).
 */
export const ADMIN_SCRIPTS = {
  /** KEYS: state. ARGV: expected ('' = nothing stored), next. 1 when written, 0 when the stored text was not `expected`. */
  cas: `
local current = redis.call('GET', KEYS[1])
if (current == false and ARGV[1] == '') or (current ~= false and current == ARGV[1]) then
  redis.call('SET', KEYS[1], ARGV[2])
  return 1
end
return 0
`,

  /** KEYS: instances, instance:<id>. ARGV: ttl ms, report JSON, id. Reports of dead instances are dropped on the way. */
  heartbeat: `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local ttl = tonumber(ARGV[1])
redis.call('SET', KEYS[2], ARGV[2], 'PX', ttl)
redis.call('ZADD', KEYS[1], now + ttl, ARGV[3])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
return 1
`,

  /**
   * KEYS: instances. ARGV: the prefix of the instance keys. The reports of the instances that are alive.
   * shortcut: at most 200 instances are listed.
   */
  instances: `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
local reports = {}
for _, id in ipairs(redis.call('ZRANGE', KEYS[1], 0, 199)) do
  local report = redis.call('GET', ARGV[1] .. id)
  if report then reports[#reports + 1] = report end
end
return reports
`,

  /** KEYS: commands, cmdseq. ARGV: command JSON. The new sequence number; only the newest 100 commands (and one hour) are kept. */
  commandAdd: `
local seq = redis.call('INCR', KEYS[2])
redis.call('ZADD', KEYS[1], seq, seq .. '|' .. ARGV[1])
redis.call('ZREMRANGEBYRANK', KEYS[1], 0, -101)
redis.call('PEXPIRE', KEYS[1], 3600000)
return seq
`,

  /** KEYS: commands. ARGV: seq. The `<seq>|<json>` members newer than seq, oldest first. */
  commandsSince: `
return redis.call('ZRANGEBYSCORE', KEYS[1], '(' .. ARGV[1], '+inf')
`,

  /** KEYS: cmdseq. The newest sequence number ever handed out, 0 when none. */
  commandHead: `
return tonumber(redis.call('GET', KEYS[1]) or '0')
`,
} as const;
