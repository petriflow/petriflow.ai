/**
 * Lua for the Valkey batch store, one script per operation. Each runs atomically on the server and takes the time
 * from the server (`TIME`), so every instance agrees on expiry whatever its own clock says.
 *
 * Every script gets ARGV[1] = key prefix ending in `{petriflow}:`, ARGV[2] = idle TTL ms, ARGV[3] = max lifetime ms,
 * then its own arguments. KEYS[1] is the `batches` sorted set (member = batch id, score = the moment the batch
 * expires); for one batch KEYS[2] and KEYS[3] are its hash and its process hash. Every key shares the hash tag, so
 * the keys a script builds itself (the other batches while sweeping) live in the same cluster slot.
 *
 * Open batches, retained bytes and a client's open batches are derived from the live batches instead of being kept
 * as counters: a counter drifts as soon as a key expires or is lost behind the scripts' back, a derived value cannot.
 *
 * shortcut: the derived values cost one hash read per open batch on create and add; fine for the default of 10
 * batches, and PACKAGE_MAX_BATCHES in the thousands would make every create a millisecond-scale script.
 */
const PRELUDE = `
local Z = KEYS[1]
local P = ARGV[1]
local IDLE = tonumber(ARGV[2])
local LIFE = tonumber(ARGV[3])
-- The batch keys outlive their expiry by this long, so a sweep or refresh still finds them; then the server drops them.
local GRACE = 60000
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local function bkey(id) return P .. 'batch:' .. id end
local function expiry(created, touched) return math.min(touched + IDLE, created + LIFE) end

local function drop(id)
  redis.call('DEL', bkey(id), bkey(id) .. ':p')
  redis.call('ZREM', Z, id)
end

-- Records a touch: stored time, expiry score and the safety-net TTL of both hashes.
local function save(id, created, touched)
  local e = expiry(created, touched)
  local ttl = math.max(e - now + GRACE, 1000)
  redis.call('HSET', bkey(id), 'touchedAt', touched)
  redis.call('ZADD', Z, e, id)
  redis.call('PEXPIRE', bkey(id), ttl)
  redis.call('PEXPIRE', bkey(id) .. ':p', ttl)
end

-- createdAt and touchedAt of a live batch. An expired batch is removed on the way; a missing one is not live.
local function live(id)
  local f = redis.call('HMGET', bkey(id), 'createdAt', 'touchedAt')
  if not f[1] then
    redis.call('ZREM', Z, id)
    return nil
  end
  local created, touched = tonumber(f[1]), tonumber(f[2])
  if now > expiry(created, touched) then
    drop(id)
    return nil
  end
  return created, touched
end

local function sweep()
  local removed = 0
  for _, id in ipairs(redis.call('ZRANGEBYSCORE', Z, '-inf', '(' .. now)) do
    drop(id)
    removed = removed + 1
  end
  return removed
end

-- Open batches, retained bytes, and how many open batches belong to client (nil: not asked). Call after sweep().
local function usage(client)
  local open, retained, held = 0, 0, 0
  for _, id in ipairs(redis.call('ZRANGE', Z, 0, -1)) do
    local f = redis.call('HMGET', bkey(id), 'bytes', 'manifestBytes', 'client')
    if f[1] then
      open = open + 1
      retained = retained + tonumber(f[1]) + tonumber(f[2])
      if client and f[3] == client then held = held + 1 end
    end
  end
  return open, retained, held
end

local function info(id)
  local f = redis.call('HMGET', bkey(id), 'appId', 'validate', 'createdAt', 'touchedAt', 'count', 'bytes', 'manifestBytes')
  return {'OK', f[1], f[2], f[3], f[4], f[5], f[6], f[7]}
end
`;

const script = (body: string) => PRELUDE + body;

