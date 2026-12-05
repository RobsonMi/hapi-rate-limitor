'use strict'

const Test = require('ava')
const Hapi = require('@hapi/hapi')
const Redis = require('ioredis')
const RateLimiter = require('../lib/rate-limiter')

/**
 * Minimal stand-in for a hapi server: the rate limiter only uses the server
 * to register/emit events, and this test file doesn’t fire any.
 */
const server = { event: () => {}, events: { emit: async () => {} } }

/**
 * Build a client that has the ioredis surface but is *not* an instance of the
 * `ioredis` class this plugin requires — like a client from another copy of
 * `ioredis` in a different node_modules folder or from a different major version.
 */
const redisClientStub = () => {
  const calls = { connect: 0, disconnect: 0, quit: 0, defineCommand: 0 }

  const client = {
    calls,
    status: 'ready',
    on: () => {},
    once: () => {},
    removeAllListeners: () => {},
    defineCommand: (name) => {
      calls.defineCommand++
      // async-ratelimiter expects the client to expose the command as a method
      client[name] = async () => [1, Date.now() + 1000, 1]
    },
    connect: async () => { calls.connect++ },
    disconnect: () => { calls.disconnect++ },
    quit: async () => { calls.quit++ }
  }

  return client
}

Test('uses a provided Redis client as-is', (t) => {
  const redis = redisClientStub()

  const limiter = new RateLimiter(server, { redis })

  t.true(limiter.externalRedis)
  t.is(limiter.redis, redis)
  t.is(limiter.limiter.db, redis, 'the rate limiter queries the provided client')
})

Test('recognizes a client that is not an instance of the plugin’s own ioredis', (t) => {
  const redis = redisClientStub()

  // inverse check of the old `redis instanceof Redis` detection
  t.false(redis instanceof Redis, 'stub must not be an ioredis instance')
  t.true(new RateLimiter(server, { redis }).externalRedis)
})

Test('does not connect or close a provided Redis client', async (t) => {
  const redis = redisClientStub()

  const limiter = new RateLimiter(server, { redis })
  await limiter.start()
  await limiter.stop()

  t.is(redis.calls.connect, 0, 'plugin must not connect a provided client')
  t.is(redis.calls.quit, 0, 'plugin must not quit a provided client')
  t.is(redis.calls.disconnect, 0, 'plugin must not disconnect a provided client')
})

Test('leaves a real ioredis client untouched when no connection was opened', async (t) => {
  const redis = new Redis({ host: '127.0.0.1', port: 6379, lazyConnect: true, retryStrategy: () => null })

  const limiter = new RateLimiter(server, { redis })
  t.true(limiter.externalRedis)
  t.is(limiter.redis, redis)
  t.is(redis.status, 'wait', 'plugin must not connect the provided client')

  await limiter.stop()
  t.is(redis.status, 'wait', 'plugin must not close the provided client')

  redis.disconnect()
})

Test('still creates its own client from connection details', (t) => {
  const limiter = new RateLimiter(server, { redis: { host: '127.0.0.1', port: 6379 } })

  t.false(limiter.externalRedis)
  t.true(limiter.redis instanceof Redis)
  t.is(limiter.redis.status, 'wait')

  limiter.redis.disconnect()
})

Test('integration: rate limits through a provided ioredis client and keeps it open', async (t) => {
  const redis = new Redis('redis://localhost:6379')

  const hapiServer = new Hapi.Server()
  await hapiServer.register({
    plugin: require('../lib'),
    options: {
      redis,
      namespace: `existing-client-${Date.now()}`,
      max: 1,
      duration: 10 * 1000
    }
  })

  hapiServer.route({ method: 'GET', path: '/', handler: () => 'ok' })

  await hapiServer.start()

  const inQuota = await hapiServer.inject('/')
  const exceeded = await hapiServer.inject('/')

  await hapiServer.stop()

  t.is(inQuota.statusCode, 200)
  t.is(exceeded.statusCode, 429)
  t.is(redis.status, 'ready', 'plugin must not close the provided client on server stop')

  await redis.quit()
})
