import { INTERCEPTOR_BRIDGE_ACKNOWLEDGEMENT_MESSAGE } from '../../app/shared/ts/bridgeWireProtocol.js'
import * as assert from 'assert'
import { test } from 'bun:test'
import * as ts from 'typescript'
import { isRecord } from '../harness/assertions.js'
import { waitFor } from '../harness/async.js'
import { acknowledgeAndTrackBridgeRequest } from '../../app/ts/background/bridgeRequestDelivery.js'
import { getManifestV2DocumentStartScriptPath } from '../../app/ts/utils/contentScriptInjectionArtifacts.js'
import { INTERCEPTOR_DIAGNOSTIC_REQUEST } from '../../app/ts/utils/requests.js'
import { generateInpageArtifacts, inlineMetamaskCompatibilityModeAtPageLoad } from '../../scripts/inline-inpage-document-start.mts'

type ContentScriptMockState = {
	readonly backgroundMessageListeners: ((message: unknown) => void)[]
	readonly runtimeMessageListeners: ((message: unknown) => unknown)[]
	readonly disconnectListeners: (() => void)[]
	readonly eventListeners: Map<string, EventListenerOrEventListenerObject[]>
	readonly injectedScripts: readonly { readonly src: string, readonly textContent: string }[]
	readonly postedMessages: unknown[]
	readonly connectionNames: string[]
	readonly runtime: { lastError: { message?: string } | undefined }
	readonly getConnectionCount: () => number
	readonly failNextPost: () => void
	readonly showPrerenderedPage: () => void
}

type ContentScriptSource = 'manifest-v2-document-start' | 'standalone-listener'
let contentScriptMockImportId = 0
// A stand-in provider with the compatibility-mode marker the build fills in, so tests can tell which mode's provider document-start inlined.
const stubPageWorldProviderSource = 'const metamaskCompatibilityModeAtPageLoad = false // [[metamaskCompatibilityModeAtPageLoad]]'
const contentScriptListenerGlobalKey = Symbol.for('TheInterceptor.listenContentScript')