export const SCRIPTS = {
  /** ARGV: id, appId, validate(0|1), client('' = none), fixed, perId, listIds(0|1), metadata JSON('' = none), manifest bytes, maxBatches, maxRetained, perClient */
  create: script(`
local id, appId, validate, client = ARGV[4], ARGV[5], ARGV[6], ARGV[7]
local fixed, perId, listIds, metadata, manifest = ARGV[8], ARGV[9], ARGV[10], ARGV[11], ARGV[12]
local maxBatches, maxRetained, perClient = tonumber(ARGV[13]), tonumber(ARGV[14]), tonumber(ARGV[15])
sweep()
local open, retained, held = usage(client)
if open >= maxBatches then return {'BATCHES'} end
if client ~= '' and perClient > 0 and held >= perClient then return {'QUOTA'} end
if retained + #manifest > maxRetained then return {'FULL'} end
redis.call('HSET', bkey(id), 'appId', appId, 'validate', validate, 'createdAt', now, 'count', 0, 'bytes', 0,
  'idBytes', 0, 'manifestBytes', #manifest, 'fixed', fixed, 'perId', perId, 'listIds', listIds)
if client ~= '' then redis.call('HSET', bkey(id), 'client', client) end
if metadata ~= '' then redis.call('HSET', bkey(id), 'metadata', metadata) end
if #manifest > 0 then redis.call('HSET', bkey(id), 'manifest', manifest) end
save(id, now, now)
return info(id)
`),

  /** ARGV: id, renew(0|1). Live batch info, optionally renewing the idle window. */
  peek: script(`
local id = ARGV[4]
local created = live(id)
if not created then return {'GONE'} end
if ARGV[5] == '1' then save(id, created, now) end
return info(id)
`),

  /** ARGV: id. Renews the idle window of a batch that is inside its absolute lifetime, even past the idle window. */
  refresh: script(`
local id = ARGV[4]
local created = tonumber(redis.call('HGET', bkey(id), 'createdAt'))
if not created or now > created + LIFE then return 0 end
save(id, created, now)
return 1
`),

  /** ARGV: id, maxProcesses, maxPackage, maxRetained, then process id / content pairs. */
  add: script(`
local id = ARGV[4]
local maxProcesses, maxPackage, maxRetained = tonumber(ARGV[5]), tonumber(ARGV[6]), tonumber(ARGV[7])
sweep()
local created = live(id)
if not created then return {'GONE'} end

local files = (#ARGV - 7) / 2
local added, addedIdBytes = 0, 0
for i = 1, files do
  local pid = ARGV[6 + 2 * i]
  if redis.call('HEXISTS', bkey(id) .. ':p', pid) == 1 then return {'DUP', pid} end
  added = added + #ARGV[7 + 2 * i]
  addedIdBytes = addedIdBytes + #pid
end

local f = redis.call('HMGET', bkey(id), 'count', 'bytes', 'idBytes', 'fixed', 'perId', 'listIds')
local count, bytes, idBytes = tonumber(f[1]), tonumber(f[2]), tonumber(f[3])
if count + files > maxProcesses then return {'COUNT'} end
-- Package size: the processes plus the manifest, which is uploaded (fixed) or generated (fixed + a constant and the id per process).
local size = tonumber(f[4]) + bytes + added
if f[6] == '1' then size = size + tonumber(f[5]) * (count + files) + idBytes + addedIdBytes end
if size > maxPackage then return {'BYTES'} end
local open, retained = usage(nil)
if retained + added > maxRetained then return {'FULL'} end

for i = 1, files do
  redis.call('HSET', bkey(id) .. ':p', ARGV[6 + 2 * i], ARGV[7 + 2 * i])
end
redis.call('HINCRBY', bkey(id), 'count', files)
redis.call('HINCRBY', bkey(id), 'bytes', added)
redis.call('HINCRBY', bkey(id), 'idBytes', addedIdBytes)
save(id, created, now)
return info(id)
`),

  /** ARGV: id. Reply: OK, metadata JSON, manifest, then process id / size pairs. Read with the bytes decoder. */
  read: script(`
local id = ARGV[4]
if not live(id) then return {'GONE'} end
local f = redis.call('HMGET', bkey(id), 'metadata', 'manifest')
local reply = {'OK', f[1] or '', f[2] or ''}
local ids = redis.call('HKEYS', bkey(id) .. ':p')
table.sort(ids)
for _, pid in ipairs(ids) do
  reply[#reply + 1] = pid
  reply[#reply + 1] = redis.call('HSTRLEN', bkey(id) .. ':p', pid)
end
return reply
`),

  /** ARGV: id. 1 when a live batch was removed. */
  delete: script(`
local id = ARGV[4]
if not live(id) then return 0 end
drop(id)
return 1
`),

  sweep: script(`
return sweep()
`),

  stats: script(`
sweep()
local open, retained = usage(nil)
return {open, retained}
`),

  /**
   * Reply: nine fields per live batch (id, appId, validate, createdAt, touchedAt, count, bytes, manifestBytes, client or '').
   * shortcut: at most the first 1000 batches. It runs atomically on a Valkey shared by every replica and is reachable from
   * the admin API; PACKAGE_MAX_BATCHES is 10 by default, so the cap only matters if it was raised into the thousands.
   */
  list: script(`
sweep()
local reply = {}
for _, id in ipairs(redis.call('ZRANGE', Z, 0, 999)) do
  local f = redis.call('HMGET', bkey(id), 'appId', 'validate', 'createdAt', 'touchedAt', 'count', 'bytes', 'manifestBytes', 'client')
  if f[1] then
    reply[#reply + 1] = id
    for i = 1, 7 do reply[#reply + 1] = f[i] end
    reply[#reply + 1] = f[8] or ''
  end
end
return reply
`),
};
