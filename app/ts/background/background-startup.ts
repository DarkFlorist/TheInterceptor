// Initialize browser globals at the extension entry point so reusable modules can load without an extension runtime.
import 'webextension-polyfill'
import { refreshAfterSimulationServicesUpdate } from './simulationServiceRefresh.js'
import { currentWorkerId } from './workerIdentity.js'
import { runWithActiveBridgeRequest } from './activeBridgeRequests.js'
import { recoverAcknowledgedRequest, recoverDialogWindows } from './dialogRecovery.js'
import { INTERCEPTOR_BRIDGE_RECOVER, INTERCEPTOR_BRIDGE_ACKNOWLEDGEMENT_MESSAGE } from '../../shared/ts/bridgeWireProtocol.js'
import { serializeInpageReply } from '../types/interceptor-messages.js'
import { createGnosisSafeAppsCompatibilityFeature, initializeGnosisSafeAppsCompatibility } from './gnosisSafeAppsCompatibilityCoordinator.js'
import { requireSettingsWithReadableNetwork, getSettingsSnapshot, updateKnownWebsiteMetadata } from './settings.js'
import { settingsIfRpcConfigurationReady } from './rpcReadySettings.js'
import { DEFAULT_RPCS } from '../config/defaults.js'
import { handleInterceptedRequest } from './background.js'
import { resumeAddressBookPublication } from './addressBookChangePublication.js'
import { initializeWatchAssetWindowListeners, recoverWatchAssetQueue } from './windows/watchAsset.js'
import { buildCurrentSimulationInput, getUpdatedSimulationState } from './simulationUpdating.js'
import { popupMessageHandler } from './popupMessageRouting.js'
import { retrieveWebsiteDetails, updateExtensionBadge, updateExtensionIcon } from './iconHandler.js'
import { getRpcConnectionStatus, setRpcConnectionStatus } from './connectionStatusStorage.js'
import { removeTabState, updateTabState } from './tabStorage.js'
import { getPrimaryRpcForChain } from './rpcListStorage.js'
import type { TabConnection, TabState, WebsiteTabConnections } from '../types/user-interface-types.js'
import type { EthereumBlockHeader } from '../types/wire-types.js'
import type { EthereumClientService } from '../simulation/services/EthereumClientService.js'
import type { RpcRequestLifecycleCallbacks, SlowRpcRequest } from '../simulation/services/EthereumJSONRpcRequestHandler.js'
import { createRpcConnectionStatusPublisher, slowRpcRequestKey, type DefinedRpcConnectionStatus, type RpcConnectionStatusChangeMethod } from './rpcSlowRequestTracking.js'
import { getSocketFromPort, isTopFramePort, sendPopupMessageToOpenWindows, websiteSocketToString } from './backgroundUtils.js'
import { createSubscriptionReconnectGrace, sendSubscriptionMessagesForNewBlock } from '../simulation/services/EthereumSubscriptionService.js'
import { Semaphore } from '../utils/semaphore.js'
import { RawInterceptedRequest, checkAndThrowRuntimeLastError, getFrameOrigins, getHostWithPort, isMissingBrowserTargetError, silenceChromeUnCaughtPromise } from '../utils/requests.js'
import { DEFAULT_TAB_CONNECTION, ICON_NOT_ACTIVE, METAMASK_ERROR_FAILED_TO_PARSE_REQUEST } from '../utils/constants.js'
import { reportUnexpectedError, isExpectedInfrastructureError } from '../utils/errors.js'
import { printError, reportLocalRecoveryBestEffort } from '../utils/errorReports.js'
import { refreshContentScriptInjectionStrategy } from './contentScriptInjectionStrategy.js'
import { checkIfInterceptorShouldSleep } from './sleeping.js'
import { onCloseWindowOrTab, resolvePendingRequestsForMissingConfirmationWindows } from './windows/confirmTransaction.js'
import { modifyObject } from '../utils/typescript.js'
import { updateDeclarativeNetRequestBlocks } from './requestBlocking.js'
import { updatePopupVisualisationIfNeeded } from './popupVisualisationUpdater.js'
import { POPUP_PERFORMANCE_MARKS, markPerformance } from '../utils/popupPerformance.js'
import { removeWebsiteTabConnection } from './websiteTabConnections.js'
import { createSimulationServicesOwner, type SimulationServicesOwner } from '../simulation/serviceLifecycle.js'
import { addWindowTabListeners } from '../utils/popupOrTab.js'
import { migrateAddressBook } from './addressBookMigration.js'
import { migrateWebsiteAccess } from './websiteAccessMigration.js'
import { initializeContentScriptConnectionAfterBackgroundStartup, tryRegisterContentScriptPortListeners } from './contentScriptPortLifecycle.js'
import { isIgnorablePortLifecycleError } from '../utils/extensionMessaging.js'
import { bumpPopupRefreshGeneration, initializePopupRefreshGeneration } from './popupRefreshGeneration.js'
import { flushPendingTerminalRepliesForConnectedPortWithRetry } from './terminalReplyDelivery.js'
import { prunePendingTerminalRepliesForMissingTabs, removePendingTerminalRepliesForTab } from './pendingTerminalReplies.js'
import { createRetriableTerminalStateRecovery } from './terminalStateRecovery.js'
import { acknowledgeAndTrackBridgeRequest } from './bridgeRequestDelivery.js'
import { registerWebsiteConnectionAndProvisionallyClaimSignerState } from './signerStateOwnership.js'
import { sendSubscriptionReplyOrCallBackToPort } from './messageSending.js'
import { initializeTabStateStorage } from './tabStateLifecycle.js'

