import { approveBrowserConfirmation } from './confirmationDriver.js'
import { getGnosisSafeUiScreenshotSettings } from './gnosisSafeUiScreenshotSettings.js'
import { createBrowserSimulationRpc, type JsonRpcRequest } from '../fixtures/browserSimulationRpc.js'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { GNOSIS_SAFE_EXECUTION_ABI } from '../../app/ts/gnosisSafe/gnosisSafeExecution.js'
import { GNOSIS_SAFE_ABI, createGnosisSafeTx, gnosisSafeTxToTypedDataJson } from '../../app/ts/gnosisSafe/gnosisSafeCore.js'
import { EIP712Message } from '../../app/ts/types/eip721.js'
import { GnosisSafeStackExport, GnosisSafeTransactionStacks } from '../../app/ts/types/gnosisSafeTypes.js'
import { InterceptorSimulationExport, InterceptorTransactionStack } from '../../app/ts/types/visualizer-types.js'
import { serialize } from '../../app/ts/types/wire-types.js'
import { decodeFunctionDataStrict, encodeFunctionCall, encodeFunctionReturn } from '../../app/ts/utils/abiRuntime.js'
import { addressString, bytes32String, dataStringWith0xStart } from '../../app/ts/utils/bigint.js'
import { getGnosisSafeTxHash } from '../../app/ts/utils/eip712.js'
import { createGnosisSafeMessageTypedData, GNOSIS_SAFE_MESSAGE_ABI } from '../../app/ts/gnosisSafe/gnosisSafeMessage.js'
import { hashTypedData, privateKeyToAccount } from '../../app/ts/utils/ethereumPrimitives.js'
import { encodeStorageReaderCall } from '../../app/ts/simulation/storageReader.js'
import { closeTarget, connectTarget, createTargetPage, launchChromeSession, readExtensionLargeStateValue, waitForInterceptorExtensionServiceWorker, waitForPerformanceMarks, waitForRegisteredContentScripts, waitForTargetByUrl, waitForTargetGone } from './chromeHarness.js'
import type { CdpConnection } from './chromeHarness.js'

const safeAppsTypedMessage = process.argv.includes('--safe-apps-typed-message')
const safeAppsMessage = process.argv.includes('--safe-apps-message') || safeAppsTypedMessage
const safeAppsOnly = process.argv.includes('--safe-apps-only') || safeAppsMessage
const ACCESS_APPROVE_BUTTON_SELECTOR = 'nav.popup-button-row button.is-primary:not(.is-danger)'
const CONFIRM_APPROVE_BUTTON_SELECTOR = 'nav.popup-button-row button.dialog-action-button.is-primary:not(.is-danger)'
const GNOSIS_SAFE_ADDRESS = 0x1234567890123456789012345678901234567890n
const GNOSIS_SAFE_SINGLETON_ADDRESS = 0x41675c099f32341bf84bfc5382af534df5c7461an
const DESTINATION_ADDRESS = 0x9876543210987654321098765432109876543210n
const OWNER_ACCOUNT = privateKeyToAccount('0xabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd')
const OWNER_ADDRESS = BigInt(OWNER_ACCOUNT.address)
const SECOND_OWNER_ACCOUNT = privateKeyToAccount('0x' + '12'.repeat(32))
const SECOND_OWNER_ADDRESS = BigInt(SECOND_OWNER_ACCOUNT.address)
const EXECUTION_TRANSACTION_HASH = bytes32String(0xabcdef123456n)
const GNOSIS_SAFE_TX = createGnosisSafeTx(1n, GNOSIS_SAFE_ADDRESS, {
	to: DESTINATION_ADDRESS,
	value: 0n,
	input: new Uint8Array(),
}, 7n)
const GNOSIS_SAFE_TX_HASH = BigInt(getGnosisSafeTxHash(GNOSIS_SAFE_TX))
const GNOSIS_SAFE_TYPED_DATA = gnosisSafeTxToTypedDataJson(GNOSIS_SAFE_TX)
const APP_TYPED_MESSAGE = { types: { EIP712Domain: [{ name: 'name', type: 'string' }], Mail: [{ name: 'contents', type: 'string' }] }, primaryType: 'Mail', domain: { name: 'Gnosis Safe Apps browser test' }, message: { contents: 'Typed browser message' } }
const GNOSIS_SAFE_MESSAGE_TEXT = safeAppsTypedMessage ? JSON.stringify(APP_TYPED_MESSAGE, undefined, 2) : 'Hello from the Gnosis Safe Apps browser test'
const SERVICE_MESSAGE = safeAppsTypedMessage ? APP_TYPED_MESSAGE : GNOSIS_SAFE_MESSAGE_TEXT
const GNOSIS_SAFE_MESSAGE_DATA = createGnosisSafeMessageTypedData(1n, GNOSIS_SAFE_ADDRESS, GNOSIS_SAFE_MESSAGE_TEXT, safeAppsTypedMessage)
const GNOSIS_SAFE_MESSAGE_HASH = hashTypedData(GNOSIS_SAFE_MESSAGE_DATA)
const GNOSIS_SAFE_MESSAGE_SIGNATURE = await OWNER_ACCOUNT.signTypedData(GNOSIS_SAFE_MESSAGE_DATA)
const GNOSIS_SAFE_MESSAGE_SIGNER_DATA = JSON.stringify({ types: GNOSIS_SAFE_MESSAGE_DATA.types, primaryType: GNOSIS_SAFE_MESSAGE_DATA.primaryType, domain: GNOSIS_SAFE_MESSAGE_DATA.domain, message: GNOSIS_SAFE_MESSAGE_DATA.message })
const GNOSIS_SAFE_SIGNATURE = await OWNER_ACCOUNT.signTypedData(EIP712Message.parse(GNOSIS_SAFE_TYPED_DATA))
const SECOND_OWNER_SIGNATURE = await SECOND_OWNER_ACCOUNT.signTypedData(EIP712Message.parse(GNOSIS_SAFE_TYPED_DATA))
const UNSIGNED_STACK = {
	chainId: 1n,
	safeAddress: GNOSIS_SAFE_ADDRESS,
	safeVersion: '1.4.1',
	baseNonce: 7n,
	threshold: 2n,
	transactions: [{
		safeTx: GNOSIS_SAFE_TX,
		safeTxHash: GNOSIS_SAFE_TX_HASH,
		created: new Date('2026-07-28T00:00:00.000Z'),
		websiteOrigin: 'http://safe-cosigning.test',
		transactionIdentifier: 1n,
		signatures: [],
	}],
}
const UNSIGNED_STACK_EXPORT = {
	name: 'Interceptor Safe Stack' as const,
	version: '1.0.0' as const,
	stacks: [UNSIGNED_STACK],
}
const SIGNED_MESSAGE_STACK = {
	operations: [{
		type: 'Message' as const,
		signedMessageTransaction: {
			website: { websiteOrigin: 'https://signed-message.example', icon: undefined, title: 'Signed message' },
			created: new Date('2026-07-28T00:00:00.000Z'),
			activeAddress: GNOSIS_SAFE_ADDRESS,
			fakeSignedFor: GNOSIS_SAFE_ADDRESS,
			originalRequestParameters: { method: 'personal_sign' as const, params: ['0x68656c6c6f', GNOSIS_SAFE_ADDRESS] },
			request: {
				interceptorRequest: true,
				usingInterceptorWithoutSigner: false,
				uniqueRequestIdentifier: { requestId: 999, requestSocket: { tabId: 1, connectionName: 0n } },
				method: 'personal_sign' as const,
				params: ['0x68656c6c6f', addressString(GNOSIS_SAFE_ADDRESS)],
			},
			simulationMode: true,
			messageIdentifier: 999n,
		},
	}],
}
const SHARED_STACK_JSON = JSON.stringify(InterceptorSimulationExport.serialize({
	name: 'Interceptor Simulation Export', version: '1.0.0',
	eth_simulateV1: { method: 'eth_simulateV1', params: [{ blockStateCalls: [], traceTransfers: true, validation: true }, 'latest'] },
	safeTransactionStacks: [UNSIGNED_STACK],
	interceptorSimulateStack: { operations: [...SIGNED_MESSAGE_STACK.operations, {
		type: 'Transaction', preSimulationTransaction: {
			website: { websiteOrigin: 'http://safe-cosigning.test' }, created: new Date('2026-07-28T00:00:00.000Z'), transactionIdentifier: 1n,
			originalRequestParameters: { method: 'eth_sendTransaction', params: [{ from: GNOSIS_SAFE_ADDRESS, to: DESTINATION_ADDRESS, value: 0n, input: new Uint8Array() }] },
			safeTransaction: UNSIGNED_STACK.transactions[0],
			signedTransaction: { type: '1559', from: GNOSIS_SAFE_ADDRESS, to: DESTINATION_ADDRESS, chainId: 1n, nonce: 0n, gas: 100_000n, maxFeePerGas: 0n, maxPriorityFeePerGas: 0n, value: 0n, input: new Uint8Array(), accessList: [], r: 0n, s: 0n, yParity: 'even', hash: GNOSIS_SAFE_TX_HASH },
		},
	}] },
}))
const STORAGE_READER_CALL = dataStringWith0xStart(encodeStorageReaderCall(0n))

