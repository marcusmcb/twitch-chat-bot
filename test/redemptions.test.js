const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')
const redemptionData = require('../redemptions/data/redemptionData')

const redemptionType = 'channel.channel_points_custom_reward_redemption.add'

const createWebhook = ({ obsFails = false, obsPending = false, eventSubEnabled = true } = {}) => {
	const messages = []
	const obsCalls = []
	const timers = []
	const routes = new Map()
	let eventSubStarts = 0
	let resumeObs
	const obsReady = new Promise((resolve) => { resumeObs = resolve })
	const app = {
		use() {},
		get() {},
		post(path, ...handlers) {
			routes.set(path, handlers.at(-1))
		},
	}
	const express = Object.assign(() => app, { json: () => () => {} })
	const appConfig = {
		port: 0,
		twitch: {},
		eventSub: { enabled: eventSubEnabled },
		obs: { enabled: false },
		getMissingRequiredConfig: () => [],
	}
	const obs = {
		async call(type, data) {
			obsCalls.push({ type, data })
			if (obsFails) throw new Error('OBS unavailable')
			if (obsPending) await obsReady
			return { currentProgramSceneName: 'Original scene' }
		},
	}
	const context = {
		console: { log() {}, warn() {}, error() {} },
		setTimeout(callback, delay) {
			timers.push({ callback, delay })
		},
		Buffer,
		process: { env: {} },
	}
	const load = (path, dependencies) => {
		const module = { exports: {} }
		vm.runInNewContext(readFileSync(join(__dirname, '..', path), 'utf8'), {
			...context,
			module,
			require(name) {
				assert.ok(Object.hasOwn(dependencies, name), `Unexpected import: ${name}`)
				return dependencies[name]
			},
		})
		return module.exports
	}
	const handler = load('redemptions\\redemptionHandler.js', {
		ws: class {},
		'../config/appConfig': appConfig,
		'./data/redemptionData.js': redemptionData,
	})
	load('index.js', {
		'tmi.js': {
			Client: class {
				connect() {}
				on() {}
				say(channel, text) {
					messages.push({ channel, text })
				}
			},
		},
		'./config/appConfig': appConfig,
		express,
		cors: () => () => {},
		'socket.io': { Server: class { on() {} } },
		http: { createServer: () => ({ listen() {} }) },
		crypto: require('node:crypto'),
		'./command-registry/commandRegistry': { getCommand() {} },
		'./auth/getAppAccessToken': { getAppAccessToken: async () => '' },
		'./auth/helpers/verifySignature': { verifySignature: () => 'valid' },
		'./event-sub-handlers/eventSubHandlers': {
			createEventSubSubscription: async () => {},
		},
		'./auth/refreshEventSubToken': {
			ensureValidEventSubToken: async () => {
				eventSubStarts++
				return { expiresIn: 3600 }
			},
			refreshEventSubToken: async () => {},
		},
		'./auto-commands/config/autoCommandsConfig': () => {},
		'./obs/obsConnection': obs,
		'./redemptions/redemptionHandler': handler,
	})
	const deliver = async ({
		messageId = 'message-1',
		redemptionId = 'redemption-1',
		title = 'Water Those Dogs',
		type = redemptionType,
		signature = 'valid',
	} = {}) => {
		const headers = {
			'Twitch-Eventsub-Message-Id': messageId,
			'Twitch-Eventsub-Message-Type': 'notification',
			'Twitch-Eventsub-Message-Signature': signature,
		}
		const req = {
			header: (name) => headers[name],
			body: {
				subscription: { type },
				event: {
					id: redemptionId,
					reward: { title },
					broadcaster_user_name: 'channel',
					user_name: 'viewer',
				},
			},
		}
		const res = {
			status(code) { this.statusCode = code; return this },
			end() {},
			send() {},
		}
		await routes.get('/webhook')(req, res)
		return res.statusCode
	}
	return { deliver, messages, obsCalls, timers, resumeObs, eventSubStarts }
}

test('disabled EventSub skips startup and rejects webhook deliveries', async () => {
	const { deliver, eventSubStarts, messages, obsCalls } = createWebhook({ eventSubEnabled: false })
	assert.equal(eventSubStarts, 0)
	assert.equal(await deliver(), 503)
	assert.equal(messages.length, 0)
	assert.equal(obsCalls.length, 0)
})

test('enabled EventSub starts normally', () => {
	assert.equal(createWebhook().eventSubStarts, 1)
})

for (const [title, data] of [
	['Water Those Dogs', redemptionData.water_those_dogs],
	['Shake On It', redemptionData.shake_on_it],
]) {
	for (const obsFails of [false, true]) {
		test(`${title}: duplicate deliveries produce one ${obsFails ? 'error' : 'success'} response`, async () => {
			const { deliver, messages, obsCalls } = createWebhook({ obsFails })
			assert.equal(await deliver({ title }), 204)
			assert.equal(await deliver({ title }), 204)
			assert.equal(await deliver({ title, messageId: 'message-2' }), 204)
			assert.deepEqual(messages, [{
				channel: 'channel',
				text: obsFails ? "I couldn't find the scene for that redemption." : data.text,
			}])
			assert.equal(obsCalls.length, obsFails ? 1 : 2)

			await deliver({ title, messageId: 'message-3', redemptionId: 'redemption-2' })
			assert.equal(messages.length, 2)
		})
	}
}

test('duplicate redemption is ignored while its first OBS request is pending', async () => {
	const { deliver, obsCalls, messages, resumeObs } = createWebhook({ obsPending: true })
	const firstDelivery = deliver()
	assert.equal(await deliver({ messageId: 'message-2' }), 204)
	assert.equal(obsCalls.length, 1)
	resumeObs()
	assert.equal(await firstDelivery, 204)
	assert.equal(messages.length, 1)
})

test('message ID deduplication still works without a redemption ID', async () => {
	const { deliver, messages } = createWebhook()
	await deliver({ redemptionId: '' })
	await deliver({ redemptionId: '' })
	assert.equal(messages.length, 1)
})

test('redemption ID deduplication works without a message ID', async () => {
	const { deliver, messages } = createWebhook()
	await deliver({ messageId: '' })
	await deliver({ messageId: '' })
	assert.equal(messages.length, 1)
})

test('invalid signatures do not claim a redemption', async () => {
	const { deliver, messages } = createWebhook()
	assert.equal(await deliver({ signature: 'invalid' }), 403)
	assert.equal(messages.length, 0)
	assert.equal(await deliver(), 204)
	assert.equal(messages.length, 1)
})

test('unhandled lighting rewards remain silent', async () => {
	const { deliver, messages, obsCalls } = createWebhook()
	await deliver({ title: 'red' })
	await deliver({ title: 'red', messageId: 'message-2' })
	assert.equal(messages.length, 0)
	assert.equal(obsCalls.length, 0)
})

test('follow events retain message ID deduplication without using event IDs', async () => {
	const { deliver, messages } = createWebhook()
	await deliver({ type: 'channel.follow' })
	await deliver({ type: 'channel.follow' })
	await deliver({ type: 'channel.follow', messageId: 'message-2' })
	assert.equal(messages.length, 2)
})

test('cached IDs expire after ten minutes', async () => {
	const { deliver, messages, timers } = createWebhook()
	await deliver()
	const expiry = timers.find(({ delay }) => delay === 10 * 60 * 1000)
	assert.ok(expiry)
	expiry.callback()
	await deliver()
	assert.equal(messages.length, 2)
})
