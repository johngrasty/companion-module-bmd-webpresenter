import assert from 'node:assert/strict'
import { Socket } from 'node:net'
import { mock, test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { combineRgb, InstanceStatus, Regex, TCPHelper } from '@companion-module/base'

let WebPresenter
mock.module('@companion-module/base', {
	namedExports: {
		combineRgb,
		InstanceStatus,
		Regex,
		TCPHelper,
		InstanceBase: class {},
		runEntrypoint: (module) => (WebPresenter = module),
	},
})
await import('../index.js')

const config = { host: 'test.invalid', port: '9977' }
const state = (fields) => Buffer.from(`STREAM STATE:\n${fields}\n\n`)

async function setup(t) {
	t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
	const tick = (ms) => t.mock.timers.tick(ms)
	const logs = []
	const log = (...args) => logs.push(args)
	for (const name of ['log', 'info', 'warn', 'error', 'debug']) t.mock.method(console, name, log)

	// Exercise TCPHelper's actual event ordering and teardown without opening a connection.
	const attempts = []
	t.mock.method(Socket.prototype, 'connect', function (port, host) {
		const writes = []
		this.write = (message, done) => {
			writes.push(message)
			done()
		}
		attempts.push({ socket: this, host, port, writes })
		return this
	})

	const values = {}
	const events = []
	const instance = Object.assign(new WebPresenter(), {
		log,
		updateStatus(status, message) {
			this.status = status
			events.push(status)
			if (message) log(message)
		},
		setVariableValues(changes) {
			Object.assign(values, changes)
			events.push({ ...changes })
		},
		setActionDefinitions(actions) {
			this.actions = actions
		},
		setFeedbackDefinitions(feedbacks) {
			this.feedbacks = feedbacks
		},
		checkFeedbacks: t.mock.fn(),
		setVariableDefinitions() {},
		setPresetDefinitions() {},
	})
	t.after(() => instance.destroy())
	await instance.init(config)

	async function ready(expected = config) {
		await setImmediate()
		const attempt = attempts.at(-1)
		assert.equal(attempt.host, expected.host)
		assert.equal(attempt.port, expected.port)
		attempt.socket.emit('ready')
		return attempt
	}

	return { tick, attempts, instance, ready, values, logs, events }
}

test('one poll per second across repeated losses, port and host changes, then none after destroy', async (t) => {
	const { tick, attempts, instance, ready } = await setup(t)
	const started = t.mock.method(globalThis, 'setInterval')
	const stopped = t.mock.method(globalThis, 'clearInterval')
	let endpoint = config
	for (let i = 0; i < 24; i++) {
		const { socket, writes } = await ready(endpoint)
		assert.equal(attempts.length, i + 1)
		socket.emit('data', state('Status: Idle\nDuration: 00:00:00:00'))
		tick(999)
		assert.equal(writes.length, 0)
		tick(2001)
		assert.equal(writes.length, 3)
		assert.ok(writes.every((message) => message === 'STREAM STATE:\n\n'))

		if (i % 4 < 2) {
			if (i % 4 === 0) socket.emit('end')
			else socket.emit('error', new Error('synthetic'))
			tick(2000)
		} else {
			endpoint = i % 4 === 2 ? { ...endpoint, port: String(9977 + i) } : { ...endpoint, host: `test${i}.invalid` }
			await instance.configUpdated(endpoint)
		}
		assert.equal(writes.length, 3)
	}
	const { socket, writes } = await ready(endpoint)
	await instance.destroy()
	tick(60000)
	await setImmediate()
	assert.equal(socket.destroyed, true)
	assert.equal(writes.length, 0)
	assert.equal(attempts.length, 25)
	assert.equal(started.mock.callCount(), 25)
	const cleared = new Set(stopped.mock.calls.map((call) => call.arguments[0]))
	assert.ok(started.mock.calls.every((call) => cleared.has(call.result)))
})

test('a stalled connection times out and clearing the host cancels its retry', async (t) => {
	const { tick, attempts, instance } = await setup(t)
	await setImmediate()
	tick(8000)
	assert.equal(attempts[0].socket.destroyed, true)
	await instance.configUpdated({ ...config, host: '' })
	tick(60000)
	await setImmediate()
	assert.equal(attempts.length, 1)
	assert.equal(instance.status, InstanceStatus.BadConfig)
})

test('only a fresh status resets capped backoff, and destroy cancels a pending retry', async (t) => {
	const { tick, attempts, instance, ready, values } = await setup(t)
	const statuses = t.mock.method(instance, 'updateStatus')
	for (const delay of [2000, 4000, 8000, 16000, 30000, 30000]) {
		const { socket } = await ready()
		const count = attempts.length
		assert.equal(instance.status, InstanceStatus.Connecting)
		tick(7000)
		socket.emit('data', Buffer.from('ACK\n\n'))
		socket.emit('data', state('Status:   \nUnknown: 1'))
		socket.emit('data', state('Duration: 00:01:02:03'))
		assert.equal(instance.status, InstanceStatus.Connecting)
		tick(1000)
		assert.equal(socket.destroyed, true)
		assert.equal(instance.status, InstanceStatus.ConnectionFailure)
		tick(delay - 1)
		await setImmediate()
		assert.equal(attempts.length, count)
		tick(1)
	}
	const { socket } = await ready()
	assert.equal(instance.status, InstanceStatus.Connecting)
	socket.emit('data', state('Bitrate: 0'))
	assert.equal(instance.status, InstanceStatus.Connecting)
	tick(1000)
	socket.emit('data', state('Status: Idle'))
	assert.equal(instance.status, InstanceStatus.Ok)
	assert.deepEqual(values, { stream_bitrate: '0', stream_state: 'Idle' })
	assert.equal(statuses.mock.calls.filter((call) => call.arguments[0] === InstanceStatus.Ok).length, 1)
	socket.emit('end')
	tick(2000)
	const recovered = await ready()
	assert.notEqual(recovered.socket, socket)
	assert.equal(instance.status, InstanceStatus.Connecting)
	recovered.socket.emit('data', state('Status: Idle'))
	assert.equal(instance.status, InstanceStatus.Ok)
	recovered.socket.emit('end')
	await instance.destroy()
	tick(60000)
	await setImmediate()
	assert.equal(attempts.length, 8)
})

for (const path of ['poll', 'action']) {
	for (const [failure, send] of Object.entries({
		throw: () => {
			throw new Error('synthetic')
		},
		false: async () => false,
		EPIPE: async () => {
			throw Object.assign(new Error('synthetic'), { code: 'EPIPE' })
		},
	})) {
		test(`${path} handles ${failure} once without replay`, async (t) => {
			const { tick, instance, ready, logs, attempts } = await setup(t)
			const { socket } = await ready()
			const failed = t.mock.method(instance.socket, 'send', send)
			if (path === 'poll') tick(1000)
			else await instance.actions.streamKey.callback({ options: { key: 'synthetic' } })
			await setImmediate()
			assert.equal(failed.mock.callCount(), 1)
			assert.equal(socket.destroyed, true)
			await instance.actions.streamKey.callback({ options: { key: 'synthetic' } })
			tick(2000)
			const { writes } = await ready()
			tick(1000)
			assert.equal(attempts.length, 2)
			assert.equal(writes.length, 1)
			assert.ok(writes[0] === 'STREAM STATE:\n\n')
			assert.equal(logs.length, 0)
		})
	}
}

test('old fragments and delayed write failures cannot change a replacement connection', async (t) => {
	const { tick, instance, ready, values, attempts } = await setup(t)
	const { socket } = await ready()
	socket.emit('data', state('Status: Streaming\nDuration: 00:00:00:01'))
	socket.emit('data', Buffer.from('STREAM STATE:\nStatus: Idle\nDur'))
	let finishWrite
	socket.write = (message, done) => {
		finishWrite = done
	}
	tick(1000)
	socket.emit('end')
	const changed = { ...config, port: '9978' }
	await instance.configUpdated(changed)
	const current = await ready(changed)
	current.socket.emit('data', Buffer.from('ation: 00:00:00:00\n\n'))
	finishWrite(new Error('synthetic'))
	await setImmediate()
	tick(3000)
	await setImmediate()
	assert.equal(attempts.length, 2)
	assert.equal(instance.status, InstanceStatus.Connecting)
	assert.equal(current.writes.length, 3)
	current.socket.emit('data', state('Cache Used: 0'))
	assert.equal(instance.status, InstanceStatus.Connecting)
	assert.equal(values.cache, undefined)
	assert.equal(values.stream_state, 'Streaming')
	assert.equal(values.stream_duration, '00:00:00:01')
	assert.equal(instance.feedbacks.streaming_state.callback({ options: { stream_state: 'Streaming' } }), true)
	assert.equal(instance.checkFeedbacks.mock.callCount(), 1)
})

test('reconnect publishes pending metrics with fresh status before reporting Ok', async (t) => {
	const { tick, instance, ready, values, events } = await setup(t)
	const first = await ready()
	first.socket.emit('data', state('Status: Streaming\nDuration: 00:00:00:01'))
	first.socket.emit('end')
	tick(2000)
	const { socket } = await ready()
	events.length = 0
	socket.emit('data', state('Duration: 00:01:02:03'))
	socket.emit('data', state('Bitrate: 1'))
	socket.emit('data', state('Cache Used: 2'))
	socket.emit('data', state('Status:   '))
	socket.emit('data', state('Bitrate: 3'))
	assert.deepEqual(events, [])
	assert.equal(instance.status, InstanceStatus.Connecting)
	assert.equal(values.stream_state, 'Streaming')
	assert.equal(values.stream_duration, '00:00:00:01')
	assert.equal(instance.checkFeedbacks.mock.callCount(), 1)

	socket.emit('data', state('Status: Idle\nCache Used: 0'))
	assert.deepEqual(events, [
		{
			stream_state: 'Idle',
			stream_duration: '00:01:02:03',
			stream_duration_HH: '01',
			stream_duration_MM: '02',
			stream_duration_SS: '03',
			stream_bitrate: '3',
			cache: '0',
		},
		InstanceStatus.Ok,
	])
	assert.equal(instance.feedbacks.streaming_state.callback({ options: { stream_state: 'Idle' } }), true)
	assert.equal(instance.checkFeedbacks.mock.callCount(), 2)

	events.length = 0
	socket.emit('data', state('Bitrate: 4'))
	socket.emit('data', state('Status: Streaming'))
	assert.deepEqual(events, [{ stream_bitrate: '4' }, { stream_state: 'Streaming' }])
	assert.equal(values.stream_duration, '00:01:02:03')
	assert.equal(instance.checkFeedbacks.mock.callCount(), 3)
})

test('partial state blocks update only supplied fields and keep polling every second', async (t) => {
	const { tick, instance, ready, values } = await setup(t)
	const { socket, writes } = await ready()
	socket.emit('data', state('Status: Idle\nDuration: 00:01:02:03\nBitrate: 1\nCache Used: 2'))
	socket.emit('data', state('Status: Streaming'))
	assert.equal(values.stream_duration, '00:01:02:03')
	assert.equal(instance.feedbacks.streaming_state.callback({ options: { stream_state: 'Streaming' } }), true)
	socket.emit('data', Buffer.from('STREAM STATE:\r\nBitrate: 3\r\n\r\n'))
	socket.emit('data', state('Cache Used: 0'))
	for (let i = 1; i <= 15; i++) {
		tick(1000)
		assert.equal(writes.length, i)
		socket.emit('data', state(`Duration: 00:12:34:${String(i).padStart(2, '0')}`))
	}
	assert.equal(instance.checkFeedbacks.mock.callCount(), 2)
	assert.deepEqual(values, {
		stream_state: 'Streaming',
		stream_duration: '00:12:34:15',
		stream_duration_HH: '12',
		stream_duration_MM: '34',
		stream_duration_SS: '15',
		stream_bitrate: '3',
		cache: '0',
	})
})

test('fragmented settings, actions, feedback and network errors emit no payloads or error text', async (t) => {
	const { instance, ready, values, logs } = await setup(t)
	const { socket } = await ready()
	const input = Buffer.from('synthetic\nSTREAM SETTINGS:\nStream Key: a\nPassword: b\nCurrent URL: c:d\n\n')
	for (const byte of input) socket.emit('data', Buffer.from([byte]))
	assert.deepEqual(values, { key: 'a', passphrase: 'b', URL: 'c:d' })
	socket.emit('data', state('Status: Idle\nDuration: 00:00:00:00'))
	instance.feedbacks.streaming_state.callback({ options: { stream_state: 'Idle' } })
	await instance.actions.passphrase.callback({ options: { passphrase: 'synthetic' } })
	socket.emit('error', new Error('synthetic'))
	assert.equal(logs.length, 0)
})