async function withContentScriptMock(source: ContentScriptSource, run: (state: ContentScriptMockState) => Promise<void>, legacyListenerDescriptor: PropertyDescriptor | undefined = undefined, metamaskCompatibilityMode = false, startsPrerendered = false) {
	const browserDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'browser')
	const addEventListenerDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'addEventListener')
	const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
	const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document')
	const interceptorInjectedDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'interceptorInjected')
	const contentScriptListenerDescriptor = Object.getOwnPropertyDescriptor(globalThis, contentScriptListenerGlobalKey)
	const backgroundMessageListeners: ((message: unknown) => void)[] = []
	const runtimeMessageListeners: ((message: unknown) => unknown)[] = []
	const disconnectListeners: (() => void)[] = []
	const eventListeners = new Map<string, EventListenerOrEventListenerObject[]>()
	const injectedScripts: { readonly src: string, readonly textContent: string }[] = []
	const postedMessages: unknown[] = []
	const connectionNames: string[] = []
	const runtime: { lastError: { message?: string } | undefined } = { lastError: undefined }
	let connectionCount = 0
	let shouldFailNextPost = false
	let prerendering = startsPrerendered
	const prerenderingChangeListeners: (() => void)[] = []

	const browserMock = {
		runtime: {
			get lastError() { return runtime.lastError },
			getURL: (path: string) => `browser-extension://test/${ path }`,
			connect: ({ name }: { name: string }) => {
				connectionCount += 1
				connectionNames.push(name)
				return {
					disconnect: () => undefined,
					onDisconnect: { addListener: (listener: () => void) => { disconnectListeners.push(listener) } },
					onMessage: { addListener: (listener: (message: unknown) => void) => { backgroundMessageListeners.push(listener) } },
					postMessage: (message: unknown) => {
						if (shouldFailNextPost) {
							shouldFailNextPost = false
							throw new Error('Attempting to use a disconnected port object')
						}
						postedMessages.push(message)
					},
				}
			},
			onMessage: { addListener: (listener: (message: unknown) => unknown) => { runtimeMessageListeners.push(listener) } },
		},
	}
	const addEventListener = (type: string, listener: EventListenerOrEventListenerObject) => {
		eventListeners.set(type, [...eventListeners.get(type) ?? [], listener])
	}
	Object.defineProperty(globalThis, 'browser', { configurable: true, writable: true, value: browserMock })
	Object.defineProperty(globalThis, 'addEventListener', { configurable: true, writable: true, value: addEventListener })
	Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: globalThis })
	if (legacyListenerDescriptor !== undefined) Object.defineProperty(globalThis, 'listenContentScript', legacyListenerDescriptor)
	const scriptContainer = {
		children: [{}, {}],
		// An inline provider marks its script element as soon as it runs; this mock does not run it, so it sets that mark itself as a page without a blocking CSP would.
		insertBefore: (script: { readonly src: string, readonly textContent: string, readonly setAttribute: (name: string, value: string) => void }) => {
			if (script.src === '') script.setAttribute('data-interceptor-provider-ran', '')
			injectedScripts.push({ src: script.src, textContent: script.textContent })
		},
		removeChild: () => undefined,
	}
	Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: {
		head: scriptContainer,
		documentElement: scriptContainer,
		get prerendering() { return prerendering },
		addEventListener: (type: string, listener: () => void) => { if (type === 'prerenderingchange') prerenderingChangeListeners.push(listener) },
		createElement: () => {
			const attributes = new Set<string>()
			return {
				src: '',
				textContent: '',
				setAttribute: (name: string) => { attributes.add(name) },
				hasAttribute: (name: string) => attributes.has(name),
			}
		},
	} })

	try {
		contentScriptMockImportId += 1
		await import(`../../app/inpage/ts/listenContentScript.js?shared-background-port-recovery-${ contentScriptMockImportId }`)
		if (source === 'manifest-v2-document-start') {
			const documentStartTypeScript = await Bun.file(new URL('../../app/inpage/ts/document_start.ts', import.meta.url)).text()
			const compilerOptions = { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
			const compiledDocumentStart = ts.transpileModule(documentStartTypeScript, {
				compilerOptions,
			}).outputText
			const generatedDocumentStart = generateInpageArtifacts(compiledDocumentStart, (mode) => inlineMetamaskCompatibilityModeAtPageLoad(stubPageWorldProviderSource, mode)).find(({ path }) => path === getManifestV2DocumentStartScriptPath(metamaskCompatibilityMode))
			if (generatedDocumentStart === undefined) throw new Error('Missing generated document-start script')
			Function(generatedDocumentStart.source)()
		}
		else await import(`../../app/inpage/ts/listenContentScriptBootstrap.js?background-port-recovery-${ contentScriptMockImportId }`)
		await run({ backgroundMessageListeners, runtimeMessageListeners, disconnectListeners, eventListeners, injectedScripts, postedMessages, connectionNames, runtime, getConnectionCount: () => connectionCount, failNextPost: () => { shouldFailNextPost = true }, showPrerenderedPage: () => {
			prerendering = false
			for (const listener of prerenderingChangeListeners) listener()
		} })
	} finally {
		if (browserDescriptor === undefined) Reflect.deleteProperty(globalThis, 'browser')
		else Object.defineProperty(globalThis, 'browser', browserDescriptor)
		if (addEventListenerDescriptor === undefined) Reflect.deleteProperty(globalThis, 'addEventListener')
		else Object.defineProperty(globalThis, 'addEventListener', addEventListenerDescriptor)
		if (windowDescriptor === undefined) Reflect.deleteProperty(globalThis, 'window')
		else Object.defineProperty(globalThis, 'window', windowDescriptor)
		if (documentDescriptor === undefined) Reflect.deleteProperty(globalThis, 'document')
		else Object.defineProperty(globalThis, 'document', documentDescriptor)
		if (interceptorInjectedDescriptor === undefined) Reflect.deleteProperty(globalThis, 'interceptorInjected')
		else Object.defineProperty(globalThis, 'interceptorInjected', interceptorInjectedDescriptor)
		if (contentScriptListenerDescriptor === undefined) Reflect.deleteProperty(globalThis, contentScriptListenerGlobalKey)
		else Object.defineProperty(globalThis, contentScriptListenerGlobalKey, contentScriptListenerDescriptor)
	}
}

function dispatchWindowMessage(eventListeners: Map<string, EventListenerOrEventListenerObject[]>, event: MessageEvent) {
	for (const listener of eventListeners.get('message') ?? []) {
		if (typeof listener === 'function') listener(event)
		else listener.handleEvent(event)
	}
}