const canPruneSubscription = createSubscriptionReconnectGrace()
const connections = new Map<number, TabConnection>()
const safeAppsCompatibility = createGnosisSafeAppsCompatibilityFeature(connections)
const websiteTabConnections: WebsiteTabConnections = Object.assign(connections, { lifecycle: safeAppsCompatibility.lifecycle })
let simulationServicesOwner: SimulationServicesOwner | undefined
const slowRpcRequests = new Map<string, SlowRpcRequest>()
// Keep request watermarks across port reconnects so replayed messages are acknowledged without being handled twice. Tab removal clears them.
const latestReceivedBridgeRequestIds = new Map<string, number>()

function getSimulationServices() {
	if (simulationServicesOwner === undefined) throw new Error('Simulation services are not initialized')
	return simulationServicesOwner.getCurrent()
}

async function publishRpcConnectionStatus(method: RpcConnectionStatusChangeMethod, rpcConnectionStatus: DefinedRpcConnectionStatus) {
	await setRpcConnectionStatus(rpcConnectionStatus)
	await updateExtensionBadge()
	await sendPopupMessageToOpenWindows({ method, data: { rpcConnectionStatus } })
}

const rpcConnectionStatusPublisher = createRpcConnectionStatusPublisher({
	getEthereumClientService: () => getSimulationServices().ethereum,
	getRpcConnectionStatus,
	publishRpcConnectionStatus,
	slowRpcRequests,
})

async function publishSlowRpcRequestStatus() {
	try {
		await rpcConnectionStatusPublisher.publishSlowRpcRequestStatus()
	} catch(error: unknown) {
		await reportUnexpectedError(error)
	}
}

const rpcRequestLifecycleCallbacks = {
	onSlowRequest: (request: SlowRpcRequest) => {
		slowRpcRequests.set(slowRpcRequestKey(request), request)
		silenceChromeUnCaughtPromise(publishSlowRpcRequestStatus())
	},
	onSlowRequestSettled: (request: SlowRpcRequest) => {
		slowRpcRequests.delete(slowRpcRequestKey(request))
		silenceChromeUnCaughtPromise(publishSlowRpcRequestStatus())
	},
	onLifecycleCallbackError: (error, request, callbackName) => {
		reportLocalRecoveryBestEffort(error, {
			source: 'rpc_request_lifecycle',
			code: 'rpc_request_lifecycle_callback_failed',
			message: `RPC request lifecycle callback ${ callbackName } failed.`,
			details: { callbackName, request },
		})
	},
} satisfies RpcRequestLifecycleCallbacks

