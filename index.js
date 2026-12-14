// Blackmagic Design Streaming Encoders

import { StringDecoder } from 'node:string_decoder'
import { InstanceBase, InstanceStatus, Regex, runEntrypoint, TCPHelper } from '@companion-module/base'
import { updateActions } from './actions.js'
import { updateFeedbacks } from './feedback.js'
import { updatePresets } from './presets.js'
import { updateVariables } from './variables.js'

const STATE_TIMEOUT = 8000
const MIN_RETRY = 2000
const MAX_RETRY = 30000

class WebPresenter extends InstanceBase {
	constructor(internal) {
		super(internal)

		this.updateActions = updateActions.bind(this)
		this.updateFeedbacks = updateFeedbacks.bind(this)
		this.updatePresets = updatePresets.bind(this)
		this.updateVariables = updateVariables.bind(this)
	}

	getConfigFields() {
		return [
			{
				type: 'static-text',
				id: 'info',
				label: 'Information',
				value: 'This module will allow you to control the Blackmagic Web Presenter or Streaming Encoder.',
			},
			{
				type: 'textinput',
				id: 'host',
				label: 'Device IP',
				regex: Regex.IP,
			},
			{
				type: 'textinput',
				id: 'port',
				label: 'Device Port',
				default: '9977',
				regex: Regex.Port,
			},
		]
	}

	async destroy() {
		this.disconnect()
	}

	disconnect() {
		clearInterval(this.timer)
		clearTimeout(this.watchdog)
		clearTimeout(this.retryTimer)
		this.retryTimer = undefined
		const socket = this.socket
		this.socket = undefined
		socket?.destroy()
	}

	async init(config) {
		this.config = config
		this.formats = []
		this.quality = []
		this.platforms = []
		this.customPlatforms = []
		this.retryDelay = MIN_RETRY

		this.updateActions()
		this.updateVariables()
		this.updateFeedbacks()
		this.updatePresets()

		this.initTCP()
	}

	initTCP() {
		this.disconnect()
		if (!this.config.host) {
			this.updateStatus(InstanceStatus.BadConfig)
			return
		}

		// Use one retry path for transport errors, failed writes and missing state replies.
		this.updateStatus(InstanceStatus.Connecting)
		const socket = new TCPHelper(this.config.host, this.config.port, { reconnect: false })
		this.socket = socket
		this.pendingStreamValues = {}
		this.armWatchdog(socket)

		socket.on('error', () => this.reconnect(socket))
		socket.on('end', () => this.reconnect(socket))
		socket.on('connect', () => {
			if (socket !== this.socket) return
			this.armWatchdog(socket)
			clearInterval(this.timer)
			this.timer = setInterval(() => {
				if (socket === this.socket) this.sendCommand('STREAM STATE:\n\n')
			}, 1000)
		})

		// Keep both incomplete lines and incomplete blocks local to this connection.
		const decoder = new StringDecoder()
		let buffer = ''
		let command
		let fields = {}
		socket.on('data', (chunk) => {
			if (socket !== this.socket) return
			const lines = (buffer + decoder.write(chunk)).split(/\r?\n/)
			buffer = lines.pop()
			for (const line of lines) {
				const separator = line.indexOf(':')
				if (line === '' && command) {
					this.processDeviceInformation(command, fields)
					command = undefined
					fields = {}
				} else if (separator > 0) {
					const name = line.slice(0, separator).trim()
					if (!command) command = name
					else fields[name] = line.slice(separator + 1).trim()
				}
			}
		})
	}

	armWatchdog(socket) {
		clearTimeout(this.watchdog)
		this.watchdog = setTimeout(() => this.reconnect(socket), STATE_TIMEOUT)
	}

	reconnect(socket) {
		if (socket !== this.socket) return
		this.disconnect()
		this.updateStatus(InstanceStatus.ConnectionFailure)
		const retry = setTimeout(() => {
			if (this.retryTimer === retry) this.initTCP()
		}, this.retryDelay)
		this.retryTimer = retry
		this.retryDelay = Math.min(this.retryDelay * 2, MAX_RETRY)
	}