// Bun's MessageEvent constructor does not accept a window as its source, so the source is defined on the event.
function createBridgePortEvent(port: MessagePort, source: unknown = globalThis) {
	return Object.defineProperty(new MessageEvent('message', { data: { type: 'interceptor_bridge_port' }, ports: [port] }), 'source', { value: source })
}

function getPostedBridgeRequestMethod(value: unknown) {
	return isRecord(value) && isRecord(value.data) ? value.data.method : undefined
}

function getPostedBridgeRequestId(value: unknown) {
	if (typeof value !== 'object' || value === null || !('data' in value)) return undefined
	const data = value.data
	if (typeof data !== 'object' || data === null || !('requestId' in data) || typeof data.requestId !== 'number') return undefined
	return data.requestId
}

async function dispatchBridgeRequest(eventListeners: Map<string, EventListenerOrEventListenerObject[]>, method = 'eth_sendTransaction', replayOnDisconnect = false, keepBridgeOpen = false) {
	const channel = new MessageChannel()
	const receivedMessages: unknown[] = []
	channel.port1.onmessage = (event: MessageEvent<unknown>) => receivedMessages.push(event.data)
	dispatchWindowMessage(eventListeners, createBridgePortEvent(channel.port2))
	channel.port1.postMessage({
		type: 'interceptor_bridge_request',
		method,
		params: [],
		usingInterceptorWithoutSigner: false,
		requestId: 1,
		...(replayOnDisconnect ? { replayOnDisconnect: true } : {}),
	})
	await new Promise((resolve) => setTimeout(resolve, 0))
	const close = () => {
		channel.port1.close()
		channel.port2.close()
	}
	if (!keepBridgeOpen) close()
	return { receivedMessages, close }
}

async function verifyContentScriptReconnect(source: ContentScriptSource) {
	await withContentScriptMock(source, async ({ backgroundMessageListeners, runtimeMessageListeners, disconnectListeners, eventListeners, postedMessages, connectionNames, runtime, getConnectionCount, failNextPost }) => {
		assert.equal(getConnectionCount(), 1)
		assert.equal(disconnectListeners.length, 1)

		disconnectListeners[0]?.()

		assert.equal(getConnectionCount(), 2)
		assert.equal(disconnectListeners.length, 2)

		failNextPost()
		await dispatchBridgeRequest(eventListeners)

		assert.equal(getConnectionCount(), 3)
		assert.equal(postedMessages.length, 1)
		assert.equal(disconnectListeners.length, 3)
		backgroundMessageListeners[2]?.({ type: INTERCEPTOR_BRIDGE_ACKNOWLEDGEMENT_MESSAGE, requestId: 1 })

		disconnectListeners[1]?.()
		assert.equal(getConnectionCount(), 3)

		const originalConsoleError = console.error
		console.error = () => undefined
		try {
			failNextPost()
			backgroundMessageListeners[2]?.({ malformed: true })
		} finally {
			console.error = originalConsoleError
		}
		assert.equal(getConnectionCount(), 4)
		assert.equal(postedMessages.length, 1)
		assert.deepEqual(await runtimeMessageListeners[0]?.({
			method: 'interceptor_reconnect_content_script_port',
			connectionName: connectionNames[0],
		}), { reconnected: true })
		assert.equal(getConnectionCount(), 5)
		assert.equal(new Set(connectionNames).size, 1)

		runtime.lastError = { message: 'Could not establish connection. Receiving end does not exist.' }
		disconnectListeners[4]?.()

		assert.equal(getConnectionCount(), 5)
		await new Promise((resolve) => setTimeout(resolve, 300))
		assert.equal(getConnectionCount(), 6)
		assert.equal(disconnectListeners.length, 6)
		assert.equal(new Set(connectionNames).size, 1)

		runtime.lastError = { message: 'Extension context invalidated' }
		disconnectListeners[5]?.()
		await new Promise((resolve) => setTimeout(resolve, 150))

		assert.equal(getConnectionCount(), 6)
	})
}