const catchAllErrorsAndCall = async (func: () => Promise<unknown>) => {
	try {
		const reply = await func()
		checkAndThrowRuntimeLastError()
		return reply
	} catch(error: unknown) {
		if (isExpectedInfrastructureError(error)) return
		if (error instanceof Error) {
			if (isMissingBrowserTargetError(error)) return
			if (error.message.includes('the message channel is closed')) {
				// ignore bfcache error. It means that the page is hibernating and we cannot communicate with it anymore. We get a normal disconnect about it.
				// https://developer.chrome.com/blog/bfcache-extension-messaging-changes
				return
			}
			if (isIgnorablePortLifecycleError(error)) return
		}
		await reportUnexpectedError(error)
	}
	return undefined
}

browser.tabs.onRemoved.addListener(async (tabId: number) => await catchAllErrorsAndCall(async () => {
	for (const socketIdentifier of latestReceivedBridgeRequestIds.keys()) {
		if (socketIdentifier.startsWith(`${ tabId }-`)) latestReceivedBridgeRequestIds.delete(socketIdentifier)
	}
	await removeTabState(tabId)
	await removePendingTerminalRepliesForTab(tabId)
}))

const manifestVersion = browser.runtime.getManifest().manifest_version
const isManifestV2 = manifestVersion === 2
const tabStateInitializationPromise = initializeTabStateStorage(manifestVersion)

if (isManifestV2) {
	silenceChromeUnCaughtPromise(refreshContentScriptInjectionStrategy())
}

const pendingRequestLimiter = new Semaphore(40) // only allow 40 requests pending globally