function sleep(ms: number) {
	return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

async function waitForCondition(condition: () => Promise<boolean> | boolean, timeoutMs: number, label: string) {
	const start = Date.now()
	while (true) {
		if (await condition()) return
		if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${ label } after ${ timeoutMs }ms`)
		await sleep(50)
	}
}

function extractExtensionId(url: string) {
	const match = /^chrome-extension:\/\/([^/]+)/.exec(url)
	if (match?.[1] === undefined) throw new Error(`Could not determine extension id from ${ url }`)
	return match[1]
}

async function waitForButtonEnabled(connection: CdpConnection, selector: string, timeoutMs: number) {
	await waitForCondition(async () => await connection.evaluate<boolean>(`(() => {
		const element = document.querySelector(${ JSON.stringify(selector) })
		return element instanceof HTMLButtonElement && element.disabled === false
	})()`).catch(() => false), timeoutMs, `button ${ selector } to be enabled`).catch(async (error: unknown) => {
		const body = await connection.evaluate('document.body.textContent')
		throw new Error(`Button ${ selector } did not become enabled: ${ body }`, { cause: error })
	})
}

// Adapt the CDP harness to the same guarded confirmation driver used by the paired-browser tests.
async function approveChromeConfirmation(browserConnection: CdpConnection, targetId: string, connection: CdpConnection, completed?: () => Promise<boolean>) {
	const page = { id: targetId, evaluate: async <T>(expression: string) => await connection.evaluate<T>(expression) }
	const session = { pages: async () => {
		const { targetInfos } = await browserConnection.send<{ targetInfos: readonly { targetId: string }[] }>('Target.getTargets')
		return targetInfos.map(({ targetId }) => ({ id: targetId }))
	} }
	return await approveBrowserConfirmation(session, page, CONFIRM_APPROVE_BUTTON_SELECTOR, completed)
}

async function clickButton(connection: CdpConnection, selector: string) {
	await connection.evaluate(`(() => {
		const element = document.querySelector(${ JSON.stringify(selector) })
		if (!(element instanceof HTMLButtonElement)) throw new Error('Could not find button ${ selector }')
		element.click()
	})()`)
}

async function clickButtonWithText(connection: CdpConnection, text: string) {
	await connection.evaluate(`(() => {
		const element = [...document.querySelectorAll('button')].find((button) => button.textContent?.includes(${ JSON.stringify(text) }))
		if (!(element instanceof HTMLButtonElement)) throw new Error('Could not find button containing ${ text }')
		if (element.disabled) throw new Error('Button containing ${ text } is disabled')
		element.click()
	})()`)
}

async function waitForText(connection: CdpConnection, text: string, timeoutMs = 30_000) {
	await waitForCondition(
		async () => await connection.evaluate<boolean>(`document.body.textContent?.includes(${ JSON.stringify(text) }) === true`).catch(() => false),
		timeoutMs,
		`text ${ text }`,
	)
}

async function setFileInput(connection: CdpConnection, selector: string, filePath: string) {
	const document = await connection.send<{ root: { nodeId: number } }>('DOM.getDocument')
	const input = await connection.send<{ nodeId: number }>('DOM.querySelector', {
		nodeId: document.root.nodeId,
		selector,
	})
	if (input.nodeId === 0) throw new Error(`Could not find file input ${ selector }`)
	await connection.send('DOM.setFileInputFiles', { nodeId: input.nodeId, files: [filePath] })
}

const { handleRpcRequest, safeStateReadCalls, safeCallResults } = createBrowserSimulationRpc({ safeAddress: GNOSIS_SAFE_ADDRESS, singletonAddress: GNOSIS_SAFE_SINGLETON_ADDRESS, ownerAddress: OWNER_ADDRESS, extraCallResults: [
	[encodeFunctionCall(GNOSIS_SAFE_ABI, 'getOwners', []), encodeFunctionReturn(GNOSIS_SAFE_ABI, 'getOwners', [[addressString(OWNER_ADDRESS), addressString(SECOND_OWNER_ADDRESS)]])],
	[encodeFunctionCall(GNOSIS_SAFE_MESSAGE_ABI, 'getMessageHash', [GNOSIS_SAFE_MESSAGE_DATA.message.message]), encodeFunctionReturn(GNOSIS_SAFE_MESSAGE_ABI, 'getMessageHash', [GNOSIS_SAFE_MESSAGE_HASH])],
	[encodeFunctionCall(GNOSIS_SAFE_ABI, 'getTransactionHash', [
		addressString(GNOSIS_SAFE_TX.message.to),
		GNOSIS_SAFE_TX.message.value,
		'0x',
		GNOSIS_SAFE_TX.message.operation,
		GNOSIS_SAFE_TX.message.safeTxGas,
		GNOSIS_SAFE_TX.message.baseGas,
		GNOSIS_SAFE_TX.message.gasPrice,
		addressString(GNOSIS_SAFE_TX.message.gasToken),
		addressString(GNOSIS_SAFE_TX.message.refundReceiver),
		GNOSIS_SAFE_TX.message.nonce,
	]), encodeFunctionReturn(GNOSIS_SAFE_ABI, 'getTransactionHash', [bytes32String(GNOSIS_SAFE_TX_HASH)])],
] })

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const communicationPageHtml = await readFile(new URL('./chromeCommunicationPage.html', import.meta.url), 'utf8')
const sealwortFixtureDirectory = path.resolve('test/fixtures/sealwort')
const sealwortExpectedSafeState = {
	chainId: '0x1',
	singletonAddress: addressString(GNOSIS_SAFE_SINGLETON_ADDRESS),
	singletonStorage: bytes32String(GNOSIS_SAFE_SINGLETON_ADDRESS),
	calls: safeStateReadCalls.map((data) => {
		const result = safeCallResults.get(data)
		if (result === undefined) throw new Error(`Missing Gnosis Safe test response for ${ data }`)
		return { data, result }
	}),
}
const rpcRequests: JsonRpcRequest[] = []
const server = Bun.serve({
	port: 0,
	hostname: '127.0.0.1',
	async fetch(request) {
		const url = new URL(request.url)
		if (request.method === 'POST' && url.pathname === '/rpc') {
			const rpcRequest = await request.json() as JsonRpcRequest
			rpcRequests.push(rpcRequest)
			try {
				return Response.json({ jsonrpc: '2.0', id: rpcRequest.id, result: await handleRpcRequest(rpcRequest) }, {
					headers: { 'Access-Control-Allow-Origin': '*' },
				})
			} catch (error) {
				return Response.json({
					jsonrpc: '2.0',
					id: rpcRequest.id,
					error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
				}, { headers: { 'Access-Control-Allow-Origin': '*' } })
			}
		}
		if (url.pathname === '/favicon.ico') return new Response(undefined, { status: 204 })
		if (url.pathname === '/sealwort' || url.pathname.startsWith('/sealwort/')) {
			if (url.pathname === '/sealwort/expected-safe-state.json') {
				return Response.json(sealwortExpectedSafeState, { headers: { 'Cache-Control': 'no-store' } })
			}
			const relativePath = url.pathname === '/sealwort' || url.pathname === '/sealwort/'
				? 'index.html'
				: url.pathname.slice('/sealwort/'.length)
			const file = Bun.file(path.join(sealwortFixtureDirectory, relativePath))
			if (!await file.exists()) return new Response('Not found', { status: 404 })
			return new Response(file, {
				headers: {
					'Cache-Control': 'no-store',
					'Content-Type': relativePath.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8',
				},
			})
		}
		return new Response(communicationPageHtml, {
			headers: {
				'Content-Type': 'text/html; charset=utf-8',
				'Cache-Control': 'no-store',
			},
		})
	},
})
const testRpcNetwork = {
	name: 'Gnosis Safe co-signing test RPC',
	chainId: '0x1',
	httpsRpc: `http://127.0.0.1:${ server.port }/rpc`,
	currencyName: 'Ether',
	currencyTicker: 'ETH',
	primary: true,
	minimized: true,
}

const fakeSignerPreload = `(() => {
	const requests = []
	let authorized = ${ !safeAppsOnly } || sessionStorage.getItem('fake-signer-authorized') === 'true'
	const signer = {
		isMetaMask: true,
		selectedAddress: ${ JSON.stringify(addressString(OWNER_ADDRESS)) },
		isConnected: () => true,
		request: async ({ method, params }) => {
			requests.push({ method, params })
			switch (method) {
				case 'eth_chainId': return sessionStorage.getItem('fake-signer-block-chain') === 'true' ? new Promise(() => {}) : '0x1'
				case 'eth_accounts': return authorized ? [${ JSON.stringify(addressString(OWNER_ADDRESS)) }] : []
				case 'eth_requestAccounts': authorized = true; sessionStorage.setItem('fake-signer-authorized', 'true'); return [${ JSON.stringify(addressString(OWNER_ADDRESS)) }]
				case 'eth_sendTransaction':
					if (sessionStorage.getItem('reject-safe-execution') === 'true') { sessionStorage.removeItem('reject-safe-execution'); throw Object.assign(new Error('User rejected execution'), { code: 4001 }) }
					return ${ JSON.stringify(EXECUTION_TRANSACTION_HASH) }
				case 'eth_signTypedData_v4':
					if (params?.[0]?.toLowerCase() !== ${ JSON.stringify(addressString(OWNER_ADDRESS).toLowerCase()) }) throw new Error('Unexpected Gnosis Safe signer account')
					if (JSON.stringify(params?.[1]) !== ${ JSON.stringify(JSON.stringify(safeAppsMessage ? GNOSIS_SAFE_MESSAGE_SIGNER_DATA : GNOSIS_SAFE_TYPED_DATA)) }) throw new Error('Unexpected Gnosis Safe typed-data payload')
					return ${ JSON.stringify(safeAppsMessage ? GNOSIS_SAFE_MESSAGE_SIGNATURE : GNOSIS_SAFE_SIGNATURE) }
				default: throw Object.assign(new Error('Unsupported fake signer method: ' + method), { code: -32601 })
			}
		},
		on: () => signer,
		removeListener: () => signer,
	}
	globalThis.__fakeSafeSignerRequests = requests
	globalThis.ethereum = signer
	globalThis.addEventListener('eip6963:requestProvider', () => globalThis.dispatchEvent(new CustomEvent('eip6963:announceProvider', {
		detail: {
			info: { uuid: '55555555-5555-4555-8555-555555555555', name: 'MetaMask', icon: 'data:image/svg+xml,<svg/>', rdns: 'io.metamask' },
			provider: signer,
		},
	})))
})()`

// Optional documentation captures use the same real UI exercised by the regression test.
async function captureSharingScreenshot(connection: CdpConnection, filename: string, selector: string) {
	if (!process.argv.includes('--screenshots')) return
	const { outputDirectory } = getGnosisSafeUiScreenshotSettings()
	await mkdir(outputDirectory, { recursive: true })
	await connection.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1100, deviceScaleFactor: 1, mobile: false })
	await Bun.sleep(250)
	const clip = await connection.evaluate<{ x: number, y: number, width: number, height: number, scale: number }>(`(() => { const element = document.querySelector(${ JSON.stringify(selector) }); if (!(element instanceof HTMLElement)) throw new Error('Screenshot region missing'); const rect = element.getBoundingClientRect(); return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 } })()`)
	const screenshot = await connection.send<{ data: string }>('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, fromSurface: true, clip })
	await Bun.write(path.join(outputDirectory, filename), Buffer.from(screenshot.data, 'base64'))
}

async function seedSharingState(connection: CdpConnection, state: { readonly safeTransactionStacks: unknown, readonly interceptorTransactionStack: unknown }) {
	await connection.evaluate(`(async () => {
		const state = ${ JSON.stringify(state) }
		// Set authoritative records and legacy fallback together for independent sender/recipient scenarios.
		await new Promise((resolve, reject) => {
			const request = indexedDB.open('interceptorLargeState', 1)
			request.onerror = () => reject(request.error)
			request.onsuccess = () => {
				const db = request.result
				const transaction = db.transaction('largeState', 'readwrite')
				transaction.objectStore('largeState').put(state.safeTransactionStacks, 'safeTransactionStacks')
				transaction.objectStore('largeState').put(state.interceptorTransactionStack, 'interceptorTransactionStack')
				transaction.oncomplete = () => { db.close(); resolve(true) }
				transaction.onabort = () => { db.close(); reject(transaction.error) }
			}
		})
		await browser.storage.local.set(state)
	})()`)
}

async function main() {
	const handoffDirectory = await mkdtemp(path.join(os.tmpdir(), 'interceptor-safe-handoff-'))
	const unsignedStackPath = path.join(handoffDirectory, 'unsigned-safe-stack.json')
	const downloadDirectory = path.join(handoffDirectory, 'downloads')
	await mkdir(downloadDirectory)
	const chrome = await launchChromeSession().catch(async (error) => {
		server.stop(true)
		await rm(handoffDirectory, { recursive: true, force: true })
		throw error
	})
	let pageTargetId: string | undefined
	let accessTargetId: string | undefined
	let confirmTargetId: string | undefined
	try {
		const workerTarget = await waitForInterceptorExtensionServiceWorker(chrome.browserDebugPort, 30_000)
		const extensionId = extractExtensionId(workerTarget.url)
		const workerConnection = await connectTarget(chrome.browserDebugPort, workerTarget.id)
		try {
			await waitForPerformanceMarks(workerConnection, ['interceptor:background:loaded'], 30_000)
			await waitForRegisteredContentScripts(workerConnection, ['inpage', 'inpage2'], 30_000)
			const storedSettings = {
				simulationMode: false,
				safeAppsCompatibilityMode: safeAppsOnly,
				useSignersAddressAsActiveAddress: false,
				independentActiveSimulationAddress: addressString(GNOSIS_SAFE_ADDRESS),
				activeSigningAddress: addressString(OWNER_ADDRESS),
				...(safeAppsOnly ? {} : { activeSigningSafeAddress: addressString(GNOSIS_SAFE_ADDRESS) }),
				signingAddressPreferences: [{ signerAddress: addressString(OWNER_ADDRESS), selection: 'safe', safeAddress: addressString(GNOSIS_SAFE_ADDRESS), chainId: '0x1' }],
				userAddressBookEntriesV3: [{
					type: 'safe',
					name: 'Browser Test Gnosis Safe',
					address: addressString(GNOSIS_SAFE_ADDRESS),
					chainId: '0x1',
					entrySource: 'User',
					useAsActiveAddress: true,
					askForAddressAccess: false,
					safeSignerAddresses: [addressString(OWNER_ADDRESS)],
					safeSimulationSignerAddress: addressString(OWNER_ADDRESS),
					safeVersion: '1.4.1',
				}],
			}
			// Install the test RPC through the popup command below so persisted settings and live services change together.
			await workerConnection.evaluate(`browser.storage.local.set(${ JSON.stringify(storedSettings) })`)
		} finally {
			workerConnection.close()
		}
		const rpcSwitchTargetId = await createTargetPage(chrome.browserConnection, `chrome-extension://${ extensionId }/html3/popupV3.html`)
		const rpcSwitchConnection = await connectTarget(chrome.browserDebugPort, rpcSwitchTargetId)
		try {
			await waitForCondition(
				async () => await rpcSwitchConnection.evaluate<boolean>(`typeof chrome !== 'undefined' && typeof chrome.runtime?.sendMessage === 'function'`).catch(() => false),
				10_000,
				'extension popup runtime',
			)
			const rpcSwitchResult = await rpcSwitchConnection.evaluate<{ error?: string }>(`(async () => {
				try {
					const reply = await chrome.runtime.sendMessage({
						method: 'popup_changeActiveRpc',
						data: ${ JSON.stringify(testRpcNetwork) },
					})
					if (reply?.ok !== true) throw new Error(reply?.message ?? 'Missing RPC switch acknowledgment')
					return {}
				} catch (error) {
					return { error: error instanceof Error ? error.message : String(error) }
				}
			})()`)
			if (rpcSwitchResult.error !== undefined) throw new Error(`Failed to switch to Gnosis Safe co-signing test RPC: ${ rpcSwitchResult.error }`)
		} finally {
			rpcSwitchConnection.close()
			await closeTarget(chrome.browserConnection, rpcSwitchTargetId)
		}

		pageTargetId = await createTargetPage(chrome.browserConnection, 'about:blank')
		const pageConnection = await connectTarget(chrome.browserDebugPort, pageTargetId)
		try {
			await pageConnection.send('Page.enable')
			await pageConnection.send('Page.addScriptToEvaluateOnNewDocument', { source: fakeSignerPreload })
			await pageConnection.send('Page.navigate', { url: `http://127.0.0.1:${ server.port }/${ safeAppsOnly ? '?safe-probe=early&safe-only=true' : '' }` })
			try {
				await waitForCondition(async () => await pageConnection.evaluate(`globalThis.__interceptorChromeCommunicationState?.phase === '${ safeAppsOnly ? 'requesting-safe-only' : 'requesting-access' }'`).catch(() => false), 30_000, 'Gnosis Safe access request')
			} catch (error) {
				const accessDiagnostics = await pageConnection.evaluate('({ state: globalThis.__interceptorChromeCommunicationState, signerRequests: globalThis.__fakeSafeSignerRequests, url: location.href, body: document.body.textContent })')
				throw new Error(`Gnosis Safe access request did not open: ${ JSON.stringify(accessDiagnostics) }`, { cause: error })
			}

			const accessTarget = await waitForTargetByUrl(chrome.browserDebugPort, `chrome-extension://${ extensionId }/html3/interceptorAccessV3.html`, 30_000).catch(async (error: unknown) => {
				const diagnostics = await pageConnection.evaluate('({ state: globalThis.__interceptorChromeCommunicationState, signerRequests: globalThis.__fakeSafeSignerRequests })')
				throw new Error(`Gnosis Safe access popup did not open: ${ JSON.stringify(diagnostics) }`, { cause: error })
			})
			accessTargetId = accessTarget.id
			const accessConnection = await connectTarget(chrome.browserDebugPort, accessTarget.id)
			try {
				await waitForButtonEnabled(accessConnection, ACCESS_APPROVE_BUTTON_SELECTOR, 30_000)
				await clickButton(accessConnection, ACCESS_APPROVE_BUTTON_SELECTOR)
			} finally {
				accessConnection.close()
			}

			try {
				await waitForCondition(async () => await pageConnection.evaluate(`globalThis.__interceptorChromeCommunicationState?.phase === '${ safeAppsOnly ? 'safe-only-granted' : 'access-granted' }'`).catch(() => false), 30_000, 'Gnosis Safe access approval')
			} catch (error) {
				const pageDiagnostics = await pageConnection.evaluate('({ state: globalThis.__interceptorChromeCommunicationState, signerRequests: globalThis.__fakeSafeSignerRequests })')
				throw new Error(`Gnosis Safe access approval failed: ${ JSON.stringify(pageDiagnostics) }`, { cause: error })
			}
			const grantedAccounts = await pageConnection.evaluate<readonly string[]>('globalThis.__interceptorChromeCommunicationState.accounts')
			if (grantedAccounts[0]?.toLowerCase() !== addressString(GNOSIS_SAFE_ADDRESS).toLowerCase()) {
				throw new Error(`Dapp received ${ grantedAccounts[0] ?? 'no account' } instead of the Gnosis Safe address`)
			}
			if (safeAppsOnly && !safeAppsMessage) {
				const accountRequests = await pageConnection.evaluate<number>(`globalThis.__fakeSafeSignerRequests.filter(request => request.method === 'eth_requestAccounts').length`)
				if (accountRequests !== 1) throw new Error(`Expected one MetaMask connection prompt, received ${ accountRequests }`)
				await pageConnection.evaluate(`sessionStorage.setItem('fake-signer-block-chain', 'true')`)
				for (let reload = 0; reload < 3; reload += 1) {
					await pageConnection.evaluate('globalThis.__interceptorChromeCommunicationState = undefined')
					await pageConnection.send('Page.reload')
					try {
						await waitForCondition(async () => await pageConnection.evaluate(`globalThis.__interceptorChromeCommunicationState?.phase === 'safe-only-granted'`).catch(() => false), 30_000, 'Gnosis Safe discovery after reload')
					} catch (error) {
						const diagnostics = await pageConnection.evaluate('({ state: globalThis.__interceptorChromeCommunicationState, requests: globalThis.__fakeSafeSignerRequests })')
						throw new Error(`Gnosis Safe discovery stalled after reload: ${ JSON.stringify(diagnostics) }`, { cause: error })
					}
					const prompts = await pageConnection.evaluate<number>(`globalThis.__fakeSafeSignerRequests.filter(request => request.method === 'eth_requestAccounts').length`)
					if (prompts !== 0) throw new Error(`Reload requested signer access ${ prompts } times`)
				}
				console.warn('Gnosis Safe Apps discovery connected an initially unauthorized signer and survived three reloads with stalled signer chain queries without prompting.')
				return
			}
			if (safeAppsMessage) {
				const gatewayConnection = await connectTarget(chrome.browserDebugPort, workerTarget.id)
				try {
					await gatewayConnection.evaluate(`(() => {
						const originalFetch = globalThis.fetch
						globalThis.__safeMessageSubmissions = []
						globalThis.fetch = async (url, init) => {
							if (!String(url).startsWith('https://safe-client.safe.global/')) return originalFetch(url, init)
							if (String(url).includes('/transactions/')) return Response.json({
								safeAddress: ${ JSON.stringify(addressString(GNOSIS_SAFE_ADDRESS)) },
								txId: ${ JSON.stringify(`multisig_${ addressString(GNOSIS_SAFE_ADDRESS) }_${ bytes32String(GNOSIS_SAFE_TX_HASH) }`) },
								txStatus: 'AWAITING_CONFIRMATIONS', txInfo: { type: 'Custom' },
								detailedExecutionInfo: { type: 'MULTISIG', safeTxHash: ${ JSON.stringify(bytes32String(GNOSIS_SAFE_TX_HASH)) }, nonce: 7, confirmations: [], confirmationsRequired: 2 },
							})
							if (String(url).includes('/balances/')) return Response.json({ fiatTotal: '42', items: [] })
							if (init?.method === 'POST') {
								globalThis.__safeMessageSubmissions.push(JSON.parse(init.body))
								return new Response(undefined, { status: 202 })
							}
							return globalThis.__safeMessageSubmissions.length === 0 ? new Response(undefined, { status: 404 }) : Response.json({ messageHash: ${ JSON.stringify(GNOSIS_SAFE_MESSAGE_HASH) }, message: ${ JSON.stringify(SERVICE_MESSAGE) }, confirmations: [{ signature: ${ JSON.stringify(GNOSIS_SAFE_MESSAGE_SIGNATURE) } }] })
						}
					})()`)
					for (const offChainSigning of [false, true]) {
						const settingsReply = await pageConnection.evaluate<{ success: boolean, data?: { offChainSigning: boolean } }>(`new Promise((resolve, reject) => {
							const id = crypto.randomUUID()
							const listener = ({ data }) => { if (data?.id === id && typeof data.success === 'boolean') { clearTimeout(timer); window.removeEventListener('message', listener); resolve(data) } }
							const timer = setTimeout(() => { window.removeEventListener('message', listener); reject(new Error('Gnosis Safe SDK settings acknowledgement timed out after 10s')) }, 10000)
							window.addEventListener('message', listener)
							window.postMessage({ id, method: 'rpcCall', params: { call: 'safe_setSettings', params: [{ offChainSigning: ${ offChainSigning } }] }, env: { sdkVersion: '9.0.0' } }, location.origin)
						})`)
						if (!settingsReply.success || settingsReply.data?.offChainSigning !== offChainSigning) throw new Error('Gnosis Safe SDK settings were not acknowledged')
					}
					await pageConnection.evaluate(`(() => {
						globalThis.__safeAppsReplies = {}
						window.addEventListener('message', ({ data }) => {
							if (typeof data?.success === 'boolean') globalThis.__safeAppsReplies[data.id] = data
						})
						window.postMessage({ id: 'transaction', method: 'getTxBySafeTxHash', params: { safeTxHash: ${ JSON.stringify(bytes32String(GNOSIS_SAFE_TX_HASH)) } }, env: { sdkVersion: '9.0.0' } }, location.origin)
						window.postMessage({ id: 'balances', method: 'getSafeBalances', params: { currency: 'usd' }, env: { sdkVersion: '9.0.0' } }, location.origin)
						window.postMessage({ id: 'message', method: ${ JSON.stringify(safeAppsTypedMessage ? 'signTypedMessage' : 'signMessage') }, params: ${ JSON.stringify(safeAppsTypedMessage ? { typedData: APP_TYPED_MESSAGE } : { message: GNOSIS_SAFE_MESSAGE_TEXT }) }, env: { sdkVersion: '9.0.0' } }, location.origin)
					})()`)
					const confirmation = await waitForTargetByUrl(chrome.browserDebugPort, `chrome-extension://${ extensionId }/html3/confirmTransactionV3.html`, 30_000)
					confirmTargetId = confirmation.id
					const connection = await connectTarget(chrome.browserDebugPort, confirmation.id)
					try {
						await waitForButtonEnabled(connection, CONFIRM_APPROVE_BUTTON_SELECTOR, 30_000)
						const text = await connection.evaluate<string>('document.body.textContent')
						if (!text.includes(GNOSIS_SAFE_MESSAGE_TEXT) || !text.includes('publish this message')) throw new Error('Gnosis Safe message review did not disclose the text and publication')
						await approveChromeConfirmation(chrome.browserConnection, confirmation.id, connection)
					} finally {
						connection.close()
					}
					await waitForCondition(async () => await pageConnection.evaluate('globalThis.__safeAppsReplies.message !== undefined'), 15_000, 'Gnosis Safe Apps signed-message reply')
					const result = await pageConnection.evaluate<{ message: { success: boolean, data?: { messageHash: string } }, balances: { success: boolean, data?: { fiatTotal: string } } }>('globalThis.__safeAppsReplies')
					if (!result.message.success || result.message.data?.messageHash !== GNOSIS_SAFE_MESSAGE_HASH || !result.balances.success || result.balances.data?.fiatTotal !== '42') throw new Error(`Unexpected Gnosis Safe Apps replies: ${ JSON.stringify(result) }`)
					const submissions = await gatewayConnection.evaluate<readonly { message: string, signature: string }[]>('globalThis.__safeMessageSubmissions')
					if (submissions.length !== 1 || JSON.stringify(submissions[0]?.message) !== JSON.stringify(SERVICE_MESSAGE) || submissions[0]?.signature !== GNOSIS_SAFE_MESSAGE_SIGNATURE) throw new Error('The reviewed Gnosis Safe signature was not submitted exactly once')
					await pageConnection.evaluate(`window.postMessage({ id: 'pending-signature', method: 'getOffChainSignature', params: ${ JSON.stringify(GNOSIS_SAFE_MESSAGE_HASH) }, env: { sdkVersion: '9.0.0' } }, location.origin)`)
					await waitForCondition(async () => await pageConnection.evaluate('globalThis.__safeAppsReplies["pending-signature"] !== undefined'), 15_000, 'pending Gnosis Safe signature polling reply')
					const pending = await pageConnection.evaluate<{ success: boolean, data?: string }>('globalThis.__safeAppsReplies["pending-signature"]')
					if (!pending.success || pending.data !== '') throw new Error(`A pending Gnosis Safe signature must be a successful empty response: ${ JSON.stringify(pending) }`)
					await waitForCondition(async () => await pageConnection.evaluate('globalThis.__safeAppsReplies.transaction !== undefined'), 15_000, 'Gnosis Safe transaction lookup reply')
					const transaction = await pageConnection.evaluate<{ success: boolean, data?: { txStatus: string, detailedExecutionInfo: { safeTxHash: string } } }>('globalThis.__safeAppsReplies.transaction')
					if (!transaction.success || transaction.data?.txStatus !== 'AWAITING_CONFIRMATIONS' || transaction.data.detailedExecutionInfo.safeTxHash !== bytes32String(GNOSIS_SAFE_TX_HASH)) throw new Error(`Unexpected Gnosis Safe transaction lookup: ${ JSON.stringify(transaction) }`)
					console.warn('Gnosis Safe Apps transaction lookup, balances and off-chain message signing passed through the real extension confirmation and signer bridge.')
					return
				} finally {
					gatewayConnection.close()
				}
			}
			const tabStateConnection = await connectTarget(chrome.browserDebugPort, workerTarget.id)
			try {
				await tabStateConnection.evaluate(`(async () => {
					const tabs = await browser.tabs.query({})
					const pageTab = tabs.find((tab) => tab.url?.startsWith(${ JSON.stringify(`http://127.0.0.1:${ server.port }/`) }))
					if (pageTab?.id === undefined) throw new Error('Gnosis Safe co-signing page tab was not found')
					const key = 'tabState_' + pageTab.id
					const stored = await browser.storage.local.get(key)
					const current = stored[key]
					if (current === undefined) throw new Error('Gnosis Safe co-signing tab state was not initialized')
					await browser.storage.local.set({ [key]: {
						...current,
						signerConnected: true,
						signerName: 'MetaMask',
						signerAccounts: [${ JSON.stringify(addressString(OWNER_ADDRESS)) }],
						signerChain: '0x1',
						activeSigningAddress: ${ JSON.stringify(addressString(OWNER_ADDRESS)) },
					} })
				})()`)
			} finally {
				tabStateConnection.close()
			}

			await pageConnection.evaluate(`(() => {
				globalThis.__safeCoSigningResult = { status: 'pending' }
				globalThis.ethereum.request({
					method: 'eth_signTypedData_v4',
					params: [${ JSON.stringify(addressString(GNOSIS_SAFE_ADDRESS)) }, ${ JSON.stringify(GNOSIS_SAFE_TYPED_DATA) }],
				})
					.then((result) => { globalThis.__safeCoSigningResult = { status: 'fulfilled', result } })
					.catch((error) => { globalThis.__safeCoSigningResult = { status: 'rejected', error: error instanceof Error ? error.message : String(error) } })
			})()`)

			const confirmTarget = await waitForTargetByUrl(chrome.browserDebugPort, `chrome-extension://${ extensionId }/html3/confirmTransactionV3.html`, 30_000)
			confirmTargetId = confirmTarget.id
			const confirmConnection = await connectTarget(chrome.browserDebugPort, confirmTarget.id)
			try {
				await waitForButtonEnabled(confirmConnection, CONFIRM_APPROVE_BUTTON_SELECTOR, 30_000)
				await approveChromeConfirmation(chrome.browserConnection, confirmTarget.id, confirmConnection)
			} finally {
				confirmConnection.close()
			}

			try {
				await waitForCondition(async () => await pageConnection.evaluate(`globalThis.__fakeSafeSignerRequests?.some(({ method }) => method === 'eth_signTypedData_v4')`).catch(() => false), 10_000, 'configured EOA signer request')
			} catch (error) {
				const pageDiagnostics = await pageConnection.evaluate('({ result: globalThis.__safeCoSigningResult, signerRequests: globalThis.__fakeSafeSignerRequests })')
				const confirmDiagnosticsConnection = await connectTarget(chrome.browserDebugPort, confirmTarget.id)
				const confirmText = await confirmDiagnosticsConnection.evaluate('document.body.textContent')
				confirmDiagnosticsConnection.close()
				throw new Error(`Gnosis Safe signer forwarding failed. Page: ${ JSON.stringify(pageDiagnostics) }. Confirmation: ${ JSON.stringify(confirmText) }. RPC: ${ JSON.stringify(rpcRequests) }`, { cause: error })
			}
			const signerRequest = await pageConnection.evaluate<{ method: string, params?: readonly unknown[] }>(`globalThis.__fakeSafeSignerRequests.find(({ method }) => method === 'eth_signTypedData_v4')`)
			if (typeof signerRequest.params?.[0] !== 'string' || signerRequest.params[0].toLowerCase() !== addressString(OWNER_ADDRESS).toLowerCase()) {
				throw new Error(`Interceptor did not substitute the wallet-selected Gnosis Safe owner: expected ${ addressString(OWNER_ADDRESS) }, received ${ JSON.stringify(signerRequest.params?.[0]) }`)
			}
			await waitForCondition(async () => await pageConnection.evaluate(`globalThis.__safeCoSigningResult?.status === 'fulfilled'`).catch(() => false), 10_000, 'Gnosis Safe co-signature result')
			const signingResult = await pageConnection.evaluate<{ status?: string, result?: string }>('globalThis.__safeCoSigningResult')
			if (signingResult.result !== GNOSIS_SAFE_SIGNATURE) throw new Error(`Unexpected Gnosis Safe co-signature result: ${ signingResult.result ?? 'missing' }`)
			await waitForTargetGone(chrome.browserDebugPort, (target) => target.id === confirmTarget.id, 10_000, 'initial Gnosis Safe confirmation window')
			confirmTargetId = undefined

			const stackSeedConnection = await connectTarget(chrome.browserDebugPort, workerTarget.id)
			try {
				await stackSeedConnection.evaluate(`browser.storage.local.set({
					safeTransactionStacks: [],
					interceptorTransactionStack: ${ JSON.stringify(serialize(InterceptorTransactionStack, SIGNED_MESSAGE_STACK)) },
				})`)
			} finally {
				stackSeedConnection.close()
			}

			await chrome.browserConnection.send('Browser.setDownloadBehavior', {
				behavior: 'allow',
				downloadPath: downloadDirectory,
				eventsEnabled: true,
			})
			await pageConnection.send('Page.navigate', { url: `http://127.0.0.1:${ server.port }/sealwort/` })
			await waitForText(pageConnection, 'Review. Verify. Sign. Return.')
			await waitForCondition(
				async () => await pageConnection.evaluate<boolean>('typeof globalThis.__sealwortFixture?.connect === "function"').catch(() => false),
				10_000,
				'Gnosis Safe co-signer fixture API',
			)
			const sealwortInspectionRpcStart = rpcRequests.length
			await pageConnection.evaluate('globalThis.__sealwortFixture.connect()')
			try {
				await waitForText(pageConnection, addressString(GNOSIS_SAFE_ADDRESS))
				await waitForText(pageConnection, 'Gnosis Safe account inspection complete.')
			} catch (error) {
				const fixtureDiagnostics = await pageConnection.evaluate(`(async () => ({
					text: document.body.textContent,
					html: document.documentElement.outerHTML,
					loaded: globalThis.__sealwortFixtureLoaded,
					resources: performance.getEntriesByType('resource').map(({ name }) => name),
					script: await fetch('./main.js').then(async (response) => ({ status: response.status, type: response.headers.get('content-type'), text: await response.text() })),
				}))()`)
				const failureDiagnosticsConnection = await connectTarget(chrome.browserDebugPort, workerTarget.id)
				const extensionDiagnostics = await failureDiagnosticsConnection.evaluate(`browser.storage.local.get(['latestUnexpectedError', 'interceptorErrorDiagnostics'])`)
				failureDiagnosticsConnection.close()
				throw new Error(`Gnosis Safe co-signer fixture did not connect. Page: ${ JSON.stringify(fixtureDiagnostics) }. Extension: ${ JSON.stringify(extensionDiagnostics) }. RPC: ${ JSON.stringify(rpcRequests.slice(sealwortInspectionRpcStart)) }`, { cause: error })
			}
			const sealwortInspectionRpcRequests = rpcRequests.slice(sealwortInspectionRpcStart)
			const sealwortSimulationRequests = sealwortInspectionRpcRequests.filter((rpcRequest) => rpcRequest.method === 'eth_simulateV1')
			const hasTransactionPreparationSimulation = sealwortSimulationRequests.some((rpcRequest) => {
				const [payload] = rpcRequest.params ?? []
				if (!isRecord(payload) || !Array.isArray(payload.blockStateCalls)) return false
				return payload.blockStateCalls.every((blockStateCall) => isRecord(blockStateCall) && Array.isArray(blockStateCall.calls) && blockStateCall.calls.length === 0)
			})
			if (hasTransactionPreparationSimulation) throw new Error('Sealwort Gnosis Safe inspection ran transaction preparation for a transaction-free overlay')
			const simulatedStorageLookup = sealwortSimulationRequests.some((rpcRequest) => {
				const [payload] = rpcRequest.params ?? []
				if (!isRecord(payload) || !Array.isArray(payload.blockStateCalls)) return false
				return payload.blockStateCalls.some((blockStateCall) => isRecord(blockStateCall)
					&& Array.isArray(blockStateCall.calls)
					&& blockStateCall.calls.some((call) => isRecord(call) && call.input === STORAGE_READER_CALL))
			})
			// SIGNED_MESSAGE_STACK belongs to simulation mode; Safe signing inspection must not replay that unrelated overlay.
			const liveStorageLookup = sealwortInspectionRpcRequests.some((request) => request.method === 'eth_getStorageAt' && request.params?.[0] === addressString(GNOSIS_SAFE_ADDRESS) && request.params?.[1] === '0x0')
			if (!liveStorageLookup || simulatedStorageLookup) throw new Error('Gnosis Safe signing inspection did not isolate the simulation-mode message stack')
			// Use the sender's real Export button and clipboard output for every subsequent sharing step.
			const senderStateConnection = await connectTarget(chrome.browserDebugPort, workerTarget.id)
			try {
				const sender = InterceptorSimulationExport.serialize(InterceptorSimulationExport.parse(JSON.parse(SHARED_STACK_JSON)))
				await seedSharingState(senderStateConnection, { safeTransactionStacks: sender.safeTransactionStacks, interceptorTransactionStack: sender.interceptorSimulateStack })
			} finally { senderStateConnection.close() }
			await chrome.browserConnection.send('Browser.grantPermissions', { origin: `chrome-extension://${ extensionId }`, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] })
			const senderTargetId = await createTargetPage(chrome.browserConnection, `chrome-extension://${ extensionId }/html3/simulationStackV3.html`)
			const senderConnection = await connectTarget(chrome.browserDebugPort, senderTargetId)
			let sharedStackJson: string
			try {
				await senderConnection.send('Page.bringToFront')
				await waitForText(senderConnection, 'Gnosis Safe Stack')
				await senderConnection.evaluate(`navigator.clipboard.writeText('')`)
				await waitForButtonEnabled(senderConnection, 'button[aria-label="Export simulation stack"]', 10_000)
				await captureSharingScreenshot(senderConnection, 'safe-sharing-toolbar.png', '.simulation-stack-page-heading')
				await clickButton(senderConnection, 'button[aria-label="Export simulation stack"]')
				await waitForCondition(async () => await senderConnection.evaluate<boolean>('navigator.clipboard.readText().then(text => text.length > 0)'), 30_000, 'sender Export to write the clipboard')
				sharedStackJson = await senderConnection.evaluate<string>('navigator.clipboard.readText()')
			} finally {
				senderConnection.close()
				await closeTarget(chrome.browserConnection, senderTargetId)
			}
			const shared = InterceptorSimulationExport.parse(JSON.parse(sharedStackJson))
			if (shared.safeTransactionStacks?.length !== 1 || shared.safeTransactionStacks[0]?.transactions[0]?.safeTxHash !== GNOSIS_SAFE_TX_HASH || shared.interceptorSimulateStack.operations.length !== 2 || !shared.interceptorSimulateStack.operations.some(operation => operation.type === 'Message')) throw new Error('UI Export omitted the SAFE proposal or ordinary simulation operation')
			await Bun.write(unsignedStackPath, JSON.stringify(GnosisSafeStackExport.serialize({ ...UNSIGNED_STACK_EXPORT, stacks: shared.safeTransactionStacks })))
			const emptyRecipientConnection = await connectTarget(chrome.browserDebugPort, workerTarget.id)
			try {
				await seedSharingState(emptyRecipientConnection, { safeTransactionStacks: [], interceptorTransactionStack: { operations: [] } })
			} finally { emptyRecipientConnection.close() }

			// Even another packaged page cannot import or mint review tokens; the caller must be the stack document, not a file/provider/content script.
			const untrustedImportTargetId = await createTargetPage(chrome.browserConnection, `chrome-extension://${ extensionId }/html3/settingsViewV3.html`)
			const untrustedImportConnection = await connectTarget(chrome.browserDebugPort, untrustedImportTargetId)
			try {
				const rejected = await untrustedImportConnection.evaluate<{ state: string, message?: string, review?: unknown }>(`browser.runtime.sendMessage({ method: 'popup_importSimulationStack', data: JSON.parse(${ JSON.stringify(sharedStackJson) }) })`)
				if (rejected.state !== 'error' || rejected.review !== undefined || rejected.message !== 'Import stacks from the extension stack page.') throw new Error('A non-stack document was allowed to import or start a SAFE review')
			} finally {
				untrustedImportConnection.close()
				await closeTarget(chrome.browserConnection, untrustedImportTargetId)
			}

			const sharedStackTargetId = await createTargetPage(chrome.browserConnection, `chrome-extension://${ extensionId }/html3/simulationStackV3.html`)
			const sharedStackConnection = await connectTarget(chrome.browserDebugPort, sharedStackTargetId)
			try {
				await waitForText(sharedStackConnection, 'Gnosis Safe Stack')
				await clickButton(sharedStackConnection, 'button[aria-label="Import simulation stack"]')
				await waitForText(sharedStackConnection, 'Import Interceptor Simulation Stack')
				await sharedStackConnection.evaluate(`(() => {
					const input = document.querySelector('.simulation-stack-import-input')
					if (!(input instanceof HTMLTextAreaElement)) throw new Error('Whole-stack import textarea was not found')
					input.value = ${ JSON.stringify(sharedStackJson) }
					input.dispatchEvent(new InputEvent('input', { bubbles: true, data: input.value }))
				})()`)
				await waitForButtonEnabled(sharedStackConnection, '.modal-card-foot button', 10_000)
				await clickButton(sharedStackConnection, '.modal-card-foot button')
				await waitForText(sharedStackConnection, 'Review SAFE proposals')
				await waitForText(sharedStackConnection, addressString(DESTINATION_ADDRESS))
				await sharedStackConnection.evaluate(`(() => {
					if (document.querySelector('.simulation-stack-import-input') !== null) throw new Error('Review should replace the raw JSON editor')
					const details = document.querySelector('.safe-import-technical')
					const summary = details?.querySelector('summary')
					if (!(details instanceof HTMLDetailsElement) || !(summary instanceof HTMLElement) || details.open) throw new Error('Technical data should start collapsed')
					summary.click()
					if (!details.open || !details.textContent?.includes(${ JSON.stringify(bytes32String(GNOSIS_SAFE_TX_HASH)) })) throw new Error('Technical data does not expose the canonical hash')
					summary.click()
				})()`)

				await sharedStackConnection.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 900, deviceScaleFactor: 1, mobile: false })
				const reviewFits = await sharedStackConnection.evaluate<boolean>(`(() => { const modal = document.querySelector('.modal-card'); const body = modal?.querySelector('.modal-card-body'); return modal instanceof HTMLElement && body instanceof HTMLElement && modal.getBoundingClientRect().width <= window.innerWidth && modal.scrollWidth <= modal.clientWidth + 1 && body.scrollWidth <= body.clientWidth + 1 })()`)
				if (!reviewFits) throw new Error('SAFE review overflows a narrow viewport')
				await sharedStackConnection.send('Emulation.clearDeviceMetricsOverride')
				const reviewStateConnection = await connectTarget(chrome.browserDebugPort, workerTarget.id)
				try {
					const beforeConsent = GnosisSafeTransactionStacks.parse(await readExtensionLargeStateValue<unknown>(reviewStateConnection, 'safeTransactionStacks'))
					const beforeConsentOperations = InterceptorTransactionStack.parse(await readExtensionLargeStateValue<unknown>(reviewStateConnection, 'interceptorTransactionStack'))
					if (beforeConsent.length !== 0 || beforeConsentOperations.operations.length !== 0) throw new Error('Whole-stack import stored proposals before review consent')
				} finally { reviewStateConnection.close() }
				await sharedStackConnection.evaluate(`(() => {
					const consent = document.querySelector('.modal-card-body input[type="checkbox"]')
					if (!(consent instanceof HTMLInputElement)) throw new Error('SAFE import review acknowledgment was not found')
					consent.click()
				})()`)
				await waitForButtonEnabled(sharedStackConnection, '.modal-card-foot button', 10_000)
				await captureSharingScreenshot(sharedStackConnection, 'safe-sharing-review.png', '.modal-card')
				await clickButton(sharedStackConnection, '.modal-card-foot button')
				await waitForCondition(async () => await sharedStackConnection.evaluate<boolean>(`document.querySelector('.modal-card') === null`).catch(() => false), 30_000, 'reviewed whole-stack import to finish')
			} finally {
				sharedStackConnection.close()
				await closeTarget(chrome.browserConnection, sharedStackTargetId)
			}

			const sealwortSignerStateConnection = await connectTarget(chrome.browserDebugPort, workerTarget.id)
			try {
				await sealwortSignerStateConnection.evaluate(`(async () => {
					const tabs = await browser.tabs.query({})
					const pageTab = tabs.find((tab) => tab.url?.startsWith(${ JSON.stringify(`http://127.0.0.1:${ server.port }/sealwort/`) }))
					if (pageTab?.id === undefined) throw new Error('Sealwort tab was not found')
					const key = 'tabState_' + pageTab.id
					const stored = await browser.storage.local.get(key)
					const current = stored[key]
					if (current === undefined) throw new Error('Sealwort tab state was not initialized')
					await browser.storage.local.set({ [key]: {
						...current,
						signerConnected: true,
						signerName: 'MetaMask',
						signerAccounts: [${ JSON.stringify(addressString(OWNER_ADDRESS)) }],
						signerChain: '0x1',
						activeSigningAddress: ${ JSON.stringify(addressString(OWNER_ADDRESS)) },
					} })
				})()`)
			} finally {
				sealwortSignerStateConnection.close()
			}
			await setFileInput(pageConnection, '.file-input', unsignedStackPath)
			await pageConnection.evaluate('globalThis.__sealwortFixture.importSelectedFile()')
			await waitForText(pageConnection, 'Verify the transactions against current on-chain state before signing.')
			const unexpectedConsoleEntries: unknown[] = []
			const unexpectedErrorConnection = await connectTarget(chrome.browserDebugPort, workerTarget.id)
			unexpectedErrorConnection.on('Runtime.consoleAPICalled', (event) => { unexpectedConsoleEntries.push(event) })
			await unexpectedErrorConnection.send('Runtime.enable')
			try {
				await pageConnection.evaluate('globalThis.__sealwortFixture.verify()')
			} catch (error) {
				const unexpectedError = await unexpectedErrorConnection.evaluate(`browser.storage.local.get('latestUnexpectedError')`)
				throw new Error(`Sealwort verification request failed. Unexpected error: ${ JSON.stringify(unexpectedError) }. Console: ${ JSON.stringify(unexpectedConsoleEntries) }`, { cause: error })
			} finally {
				unexpectedErrorConnection.close()
			}
			try {
				await waitForText(pageConnection, 'Verified 1 Gnosis Safe transaction(s) against current on-chain state.')
			} catch (error) {
				const sealwortDiagnostics = await pageConnection.evaluate('({ text: document.body.textContent, signerRequests: globalThis.__fakeSafeSignerRequests })')
				throw new Error(`Sealwort verification failed. Page: ${ JSON.stringify(sealwortDiagnostics) }. RPC: ${ JSON.stringify(rpcRequests) }`, { cause: error })
			}
			await waitForText(pageConnection, 'Interceptor signer route')
			await pageConnection.evaluate(`(() => {
				globalThis.__sealwortFixture.sign().catch((error) => {
					document.querySelector('#status').textContent = error instanceof Error ? error.message : String(error)
				})
			})()`)

			const sealwortConfirmTarget = await waitForTargetByUrl(chrome.browserDebugPort, `chrome-extension://${ extensionId }/html3/confirmTransactionV3.html`, 30_000)
			confirmTargetId = sealwortConfirmTarget.id
			const sealwortConfirmConnection = await connectTarget(chrome.browserDebugPort, sealwortConfirmTarget.id)
			try {
				await waitForButtonEnabled(sealwortConfirmConnection, CONFIRM_APPROVE_BUTTON_SELECTOR, 30_000)
				await approveChromeConfirmation(chrome.browserConnection, sealwortConfirmTarget.id, sealwortConfirmConnection)
			} finally {
				sealwortConfirmConnection.close()
			}
			try {
				await waitForText(pageConnection, 'Signature from')
			} catch (error) {
				const sealwortDiagnostics = await pageConnection.evaluate('({ text: document.body.textContent, signerRequests: globalThis.__fakeSafeSignerRequests })')
				throw new Error(`Sealwort signing failed. Page: ${ JSON.stringify(sealwortDiagnostics) }. RPC: ${ JSON.stringify(rpcRequests) }`, { cause: error })
			}
			await waitForText(pageConnection, 'Signature added')
			const safeSignerRequests = await pageConnection.evaluate<readonly { method: string, params?: readonly unknown[] }[]>(
				`globalThis.__fakeSafeSignerRequests.filter(({ method }) => method === 'eth_signTypedData_v4')`
			)
			if (safeSignerRequests.length !== 1) {
				throw new Error(`Sealwort forwarded ${ safeSignerRequests.length.toString() } Gnosis Safe signing requests instead of one`)
			}
			await pageConnection.evaluate('globalThis.__sealwortFixture.download()')
			await waitForText(pageConnection, 'Updated Gnosis Safe stack downloaded.')
			await waitForCondition(async () => {
				const filenames = await readdir(downloadDirectory)
				return filenames.some((filename) => filename === 'interceptor-safe-stack.json')
			}, 10_000, 'downloaded Gnosis Safe stack')
			const downloadedStackPath = path.join(downloadDirectory, 'interceptor-safe-stack.json')
			const downloadedStackJson = await readFile(downloadedStackPath, 'utf8')
			const downloadedStack = GnosisSafeStackExport.parse(JSON.parse(downloadedStackJson))
			const downloadedSignature = downloadedStack.stacks[0]?.transactions[0]?.signatures[0]
			if (downloadedSignature?.signer !== OWNER_ADDRESS || downloadedSignature.signature !== GNOSIS_SAFE_SIGNATURE) {
				throw new Error('Sealwort download did not contain the routed EOA owner signature')
			}

			const preImportStackConnection = await connectTarget(chrome.browserDebugPort, workerTarget.id)
			const preImportStacks = await readExtensionLargeStateValue<unknown>(preImportStackConnection, 'safeTransactionStacks')
				.finally(() => { preImportStackConnection.close() })
			const parsedPreImportStacks = GnosisSafeTransactionStacks.parse(preImportStacks)
			if (parsedPreImportStacks[0]?.transactions[0]?.signatures.length !== 0) {
				throw new Error('Gnosis Safe co-signing mutated the proposer stack before the returned file was imported')
			}

			const simulationStackTargetId = await createTargetPage(chrome.browserConnection, `chrome-extension://${ extensionId }/html3/simulationStackV3.html`)
			const simulationStackConnection = await connectTarget(chrome.browserDebugPort, simulationStackTargetId)
			try {
				await waitForText(simulationStackConnection, 'Gnosis Safe Stack')
				await clickButton(simulationStackConnection, 'button[aria-label="Merge Gnosis Safe signatures"]')
				await waitForText(simulationStackConnection, 'Import Interceptor Gnosis Safe Stack')
				await simulationStackConnection.evaluate(`(() => {
					const input = document.querySelector('.simulation-stack-import-input')
					if (!(input instanceof HTMLTextAreaElement)) throw new Error('Gnosis Safe import textarea was not found')
					input.value = ${ JSON.stringify(downloadedStackJson) }
					input.dispatchEvent(new InputEvent('input', { bubbles: true, data: input.value }))
				})()`)
				await clickButtonWithText(simulationStackConnection, 'Import signatures')
				await waitForCondition(
					async () => await simulationStackConnection.evaluate<boolean>(`document.body.textContent?.includes('Import Interceptor Gnosis Safe Stack') === false`).catch(() => false),
					30_000,
					'Gnosis Safe import modal to close',
				)
			} finally {
				simulationStackConnection.close()
				await closeTarget(chrome.browserConnection, simulationStackTargetId)
			}

			const stackReadConnection = await connectTarget(chrome.browserDebugPort, workerTarget.id)
			const importedOperations = InterceptorTransactionStack.parse(await readExtensionLargeStateValue<unknown>(stackReadConnection, 'interceptorTransactionStack'))
			const importedStacks = await readExtensionLargeStateValue<unknown>(stackReadConnection, 'safeTransactionStacks')
				.finally(() => { stackReadConnection.close() })
			const parsedImportedStacks = GnosisSafeTransactionStacks.parse(importedStacks)
			const importedSignature = parsedImportedStacks[0]?.transactions[0]?.signatures[0]
			if (importedSignature?.signer !== OWNER_ADDRESS || importedSignature.signature !== GNOSIS_SAFE_SIGNATURE) {
				throw new Error('Interceptor did not merge the downloaded Sealwort owner signature')
			}
			const mirrored = importedOperations.operations.find(operation => operation.type === 'Transaction' && operation.preSimulationTransaction.safeTransaction?.safeTxHash === GNOSIS_SAFE_TX_HASH)
			if (importedOperations.operations.length !== 2 || !importedOperations.operations.some(operation => operation.type === 'Message' && operation.signedMessageTransaction.originalRequestParameters.method === 'personal_sign' && operation.signedMessageTransaction.originalRequestParameters.params[0] === '0x68656c6c6f' && operation.signedMessageTransaction.originalRequestParameters.params[1] === GNOSIS_SAFE_ADDRESS) || mirrored?.type !== 'Transaction' || mirrored.preSimulationTransaction.safeTransaction?.signatures[0]?.signature !== GNOSIS_SAFE_SIGNATURE) throw new Error('Sharing lost the ordinary operation or failed to synchronize the returned signature')
			// Complete the sharing scenario through the actual Execute control and existing wallet confirmation pipeline.
			const executionTargetId = await createTargetPage(chrome.browserConnection, `chrome-extension://${ extensionId }/html3/simulationStackV3.html`)
			const executionConnection = await connectTarget(chrome.browserDebugPort, executionTargetId)
			try {
				await waitForButtonEnabled(executionConnection, 'button[aria-label="Execute SAFE proposal"]', 30_000)
				await clickButton(executionConnection, 'button[aria-label="Execute SAFE proposal"]')
				await waitForText(executionConnection, 'Collect 2 owner signatures')
				if (await executionConnection.evaluate<boolean>(`document.querySelector('button[aria-label="Review SAFE execution"]') !== null`)) throw new Error('Unsigned execution was offered')
				await clickButton(executionConnection, 'button[aria-label="Close execution"]')

				// A second owner's returned file supplies the remaining signature, using the same UI merge path.
				const completeStackJson = JSON.stringify(GnosisSafeStackExport.serialize({ ...downloadedStack, stacks: downloadedStack.stacks.map(stack => ({ ...stack, transactions: stack.transactions.map(transaction => ({ ...transaction, signatures: [...transaction.signatures, { signer: SECOND_OWNER_ADDRESS, signature: SECOND_OWNER_SIGNATURE }] })) })) }))
				await clickButton(executionConnection, 'button[aria-label="Merge Gnosis Safe signatures"]')
				await waitForText(executionConnection, 'Import Interceptor Gnosis Safe Stack')
				await executionConnection.evaluate(`(() => {
					const input = document.querySelector('.simulation-stack-import-input')
					if (!(input instanceof HTMLTextAreaElement)) throw new Error('Signature input missing')
					input.value = ${ JSON.stringify(completeStackJson) }
					input.dispatchEvent(new InputEvent('input', { bubbles: true, data: input.value }))
				})()`)
				await clickButtonWithText(executionConnection, 'Import signatures')
				await waitForCondition(async () => await executionConnection.evaluate<boolean>(`document.querySelector('.simulation-stack-import-input') === null`), 30_000, 'second signature merge')
				await clickButton(executionConnection, 'button[aria-label="Execute SAFE proposal"]')
				await waitForButtonEnabled(executionConnection, 'button[aria-label="Review SAFE execution"]', 30_000)
				await waitForText(executionConnection, 'The submitting wallet pays network gas')
				await executionConnection.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 900, deviceScaleFactor: 1, mobile: false })
				const executionFits = await executionConnection.evaluate<boolean>(`(() => { const modal = document.querySelector('.safe-execution-modal'); const body = modal?.querySelector('.modal-card-body'); return modal instanceof HTMLElement && body instanceof HTMLElement && modal.getBoundingClientRect().width <= window.innerWidth && body.scrollWidth <= body.clientWidth + 1 })()`)
				if (!executionFits) throw new Error('SAFE execution overflows a narrow viewport')
				await executionConnection.send('Emulation.clearDeviceMetricsOverride')
				await captureSharingScreenshot(executionConnection, 'safe-execution.png', '.safe-execution-modal')
				// Select the connected wallet tab explicitly; website labels intentionally contain only the origin.
				const walletPageUrl = await pageConnection.evaluate<string>('location.href')
				await executionConnection.evaluate(`(async () => {
					const select = document.querySelector('select[aria-label="Gas-paying wallet"]')
					if (!(select instanceof HTMLSelectElement)) throw new Error('Wallet selector missing')
					const tab = (await browser.tabs.query({})).find(tab => tab.url === ${ JSON.stringify(walletPageUrl) })
					if (tab?.id === undefined || ![...select.options].some(option => option.value === String(tab.id))) throw new Error('The expected wallet tab is not available')
					select.value = String(tab.id)
					select.dispatchEvent(new Event('change', { bubbles: true }))
				})()`)

				await clickButton(executionConnection, 'button[aria-label="Review SAFE execution"]')
				const rejectedConfirm = await waitForTargetByUrl(chrome.browserDebugPort, `chrome-extension://${ extensionId }/html3/confirmTransactionV3.html`, 30_000)
				const rejectConnection = await connectTarget(chrome.browserDebugPort, rejectedConfirm.id)
				try {
					await waitForButtonEnabled(rejectConnection, CONFIRM_APPROVE_BUTTON_SELECTOR, 30_000)
					await clickButton(rejectConnection, 'nav.popup-button-row button.is-danger')
				} finally { rejectConnection.close() }
				await waitForText(executionConnection, 'User denied transaction signature')
				await waitForTargetGone(chrome.browserDebugPort, (target) => target.id === rejectedConfirm.id, 30_000, 'rejected SAFE execution confirmation')
				await waitForButtonEnabled(executionConnection, 'button[aria-label="Review SAFE execution"]', 30_000)
				await clickButton(executionConnection, 'button[aria-label="Review SAFE execution"]')
				const executionConfirm = await waitForTargetByUrl(chrome.browserDebugPort, `chrome-extension://${ extensionId }/html3/confirmTransactionV3.html`, 30_000)
				const confirm = await connectTarget(chrome.browserDebugPort, executionConfirm.id)
				const walletSubmissionCount = async () => await pageConnection.evaluate<number>(`globalThis.__fakeSafeSignerRequests.filter(request => request.method === 'eth_sendTransaction').length`)
				try {
					await waitForButtonEnabled(confirm, CONFIRM_APPROVE_BUTTON_SELECTOR, 30_000)
					const beforeApproval = await pageConnection.evaluate<number>(`globalThis.__fakeSafeSignerRequests.filter(request => request.method === 'eth_sendTransaction').length`)
					if (beforeApproval !== 0) throw new Error('Execution reached the wallet before Interceptor approval')
					await pageConnection.evaluate(`sessionStorage.setItem('reject-safe-execution', 'true')`)
					await approveChromeConfirmation(chrome.browserConnection, executionConfirm.id, confirm, async () => await walletSubmissionCount() === 1)
					await waitForButtonEnabled(confirm, CONFIRM_APPROVE_BUTTON_SELECTOR, 30_000)
					await approveChromeConfirmation(chrome.browserConnection, executionConfirm.id, confirm, async () => await walletSubmissionCount() === 2)
				} finally { confirm.close() }
				await waitForText(executionConnection, 'Transaction submitted')
				await waitForText(executionConnection, EXECUTION_TRANSACTION_HASH)
				const sent = await pageConnection.evaluate<readonly { params: readonly { from?: string, to?: string, data?: string, value?: string, chainId?: string }[] }[]>(`globalThis.__fakeSafeSignerRequests.filter(request => request.method === 'eth_sendTransaction')`)
				const execution = sent[1]?.params[0]
				if (sent.length !== 2 || execution?.from?.toLowerCase() !== addressString(OWNER_ADDRESS).toLowerCase() || execution.to?.toLowerCase() !== addressString(GNOSIS_SAFE_ADDRESS).toLowerCase() || execution.chainId !== '0x1' || (execution.value !== undefined && BigInt(execution.value) !== 0n)) throw new Error('Execution did not use the submitting EOA as gas payer and SAFE as recipient')
				const decoded = decodeFunctionDataStrict(GNOSIS_SAFE_EXECUTION_ABI, execution.data ?? '0x')
				if (decoded.functionName !== 'execTransaction' || decoded.args[0]?.toString().toLowerCase() !== addressString(DESTINATION_ADDRESS).toLowerCase()) throw new Error('Execution changed the signed destination')
				const signatures = decoded.args[9]
				if (typeof signatures !== 'string' || !signatures.includes(GNOSIS_SAFE_SIGNATURE.slice(2)) || !signatures.includes(SECOND_OWNER_SIGNATURE.slice(2))) throw new Error('Execution omitted collected owner signatures')

				await executionConnection.send('Page.reload')
				await waitForButtonEnabled(executionConnection, 'button[aria-label="Execute SAFE proposal"]', 30_000)
				await clickButton(executionConnection, 'button[aria-label="Execute SAFE proposal"]')
				await waitForText(executionConnection, EXECUTION_TRANSACTION_HASH)
				if (await pageConnection.evaluate<number>(`globalThis.__fakeSafeSignerRequests.filter(request => request.method === 'eth_sendTransaction').length`) !== 2) throw new Error('Reopening execution resubmitted the proposal')
			} finally { executionConnection.close(); await closeTarget(chrome.browserConnection, executionTargetId) }
			console.warn('Interceptor Chrome UI export, empty-stack review/import, co-signing, signature merge and wallet execution test passed.')
		} finally {
			pageConnection.close()
		}
	} finally {
		if (confirmTargetId !== undefined) await closeTarget(chrome.browserConnection, confirmTargetId).catch(() => undefined)
		if (accessTargetId !== undefined) await closeTarget(chrome.browserConnection, accessTargetId).catch(() => undefined)
		if (pageTargetId !== undefined) await closeTarget(chrome.browserConnection, pageTargetId).catch(() => undefined)
		await chrome.close().catch(() => undefined)
		server.stop(true)
		await rm(handoffDirectory, { recursive: true, force: true })
	}
}

await main()