async function verifyRequestQueuedDuringReconnect(source: ContentScriptSource) {
	await withContentScriptMock(source, async ({ disconnectListeners, eventListeners, postedMessages, runtimeMessageListeners, connectionNames, runtime, getConnectionCount }) => {
		runtime.lastError = { message: 'Could not establish connection. Receiving end does not exist.' }
		disconnectListeners[0]?.()
		assert.equal(getConnectionCount(), 1)

		await dispatchBridgeRequest(eventListeners)
		assert.deepEqual(postedMessages, [])

		runtime.lastError = undefined
		assert.deepEqual(await runtimeMessageListeners[0]?.({
			method: 'interceptor_reconnect_content_script_port',
			connectionName: connectionNames[0],
		}), { reconnected: true })
		assert.equal(getConnectionCount(), 2)
		assert.equal(postedMessages.length, 1)
		assert.deepEqual(postedMessages[0], { supportsReceipts: true, data: {
			interceptorRequest: true,
			method: 'eth_sendTransaction',
			params: [],
			usingInterceptorWithoutSigner: false,
			requestId: 1,
		} })
	})
}

async function verifyUnacknowledgedRequestReplayedAfterDisconnect(source: ContentScriptSource) {
	await withContentScriptMock(source, async ({ backgroundMessageListeners, disconnectListeners, eventListeners, postedMessages, getConnectionCount }) => {
		await dispatchBridgeRequest(eventListeners)
		assert.equal(postedMessages.length, 1)

		disconnectListeners[0]?.()

		assert.equal(getConnectionCount(), 2)
		assert.equal(postedMessages.length, 2)
		assert.deepEqual(postedMessages[1], postedMessages[0])

		backgroundMessageListeners[1]?.({ type: INTERCEPTOR_BRIDGE_ACKNOWLEDGEMENT_MESSAGE, requestId: 1 })
		disconnectListeners[1]?.()
		assert.equal(getConnectionCount(), 3)
		assert.equal(postedMessages.length, 2)
	})
}

async function verifyAcknowledgedReplayableRequestReplayedUntilMarkedSettled(source: ContentScriptSource) {
	await withContentScriptMock(source, async ({ backgroundMessageListeners, disconnectListeners, eventListeners, postedMessages, getConnectionCount }) => {
		const inpageBridge = await dispatchBridgeRequest(eventListeners, 'example_replayableMethod', true, true)
		assert.equal(postedMessages.length, 1)
		assert.deepEqual(postedMessages[0], { supportsReceipts: true, data: {
			interceptorRequest: true,
			method: 'example_replayableMethod',
			params: [],
			usingInterceptorWithoutSigner: false,
			requestId: 1,
		} })
		backgroundMessageListeners[0]?.({ type: INTERCEPTOR_BRIDGE_ACKNOWLEDGEMENT_MESSAGE, requestId: 1 })
		backgroundMessageListeners[0]?.({ interceptorApproved: true, type: 'result', method: 'example_intermediateEvent', requestId: 1, result: [] })

		disconnectListeners[0]?.()

		assert.equal(getConnectionCount(), 2)
		assert.equal(postedMessages.length, 2)
		assert.deepEqual(postedMessages[1], postedMessages[0])
		backgroundMessageListeners[1]?.({ type: INTERCEPTOR_BRIDGE_ACKNOWLEDGEMENT_MESSAGE, requestId: 1 })
		backgroundMessageListeners[1]?.({
			interceptorApproved: true,
			type: 'result',
			method: 'example_terminalReply',
			requestId: 1,
			result: [],
			bridgeRequestSettled: true,
		})
		await new Promise((resolve) => setTimeout(resolve, 0))
		assert.deepEqual(inpageBridge.receivedMessages.at(-1), {
			interceptorApproved: true,
			type: 'result',
			method: 'example_terminalReply',
			requestId: 1,
			result: [],
		})

		disconnectListeners[1]?.()

		assert.equal(getConnectionCount(), 3)
		assert.equal(postedMessages.length, 2)
		inpageBridge.close()
	})
}

async function verifyRpcMethodDoesNotImplicitlyEnableReplay(source: ContentScriptSource) {
	await withContentScriptMock(source, async ({ backgroundMessageListeners, disconnectListeners, eventListeners, postedMessages, getConnectionCount }) => {
		await dispatchBridgeRequest(eventListeners, 'eth_requestAccounts')
		assert.equal(postedMessages.length, 1)
		backgroundMessageListeners[0]?.({ type: INTERCEPTOR_BRIDGE_ACKNOWLEDGEMENT_MESSAGE, requestId: 1 })

		disconnectListeners[0]?.()

		assert.equal(getConnectionCount(), 2)
		assert.equal(postedMessages.length, 1)
	})
}