async function onContentScriptConnected(waitForStartup: () => Promise<{ simulationServicesOwner: SimulationServicesOwner }>, port: browser.runtime.Port, websiteTabConnections: WebsiteTabConnections) {
	const socket = getSocketFromPort(port)
	if (port?.sender?.url === undefined || socket === undefined) {
		printError(`Could not connect to a port: ${ port.name}`)
		return
	}
	const frameOrigins = getFrameOrigins(port.sender.url)
	const { websiteOrigin } = frameOrigins
	const identifier = websiteSocketToString(socket)
	const websitePromise = (async () => {
		const website = { websiteOrigin, ...await retrieveWebsiteDetails(socket.tabId, websiteOrigin) }
		await updateKnownWebsiteMetadata(website)
		return website
	})()
	silenceChromeUnCaughtPromise(websitePromise)

	const newConnection = { port, socket, ...frameOrigins, approved: false, wantsToConnect: false, supportsDeliveryReceipts: false }
	const isTopFrame = isTopFramePort(port)
	let connectionInitializationPromise: ReturnType<typeof waitForStartup> | undefined
	const getConnectionInitializationPromise = () => {
		if (connectionInitializationPromise === undefined) throw new Error('Content script connection initialization did not start')
		return connectionInitializationPromise
	}

	const listenersRegistered = tryRegisterContentScriptPortListeners(
		port,
		() => {
			catchAllErrorsAndCall(async () => {
				await getConnectionInitializationPromise()
				await removeWebsiteTabConnection(websiteTabConnections, socket, port)
			})
		},
		(payload) => {
			catchAllErrorsAndCall(async () => {
				if (typeof payload === 'object' && payload !== null && 'type' in payload && payload.type === INTERCEPTOR_BRIDGE_RECOVER) {
					newConnection.supportsDeliveryReceipts = true
					if (!('worker' in payload) || typeof payload.worker !== 'string' || !('requestId' in payload) || typeof payload.requestId !== 'number' || !('method' in payload) || typeof payload.method !== 'string') return
					await recoverAcknowledgedRequest(websiteTabConnections, { requestId: payload.requestId, requestSocket: socket }, payload.method, getConnectionInitializationPromise())
					return
				}
				if (!(
					typeof payload === 'object'
					&& payload !== null
					&&
					'data' in payload
					&& typeof payload.data === 'object'
					&& payload.data !== null
					&& 'interceptorRequest' in payload.data
				)) return
				if ('supportsReceipts' in payload && payload.supportsReceipts === true) newConnection.supportsDeliveryReceipts = true
				const rawMessage = RawInterceptedRequest.parse(payload.data)
				const delivery = acknowledgeAndTrackBridgeRequest(latestReceivedBridgeRequestIds, identifier, rawMessage, () => {
					port.postMessage({ type: INTERCEPTOR_BRIDGE_ACKNOWLEDGEMENT_MESSAGE, worker: currentWorkerId, requestId: rawMessage.requestId })
					checkAndThrowRuntimeLastError()
				})
				if (delivery === 'duplicate') return
				if (delivery === 'invalid') {
					port.postMessage(serializeInpageReply({ interceptorApproved: true, bridgeRequestSettled: true, type: 'result', method: rawMessage.method, requestId: rawMessage.requestId, error: { code: METAMASK_ERROR_FAILED_TO_PARSE_REQUEST, message: 'Invalid request ID: expected a non-negative safe integer.' } }))
					checkAndThrowRuntimeLastError()
					return
				}
				await runWithActiveBridgeRequest({ requestId: rawMessage.requestId, requestSocket: socket }, async () => {
					const { simulationServicesOwner } = await getConnectionInitializationPromise()
					await pendingRequestLimiter.execute(async () => {
						const request = {
							method: rawMessage.method,
							...'params' in rawMessage ? { params: rawMessage.params } : {},
							interceptorRequest: rawMessage.interceptorRequest,
							usingInterceptorWithoutSigner: rawMessage.usingInterceptorWithoutSigner,
							uniqueRequestIdentifier: { requestId: rawMessage.requestId, requestSocket: socket },
							...(rawMessage.interceptorInternalRequest === true ? { interceptorInternalRequest: true as const } : {}),
						}
						// A connected port outlives RPC switches; each request stage selects services from the owner.
						return await handleInterceptedRequest(port, websiteOrigin, websitePromise, simulationServicesOwner, socket, request, websiteTabConnections, rpcConnectionStatusPublisher.publishRpcConnectionStatus)
					})
				})
			})
		},
		checkAndThrowRuntimeLastError,
	)
	if (!listenersRegistered) return

	connectionInitializationPromise = initializeContentScriptConnectionAfterBackgroundStartup(waitForStartup, async () => {
		const registration = await registerWebsiteConnectionAndProvisionallyClaimSignerState(websiteTabConnections, socket, newConnection, isTopFrame)
		if (registration.createdTabConnection) {
			await updateTabState(socket.tabId, (previousState: TabState) => {
				return modifyObject(previousState, {
					website: { websiteOrigin, icon: undefined, title: undefined },
					tabIconDetails: { icon: ICON_NOT_ACTIVE, iconReason: 'No active address selected.' },
				})
			})
			void catchAllErrorsAndCall(async () => updateExtensionIcon(socket.tabId, websiteOrigin, bumpPopupRefreshGeneration()))
		}
		if (registration.provisionallyClaimedSignerState) {
			sendSubscriptionReplyOrCallBackToPort(port, { type: 'result', method: 'request_signer_connection_status', result: [] })
		}
	})
	await connectionInitializationPromise
	await flushPendingTerminalRepliesForConnectedPortWithRetry(websiteTabConnections, socket, port)
	try {
		const website = await websitePromise
		await updateTabState(socket.tabId, (previousState: TabState) => modifyObject(previousState, { website }))
		checkAndThrowRuntimeLastError()
	} catch(error: unknown) {
		if (isMissingBrowserTargetError(error)) return
		await reportUnexpectedError(error)
	}
}