	processDeviceInformation(key, data) {
		if (key == 'IDENTITY') {
			if (data['Label'] !== undefined) {
				this.setVariableValues({ label: data['Label'] })
			}

			if (data['Model'] !== undefined) {
				this.setVariableValues({ model: data['Model'] })
			}
		}

		if (key == 'VERSION') {
			if (data['Software Release'] !== undefined) {
				this.setVariableValues({ software: data['Software Release'] })
			}
		}

		if (key == 'STREAM SETTINGS') {
			if (data['Available Video Modes'] !== undefined) {
				var m = data['Available Video Modes'].split(',')
				this.formats = []
				for (var i = 0; i < m.length; i++) {
					this.formats.push({ id: m[i].trim(), label: m[i].trim() })
				}

				this.updateActions()
			}

			if (data['Available Quality Levels'] !== undefined) {
				var q = data['Available Quality Levels'].split(',')
				this.quality = []
				for (var i = 0; i < q.length; i++) {
					this.quality.push({ id: q[i].trim(), label: q[i].trim() })
				}

				this.updateActions()
			}

			if (data['Available Default Platforms'] !== undefined) {
				var p = data['Available Default Platforms'].split(',')
				this.platforms = []
				this.customPlatforms = []

				for (var i = 0; i < p.length; i++) {
					if (p[i].trim() == 'Custom URL H.264' || p[i].trim() == 'Custom URL H.265') {
						this.customPlatforms.push({ id: p[i].trim(), label: p[i].trim() })
					} else {
						this.platforms.push({ id: p[i].trim(), label: p[i].trim() })
					}
				}

				this.updateActions()
			}

			// also list custom platforms in select list
			if (data['Available Custom Platforms'] !== undefined) {
				var p = data['Available Custom Platforms'].split(',')
				if (!this.platforms) {
					this.platforms = []
				}
				// add custom platforms to the list of default platforms
				for (var i = 0; i < p.length; i++) {
					this.platforms.push({ id: p[i].trim(), label: p[i].trim() })
				}

				this.updateActions()
			}

			if (data['Video Mode'] !== undefined) {
				this.setVariableValues({ video_mode: data['Video Mode'] })
			}

			if (data['Current Quality Level'] !== undefined) {
				this.setVariableValues({ quality: data['Current Quality Level'] })
			}

			if (data['Current Server'] !== undefined) {
				this.setVariableValues({ server: data['Current Server'] })
			}

			if (data['Current Platform'] !== undefined) {
				this.setVariableValues({ platform: data['Current Platform'] })
			}

			if (data['Stream Key'] !== undefined) {
				this.setVariableValues({ key: data['Stream Key'] })
			}

			if (data['Password'] !== undefined) {
				this.setVariableValues({ passphrase: data['Password'] })
			}

			if (data['Current URL'] !== undefined) {
				this.setVariableValues({ URL: data['Current URL'] })
			}
		}

		if (key == 'STREAM STATE') {
			const values = this.pendingStreamValues ?? {}
			if (data.Status) {
				this.streaming = data.Status
				values.stream_state = data.Status
			}
			if (data.Duration) {
				values.stream_duration = data.Duration
				values.stream_duration_HH = data.Duration.substring(3, 5)
				values.stream_duration_MM = data.Duration.substring(6, 8)
				values.stream_duration_SS = data.Duration.substring(9, 11)
			}
			if (data.Bitrate) values.stream_bitrate = data.Bitrate
			if (data['Cache Used']) values.cache = data['Cache Used']

			// Hold metrics until this connection supplies a status to replace the remembered state.
			if (this.pendingStreamValues && !data.Status) return
			if (Object.keys(values).length > 0) {
				this.setVariableValues(values)
				if (this.pendingStreamValues) {
					this.pendingStreamValues = undefined
					this.updateStatus(InstanceStatus.Ok)
				}
				this.retryDelay = MIN_RETRY
				this.armWatchdog(this.socket)
				if (data.Status) this.checkFeedbacks('streaming_state')
			}
		}
	}

	async configUpdated(config) {
		const resetConnection = this.config.host !== config.host || this.config.port !== config.port
		this.config = config

		this.updateActions()
		this.updateVariables()
		this.updateFeedbacks()
		this.updatePresets()

		if (resetConnection) {
			this.retryDelay = MIN_RETRY
			this.initTCP()
		}
	}

	async sendCommand(cmd) {
		const socket = this.socket
		if (!socket?.isConnected || cmd === undefined) return
		try {
			if (!(await socket.send(cmd))) this.reconnect(socket)
		} catch {
			this.reconnect(socket)
		}
	}
}

runEntrypoint(WebPresenter)