async function verifyRetainedRequestsReplayBeforeNewerPendingRequests(source: ContentScriptSource) {
	await withContentScriptMock(source, async ({ backgroundMessageListeners, disconnectListeners, eventListeners, postedMessages }) => {
		const channel = new MessageChannel()
		dispatchWindowMessage(eventListeners, createBridgePortEvent(channel.port2))
		channel.port1.postMessage({
			type: 'interceptor_bridge_request',
			method: 'example_replayableMethod',
			params: [],
			usingInterceptorWithoutSigner: false,
			requestId: 1,
			replayOnDisconnect: true,
		})
		await new Promise((resolve) => setTimeout(resolve, 0))
		backgroundMessageListeners[0]?.({ type: INTERCEPTOR_BRIDGE_ACKNOWLEDGEMENT_MESSAGE, requestId: 1 })
		channel.port1.postMessage({
			type: 'interceptor_bridge_request',
			method: 'example_pendingMethod',
			params: [],
			usingInterceptorWithoutSigner: false,
			requestId: 2,
		})
		await new Promise((resolve) => setTimeout(resolve, 0))
		assert.deepEqual(postedMessages.map(getPostedBridgeRequestId), [1, 2])

		disconnectListeners[0]?.()

		assert.deepEqual(postedMessages.map(getPostedBridgeRequestId), [1, 2, 1])
		backgroundMessageListeners[1]?.({ type: INTERCEPTOR_BRIDGE_ACKNOWLEDGEMENT_MESSAGE, requestId: 1 })
		assert.deepEqual(postedMessages.map(getPostedBridgeRequestId), [1, 2, 1, 2])

		const latestReceivedRequestIds = new Map<string, number>()
		const replayHandling = postedMessages.slice(2).map((message) => {
			const requestId = getPostedBridgeRequestId(message)
			if (requestId === undefined) throw new Error('Missing replayed bridge request ID')
			return acknowledgeAndTrackBridgeRequest(latestReceivedRequestIds, 'replacement-socket', { requestId, method: 'example_pendingMethod' }, () => undefined)
		})
		assert.deepEqual(replayHandling, ['handle', 'handle'])
		channel.port1.close()
		channel.port2.close()
	})
}

async function verifySettlementRemovesInFlightReplay(source: ContentScriptSource, settleFromStalePort: boolean) {
	await withContentScriptMock(source, async ({ backgroundMessageListeners, disconnectListeners, eventListeners, postedMessages, getConnectionCount }) => {
		await dispatchBridgeRequest(eventListeners, 'example_replayableMethod', true)
		backgroundMessageListeners[0]?.({ type: INTERCEPTOR_BRIDGE_ACKNOWLEDGEMENT_MESSAGE, requestId: 1 })
		disconnectListeners[0]?.()
		assert.equal(postedMessages.length, 2)

		const settlementPortIndex = settleFromStalePort ? 0 : 1
		backgroundMessageListeners[settlementPortIndex]?.({
			interceptorApproved: true,
			type: 'result',
			method: 'example_terminalReply',
			requestId: 1,
			result: [],
			bridgeRequestSettled: true,
		})
		disconnectListeners[1]?.()

		assert.equal(getConnectionCount(), 3)
		assert.equal(postedMessages.length, 2)
	})
}