async function newBlockAttemptCallback(blockheader: EthereumBlockHeader, ethereumClientService: EthereumClientService, isNewBlock: boolean) {
	if (ethereumClientService !== getSimulationServices().ethereum) return
	if (blockheader === null) throw new Error('The latest block is null')
	try {
		const rpcConnectionStatus = {
			isConnected: true,
			lastConnnectionAttempt: new Date(),
			latestBlock: blockheader,
			rpcNetwork: ethereumClientService.getRpcEntry(),
			retrying: ethereumClientService.isBlockPolling(),
		}
		await rpcConnectionStatusPublisher.publishRpcConnectionStatus('popup_new_block_arrived', rpcConnectionStatus)
		if (isNewBlock) {
			const simulateCurrentStack = async (ethereum: EthereumClientService) => await getUpdatedSimulationState(ethereum, await buildCurrentSimulationInput())
			const settings = await requireSettingsWithReadableNetwork()
			if (settings.simulationMode) {
				const { ethereum, tokenPriceService } = getSimulationServices()
				const updatePopupVisualisationPromise = updatePopupVisualisationIfNeeded(ethereum, tokenPriceService)
				silenceChromeUnCaughtPromise(updatePopupVisualisationPromise)
				return await sendSubscriptionMessagesForNewBlock(blockheader.number, ethereumClientService, settings.simulationMode, websiteTabConnections, simulateCurrentStack, canPruneSubscription)
			}
			return await sendSubscriptionMessagesForNewBlock(blockheader.number, ethereumClientService, settings.simulationMode, websiteTabConnections, simulateCurrentStack, canPruneSubscription)
		}
	} catch(error) {
		if (isExpectedInfrastructureError(error)) return
		await reportUnexpectedError(error)
	}
}

async function onErrorBlockCallback(ethereumClientService: EthereumClientService, _error: unknown) {
	if (ethereumClientService !== getSimulationServices().ethereum) return
	try {
		const rpcConnectionStatus = {
			isConnected: false,
			lastConnnectionAttempt: new Date(),
			latestBlock: ethereumClientService.getCachedBlock(),
			rpcNetwork: ethereumClientService.getRpcEntry(),
			retrying: ethereumClientService.isBlockPolling(),
		}
		await rpcConnectionStatusPublisher.publishRpcConnectionStatus('popup_failed_to_get_block', rpcConnectionStatus)
	} catch(error) {
		await reportUnexpectedError(error)
	}
}

async function startup() {
	await tabStateInitializationPromise
	await migrateAddressBook()
	await migrateWebsiteAccess()
	await initializeGnosisSafeAppsCompatibility(safeAppsCompatibility).catch(async (error: unknown) => { await reportUnexpectedError(error) })
	await initializePopupRefreshGeneration()
	bumpPopupRefreshGeneration()
	const startupSnapshot = await getSettingsSnapshot()
	const startupSettings = startupSnapshot.status === 'active-network-readable' ? startupSnapshot.settings : undefined
	// A dormant bootstrap client keeps configuration commands reachable; it is not persisted as the active selection and is never authority for provider admission. Constructors perform no RPC.
	const bootstrapNetwork = startupSettings?.activeRpcNetwork ?? DEFAULT_RPCS[0]
	const userSpecifiedSimulatorNetwork = bootstrapNetwork.httpsRpc === undefined ? await getPrimaryRpcForChain(1n) : bootstrapNetwork
	const simulatorNetwork = userSpecifiedSimulatorNetwork === undefined ? DEFAULT_RPCS[0] : userSpecifiedSimulatorNetwork
	simulationServicesOwner = createSimulationServicesOwner(simulatorNetwork, newBlockAttemptCallback, onErrorBlockCallback, refreshAfterSimulationServicesUpdate, async (error) => { await reportUnexpectedError(error, { code: 'simulation_services_refresh_failed' }) }, rpcRequestLifecycleCallbacks)
	// Missing confirmation windows must be resolved even while the RPC configuration is unavailable.
	await recoverPendingTerminalState()
	if (startupSettings !== undefined) {
		void resumeAddressBookPublication(startupSettings.activeRpcNetwork).catch(async (error: unknown) => {
			await reportUnexpectedError(error, { code: 'address_book_publication_recovery_failed' })
		})
	}
	const recursiveCheckIfInterceptorShouldSleep = async () => {
		await catchAllErrorsAndCall(async () => {
			const ethereum = getSimulationServices().ethereum
			if (settingsIfRpcConfigurationReady(await getSettingsSnapshot()) === undefined) {
				ethereum.setBlockPolling(false)
				return
			}
			await checkIfInterceptorShouldSleep(ethereum, rpcConnectionStatusPublisher.publishRpcConnectionStatus)
		})
		setTimeout(recursiveCheckIfInterceptorShouldSleep, 1000)
	}

	recursiveCheckIfInterceptorShouldSleep()

	// Keep main's prerequisite: failure to install request blocking must still fail startup, rather than enabling provider access without its configured rules.
	await updateExtensionBadge()
	await updateDeclarativeNetRequestBlocks(websiteTabConnections)
	markPerformance(POPUP_PERFORMANCE_MARKS.backgroundStartupReady)
}