async function verifyAcknowledgementAdvancesQueuedRequests(source: ContentScriptSource) {
	await withContentScriptMock(source, async ({ backgroundMessageListeners, disconnectListeners, eventListeners, postedMessages, getConnectionCount }) => {
		const channel = new MessageChannel()
		dispatchWindowMessage(eventListeners, createBridgePortEvent(channel.port2))
		for (const requestId of [1, 2]) {
			channel.port1.postMessage({
				type: 'interceptor_bridge_request',
				method: 'eth_sendTransaction',
				params: [],
				usingInterceptorWithoutSigner: false,
				requestId,
			})
		}
		await new Promise((resolve) => setTimeout(resolve, 0))

		assert.equal(postedMessages.length, 1)
		assert.deepEqual(postedMessages[0], { supportsReceipts: true, data: {
			interceptorRequest: true,
			method: 'eth_sendTransaction',
			params: [],
			usingInterceptorWithoutSigner: false,
			requestId: 1,
		} })
		backgroundMessageListeners[0]?.({ type: INTERCEPTOR_BRIDGE_ACKNOWLEDGEMENT_MESSAGE, requestId: 2 })
		assert.equal(postedMessages.length, 1)
		backgroundMessageListeners[0]?.({ type: INTERCEPTOR_BRIDGE_ACKNOWLEDGEMENT_MESSAGE, requestId: 1 })
		assert.equal(postedMessages.length, 2)
		assert.deepEqual(postedMessages[1], { supportsReceipts: true, data: {
			interceptorRequest: true,
			method: 'eth_sendTransaction',
			params: [],
			usingInterceptorWithoutSigner: false,
			requestId: 2,
		} })
		backgroundMessageListeners[0]?.({ type: INTERCEPTOR_BRIDGE_ACKNOWLEDGEMENT_MESSAGE, requestId: 2 })

		disconnectListeners[0]?.()
		assert.equal(getConnectionCount(), 2)
		assert.equal(postedMessages.length, 2)
		channel.port1.close()
		channel.port2.close()
	})
}

async function verifyStalePortAcknowledgementIsIgnored(source: ContentScriptSource) {
	await withContentScriptMock(source, async ({ backgroundMessageListeners, disconnectListeners, postedMessages, getConnectionCount }) => {
		disconnectListeners[0]?.()
		assert.equal(getConnectionCount(), 2)

		const originalConsoleError = console.error
		const consoleErrors: unknown[][] = []
		console.error = (...args: unknown[]) => consoleErrors.push(args)
		try {
			backgroundMessageListeners[0]?.({ type: INTERCEPTOR_BRIDGE_ACKNOWLEDGEMENT_MESSAGE, requestId: 1 })
		} finally {
			console.error = originalConsoleError
		}

		assert.deepEqual(consoleErrors, [])
		assert.deepEqual(postedMessages, [])
	})
}

if (process.env.INTERCEPTOR_CONTENT_SCRIPT_RECONNECT_TEST_CHILD === 'true') {
	test('standalone content script recovers its background port without reconnect churn', async () => {
		await verifyContentScriptReconnect('standalone-listener')
	})

	test('manifest v2 document-start content script recovers its background port without reconnect churn', async () => {
		await verifyContentScriptReconnect('manifest-v2-document-start')
	})

	test('manifest v2 document-start injects the inline provider for the active compatibility mode', async () => {
		await withContentScriptMock('manifest-v2-document-start', async ({ injectedScripts }) => {
			assert.equal(injectedScripts.length, 1)
			assert.equal(injectedScripts[0]?.src, '')
			assert.equal(injectedScripts[0]?.textContent.includes('const metamaskCompatibilityModeAtPageLoad = true'), true)
		}, undefined, true)
	})

	test('standalone content script queues requests while its background port reconnects', async () => {
		await verifyRequestQueuedDuringReconnect('standalone-listener')
	})

	test('manifest v2 document-start queues requests while its background port reconnects', async () => {
		await verifyRequestQueuedDuringReconnect('manifest-v2-document-start')
	})

	test('standalone content script replays an unacknowledged request after disconnect', async () => {
		await verifyUnacknowledgedRequestReplayedAfterDisconnect('standalone-listener')
	})

	test('manifest v2 document-start replays an unacknowledged request after disconnect', async () => {
		await verifyUnacknowledgedRequestReplayedAfterDisconnect('manifest-v2-document-start')
	})

	test('standalone content script replays an acknowledged flagged request until a marked terminal reply', async () => {
		await verifyAcknowledgedReplayableRequestReplayedUntilMarkedSettled('standalone-listener')
	})

	test('manifest v2 document-start replays an acknowledged flagged request until a marked terminal reply', async () => {
		await verifyAcknowledgedReplayableRequestReplayedUntilMarkedSettled('manifest-v2-document-start')
	})

	test('standalone content script does not infer replay policy from the RPC method', async () => {
		await verifyRpcMethodDoesNotImplicitlyEnableReplay('standalone-listener')
	})

	test('manifest v2 document-start does not infer replay policy from the RPC method', async () => {
		await verifyRpcMethodDoesNotImplicitlyEnableReplay('manifest-v2-document-start')
	})

	test('standalone content script replays retained requests before newer pending requests', async () => {
		await verifyRetainedRequestsReplayBeforeNewerPendingRequests('standalone-listener')
	})

	test('manifest v2 document-start replays retained requests before newer pending requests', async () => {
		await verifyRetainedRequestsReplayBeforeNewerPendingRequests('manifest-v2-document-start')
	})

	test('standalone content script removes an in-flight replay when its terminal reply arrives before acknowledgement', async () => {
		await verifySettlementRemovesInFlightReplay('standalone-listener', false)
	})

	test('manifest v2 document-start removes an in-flight replay when its terminal reply arrives before acknowledgement', async () => {
		await verifySettlementRemovesInFlightReplay('manifest-v2-document-start', false)
	})

	test('standalone content script accepts settlement from a stale port while the replay is in flight', async () => {
		await verifySettlementRemovesInFlightReplay('standalone-listener', true)
	})

	test('manifest v2 document-start accepts settlement from a stale port while the replay is in flight', async () => {
		await verifySettlementRemovesInFlightReplay('manifest-v2-document-start', true)
	})

	test('standalone content script advances queued requests only after the matching acknowledgement', async () => {
		await verifyAcknowledgementAdvancesQueuedRequests('standalone-listener')
	})

	test('manifest v2 document-start advances queued requests only after the matching acknowledgement', async () => {
		await verifyAcknowledgementAdvancesQueuedRequests('manifest-v2-document-start')
	})

	test('standalone content script ignores acknowledgements from a stale port without diagnostics', async () => {
		await verifyStalePortAcknowledgementIsIgnored('standalone-listener')
	})

	test('manifest v2 document-start ignores acknowledgements from a stale port without diagnostics', async () => {
		await verifyStalePortAcknowledgementIsIgnored('manifest-v2-document-start')
	})

	test('reconnect probes an acknowledged operation without repeating its parameters', async () => {
		await withContentScriptMock('standalone-listener', async ({ eventListeners, disconnectListeners, backgroundMessageListeners, postedMessages }) => {
			await dispatchBridgeRequest(eventListeners, 'eth_sendTransaction')
			backgroundMessageListeners[0]?.({ type: INTERCEPTOR_BRIDGE_ACKNOWLEDGEMENT_MESSAGE, worker: 'previous', requestId: 1 })
			disconnectListeners[0]?.()
			assert.deepEqual(postedMessages[1], { type: 'interceptor_bridge_recover', worker: 'previous', method: 'eth_sendTransaction', requestId: 1 })
		})
	})

	test('reconnect does not probe an operation that the background handed over to the wallet', async () => {
		await withContentScriptMock('standalone-listener', async ({ eventListeners, disconnectListeners, backgroundMessageListeners, postedMessages }) => {
			const inpageBridge = await dispatchBridgeRequest(eventListeners, 'eth_sendTransaction', false, true)
			backgroundMessageListeners[0]?.({ type: INTERCEPTOR_BRIDGE_ACKNOWLEDGEMENT_MESSAGE, worker: 'previous', requestId: 1 })
			backgroundMessageListeners[0]?.({ interceptorApproved: true, type: 'forwardToSigner', method: 'eth_sendTransaction', params: [], requestId: 1, bridgeRequestHandedOver: true })
			disconnectListeners[0]?.()
			assert.equal(postedMessages.length, 1)
			await waitFor(() => inpageBridge.receivedMessages.length === 1)
			assert.deepEqual(inpageBridge.receivedMessages, [{ interceptorApproved: true, type: 'forwardToSigner', method: 'eth_sendTransaction', params: [], requestId: 1 }])
			inpageBridge.close()
		})
	})

	test.each([
		{ request: 'a replayable request', replayOnDisconnect: true },
		{ request: 'an acknowledged operation', replayOnDisconnect: false },
	])('reconnect does not resend $request whose reply reached the page but whose receipt could not be sent', async ({ replayOnDisconnect }) => {
		await withContentScriptMock('standalone-listener', async ({ eventListeners, disconnectListeners, backgroundMessageListeners, postedMessages, failNextPost }) => {
			const inpageBridge = await dispatchBridgeRequest(eventListeners, 'eth_sendTransaction', replayOnDisconnect, true)
			backgroundMessageListeners[0]?.({ type: INTERCEPTOR_BRIDGE_ACKNOWLEDGEMENT_MESSAGE, worker: 'previous', requestId: 1 })
			failNextPost()
			backgroundMessageListeners[0]?.({ interceptorApproved: true, type: 'result', method: 'eth_sendTransaction', result: '0x1', requestId: 1, bridgeRequestSettled: true, deliveryId: 'delivery' })
			disconnectListeners[0]?.()
			assert.equal(postedMessages.length, 1)
			await waitFor(() => inpageBridge.receivedMessages.length === 1)
			inpageBridge.close()
		})
	})

	test('does not redefine a non-configurable legacy content script listener', async () => {
		const legacyListener = () => undefined
		await withContentScriptMock('standalone-listener', async ({ getConnectionCount }) => {
			assert.equal(Reflect.get(globalThis, 'listenContentScript'), legacyListener)
			assert.equal(getConnectionCount(), 1)
		}, { configurable: false, value: legacyListener })
	})
	for (const source of ['standalone-listener', 'manifest-v2-document-start'] as const) {
		test(`${ source } emits the diagnostic identity owned by the request protocol`, async () => {
			await withContentScriptMock(source, async ({ backgroundMessageListeners, postedMessages }) => {
				backgroundMessageListeners[0]?.({ malformed: true })
				const [posted] = postedMessages
				assert.ok(typeof posted === 'object' && posted !== undefined && posted !== null && 'data' in posted)
				const data = posted.data
				assert.ok(typeof data === 'object' && data !== undefined && data !== null && 'requestId' in data && 'method' in data)
				assert.deepEqual({ requestId: data.requestId, method: data.method }, INTERCEPTOR_DIAGNOSTIC_REQUEST)
			})
		})
	}


	for (const source of ['standalone-listener', 'manifest-v2-document-start'] as const) {
		test(`${ source } connects a prerendered page only once it is shown and then sends its queued requests`, async () => {
			await withContentScriptMock(source, async ({ eventListeners, postedMessages, getConnectionCount, showPrerenderedPage }) => {
				await dispatchBridgeRequest(eventListeners, 'eth_requestAccounts')
				// Longer than the reconnect delay, so a queued request cannot connect the hidden page either.
				await new Promise((resolve) => setTimeout(resolve, 300))
				assert.equal(getConnectionCount(), 0)
				assert.deepEqual(postedMessages, [])

				showPrerenderedPage()
				assert.equal(getConnectionCount(), 1)
				assert.deepEqual(postedMessages.map((message) => getPostedBridgeRequestMethod(message)), ['eth_requestAccounts'])
			}, undefined, false, true)
		})
	}

	for (const source of ['standalone-listener', 'manifest-v2-document-start'] as const) {
		test(`${ source } accepts a bridge port only from its own window`, async () => {
			await withContentScriptMock(source, async ({ eventListeners, postedMessages }) => {
				const channel = new MessageChannel()
				try {
					dispatchWindowMessage(eventListeners, createBridgePortEvent(channel.port2, {}))
					channel.port1.postMessage({ type: 'interceptor_bridge_request', method: 'eth_chainId', usingInterceptorWithoutSigner: false, requestId: 1 })
					await dispatchBridgeRequest(eventListeners, 'eth_accounts')
					assert.deepEqual(postedMessages.map((message) => getPostedBridgeRequestMethod(message)), ['eth_accounts'])
				} finally {
					channel.port1.close()
					channel.port2.close()
				}
			})
		})
	}
} else {
	test('content script reconnect scenarios pass in an isolated browser-global harness', async () => {
		const child = Bun.spawn([process.execPath, 'test', import.meta.path], {
			env: { ...process.env, INTERCEPTOR_CONTENT_SCRIPT_RECONNECT_TEST_CHILD: 'true' },
			stdout: 'pipe',
			stderr: 'pipe',
		})
		const [exitCode, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		])
		assert.equal(exitCode, 0, `Isolated content-script reconnect tests failed.\n${ stdout }\n${ stderr }`)
	})
}