const recoverPendingTerminalState = createRetriableTerminalStateRecovery({
	recover: async () => {
		const { ethereum, tokenPriceService } = getSimulationServices()
		await resolvePendingRequestsForMissingConfirmationWindows(ethereum, tokenPriceService, websiteTabConnections)
		await recoverDialogWindows(websiteTabConnections)
		await prunePendingTerminalRepliesForMissingTabs()
	},
	onFailure: (error) => {
		reportLocalRecoveryBestEffort(error, {
			source: 'pending_terminal_replies',
			code: 'pending_terminal_state_startup_recovery_failed',
			message: 'Retrying pending terminal state recovery without blocking background startup.',
		})
	},
})

const backgroundStartupPromise = startup()

async function waitForBackgroundStartup() {
	await backgroundStartupPromise
	const owner = simulationServicesOwner
	if (owner === undefined) throw new Error('Background startup reset handler is not initialized')
	return {
		simulationServicesOwner: owner,
	}
}

const onTabUpdated = async (tabId: number, changeInfo: browser.tabs._OnUpdatedChangeInfo, tab: browser.tabs.Tab) => await catchAllErrorsAndCall(async () => {
	await waitForBackgroundStartup()
	if (changeInfo.status !== 'complete') return
	if (tab.url === undefined) return
	const websiteOrigin = getHostWithPort(tab.url)
	const website = { websiteOrigin, ...await retrieveWebsiteDetails(tabId, websiteOrigin) }
	await updateKnownWebsiteMetadata(website)
	await updateTabState(tabId, (previousState: TabState) => modifyObject(previousState, { website, tabIconDetails: DEFAULT_TAB_CONNECTION }))
	await updateDeclarativeNetRequestBlocks(websiteTabConnections)
	await updateExtensionIcon(tabId, websiteOrigin, bumpPopupRefreshGeneration())
})

const onCloseWindow = async (id: number) => await catchAllErrorsAndCall(async () => {
	await waitForBackgroundStartup()
	const simulationServices = getSimulationServices()
	await recoverDialogWindows(websiteTabConnections, { type: 'popup', id })
	return await onCloseWindowOrTab({ type: 'popup' as const, id }, simulationServices.ethereum, simulationServices.tokenPriceService, websiteTabConnections)
})

const onCloseTab = async (id: number) => await catchAllErrorsAndCall(async () => {
	await waitForBackgroundStartup()
	const simulationServices = getSimulationServices()
	await recoverDialogWindows(websiteTabConnections, { type: 'tab', id })
	return await onCloseWindowOrTab({ type: 'tab' as const, id }, simulationServices.ethereum, simulationServices.tokenPriceService, websiteTabConnections)
})

// MV3 service worker event listeners must be registered synchronously at module load.
if (initializeWatchAssetWindowListeners()) {
	void recoverWatchAssetQueue().catch(async (error: unknown) => {
		await reportUnexpectedError(error, { code: 'watch_asset_startup_recovery_failed' })
	})
}

browser.tabs.onUpdated.addListener(onTabUpdated)
browser.runtime.onConnect.addListener((port) => catchAllErrorsAndCall(async () => {
	return await onContentScriptConnected(waitForBackgroundStartup, port, websiteTabConnections)
}))
browser.runtime.onMessage.addListener((message: unknown, sender) => Promise.resolve(catchAllErrorsAndCall(async () => {
	const { simulationServicesOwner } = await waitForBackgroundStartup()
	return await popupMessageHandler(websiteTabConnections, simulationServicesOwner, message, rpcConnectionStatusPublisher.publishRpcConnectionStatus, sender)
})))
addWindowTabListeners(onCloseWindow, onCloseTab)
