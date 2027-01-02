import { getRpcNetworkChange } from '../utils/rpcNetworkChange.js'
import type { RpcNetwork } from '../types/rpc.js'
import { ConnectedToSigner, SignerReply, WalletSwitchEthereumChainReply, WatchAssetSignerRequest } from '../types/interceptor-messages.js'
import type { TabState, WebsiteTabConnections } from '../types/user-interface-types.js'
import { EthereumAccountsReply, EthereumChainReply } from '../types/JsonRpc-types.js'
import { activateAddressSelection, changeActiveAddressAndChain } from './activeSettings.js'
import { getSocketFromPort, isTopFramePort, sendInternalWindowMessage, sendPopupMessageToOpenWindows } from './backgroundUtils.js'
import { updatePendingRequestWaitingForSigner } from './requestStateStorage.js'
import { getTabState, setDefaultSignerName, updateTabState } from './tabStorage.js'
import { getRpcNetworkForChain } from './rpcListStorage.js'
import { getMetamaskCompatibilityMode, requireSettingsWithReadableNetwork } from './settings.js'
import { applyWalletSwitchReply } from './walletSwitch.js'
import { withSuppressedUnscopedConnectionEventsForSocketAsync } from './websiteConnectionEvents.js'
import { verifyAccess } from './accessManagement.js'
import type { ProviderMessage } from '../utils/requests.js'
import { METAMASK_ERROR_USER_REJECTED_REQUEST } from '../utils/constants.js'
import { reportUnexpectedError } from '../utils/errors.js'
import { refreshPendingGnosisSafeSignerSelectionErrors, resolvePendingTransactionOrMessage, updateConfirmTransactionView } from './windows/confirmTransaction.js'
import { resolveWatchAssetSignerReply } from './windows/watchAsset.js'
import { modifyObject } from '../utils/typescript.js'
import { sendSubscriptionReplyOrCallBackToPort } from './messageSending.js'
import type { SimulationServicesOwner } from '../simulation/serviceLifecycle.js'
import { isSignerMissing } from '../utils/signerMetadata.js'
import { beginSignerStateConfirmation, clearSignerDerivedTabState, confirmSignerState, doesSignerStateTokenMatchIdentity, getConfirmedSignerStateToken, isCurrentWebsiteConnection, isSignerStateTokenCurrent, runSignerStateOperation, sendCallbackToConfirmedSignerOwner, signerConnectionReplacedError, tabHasApprovedWebsiteConnection, type SignerStateToken } from './signerStateOwnership.js'
import { getConfiguredSigningGnosisSafe, getSigningAddressSelectionTransition } from './signingAddressSelection.js'
import { getWalletSelectedAccount } from '../utils/activeAddressSelection.js'
import { getActiveAddressEntryForChain } from './metadataUtils.js'
import { notifyWebsiteLifecycle } from './websiteLifecycle.js'
import type { ApprovalState } from './websiteAccessPolicy.js'

function getSignerCallbackToken(websiteTabConnections: WebsiteTabConnections, port: browser.runtime.Port, signerProviderGeneration: number) {
	const socket = getSocketFromPort(port)
	if (socket === undefined) return undefined
	const token = getConfirmedSignerStateToken(websiteTabConnections, socket.tabId)
	if (token === undefined) return undefined
	if (token.socket.connectionName !== socket.connectionName || token.port !== port) return undefined
	if (token.signerProviderGeneration !== signerProviderGeneration) return undefined
	return token
}

async function getConnectedToSignerResult() {
	const metamaskCompatibilityMode = await getMetamaskCompatibilityMode()
	return {
		type: 'result' as const,
		method: 'connected_to_signer' as const,
		result: {
			metamaskCompatibilityMode,
		},
	}
}

function getWebsiteConnectionForPort(websiteTabConnections: WebsiteTabConnections, port: browser.runtime.Port) {
	const socket = getSocketFromPort(port)
	if (socket === undefined) return undefined
	return Object.values(websiteTabConnections.get(socket.tabId)?.connections ?? {}).find((connection) => connection.port === port)
}

function isApprovedWebsitePort(websiteTabConnections: WebsiteTabConnections, port: browser.runtime.Port) {
	return getWebsiteConnectionForPort(websiteTabConnections, port)?.approved === true
}

function hasSignerCallbackAccess(websiteTabConnections: WebsiteTabConnections, tabId: number, approval: ApprovalState) {
	return approval === 'hasAccess' || tabHasApprovedWebsiteConnection(websiteTabConnections, tabId)
}

export async function ethAccountsReply(simulationServicesOwner: SimulationServicesOwner, websiteTabConnections: WebsiteTabConnections, port: browser.runtime.Port, request: ProviderMessage, approval: ApprovalState, _activeAddress: bigint | undefined) {
	const returnValue = { type: 'result' as const, method: 'eth_accounts_reply' as const, result: '0x' as const }
	if (!('params' in request)) return returnValue
	if (port.sender?.tab?.id === undefined) return returnValue
	const tabId = port.sender.tab.id
	if (!hasSignerCallbackAccess(websiteTabConnections, tabId, approval)) return returnValue

	const [signerAccountsReply] = EthereumAccountsReply.parse(request.params)
	return await runSignerStateOperation(websiteTabConnections, tabId, async () => {
		const signerStateToken = getSignerCallbackToken(websiteTabConnections, port, signerAccountsReply.signerProviderGeneration)
		if (signerStateToken === undefined) return returnValue
		if (signerAccountsReply.type === 'error') {
			const stringifiedData = signerAccountsReply.error.data ? JSON.stringify(signerAccountsReply.error.data) : undefined
			const error = signerAccountsReply.error
			const signerAccountError = {
				code: error.code,
				message: error.message,
				...(stringifiedData !== undefined ? { data: stringifiedData } : {}),
			}
			// Signer discovery reports local absence through this request-scoped error so account requests can settle. The connected_to_signer message owns the persistent NoSigner state; only actual wallet errors belong in the popup.
			if (signerAccountsReply.signerUnavailable !== true) {
				await updateTabState(tabId, (previousState: TabState) => modifyObject(previousState, { signerAccountError }))
			}
			if (!isSignerStateTokenCurrent(websiteTabConnections, signerStateToken)) return returnValue
			// Wake requesters waiting for a signer accounts round-trip even when the signer rejected or errored.
			sendInternalWindowMessage({
				method: 'window_signer_accounts_changed',
				data: {
					socket: signerStateToken.socket,
					signerStateOwnerGeneration: signerStateToken.ownerGeneration,
					signerProviderGeneration: signerStateToken.signerProviderGeneration,
					error: signerAccountError,
					...signerAccountsReply.requestAccounts ? {} : { accountPromptUnanswered: true },
				},
			})
			await sendPopupMessageToOpenWindows({ method: 'popup_accounts_update' })
			notifyWebsiteLifecycle(websiteTabConnections.lifecycle?.signerAccountsChanged, signerStateToken.socket)
			return returnValue
		}
		const signerAccounts = signerAccountsReply.accounts
		const activeSigningAddress = signerAccounts.length > 0 ? signerAccounts[0] : undefined
		const tabStateChange = await updateTabState(tabId, (previousState: TabState) => modifyObject(previousState, {
			...signerAccounts.length > 0 ? { signerAccountError: undefined } : {},
			signerAccounts,
			activeSigningAddress,
		}))
		if (!isSignerStateTokenCurrent(websiteTabConnections, signerStateToken)) return returnValue
		const { ethereum, tokenPriceService } = simulationServicesOwner.getCurrent()
		await refreshPendingGnosisSafeSignerSelectionErrors(ethereum, tokenPriceService, tabId)
		// Restore this wallet account's most recent EOA-or-Safe selection. This remains inside the signer-state operation so a reconnect cannot interleave with downstream address and chain mutations.
		const settings = await requireSettingsWithReadableNetwork()
		const transition = await getSigningAddressSelectionTransition(settings, tabStateChange.previousState, tabStateChange.newState)
		if (transition.shouldActivate) {
			const changeActiveAddress = async () => {
				await activateAddressSelection(simulationServicesOwner, websiteTabConnections, transition.selection, {
					simulationMode: settings.simulationMode,
					signerAddress: transition.signerAddress,
					promptForAccessesIfNeeded: !signerAccountsReply.requestAccounts,
				})
			}
			if (signerAccountsReply.requestAccounts) {
				await withSuppressedUnscopedConnectionEventsForSocketAsync(signerStateToken.socket, changeActiveAddress)
			} else {
				await changeActiveAddress()
			}
			await sendPopupMessageToOpenWindows({ method: 'popup_accounts_update' })
		}
		const updatedSettings = transition.shouldActivate ? await requireSettingsWithReadableNetwork() : settings
		const displayedSigningSafe = await getConfiguredSigningGnosisSafe(updatedSettings, signerAccounts)
		await sendPopupMessageToOpenWindows({ method: 'popup_activeSigningAddressChanged', data: {
			tabId,
			activeSigningAddress: displayedSigningSafe?.address ?? activeSigningAddress,
			activeSigningSafeAddress: displayedSigningSafe?.address,
		} })
		// Account-change waiters must only resume after the matching Safe-or-EOA selection is fully restored.
		sendInternalWindowMessage({
			method: 'window_signer_accounts_changed',
			data: {
				socket: signerStateToken.socket,
				signerStateOwnerGeneration: signerStateToken.ownerGeneration,
				signerProviderGeneration: signerStateToken.signerProviderGeneration,
				...signerAccountsReply.requestAccounts || signerAccounts.length > 0 ? {} : { accountPromptUnanswered: true },
			},
		})
		notifyWebsiteLifecycle(websiteTabConnections.lifecycle?.signerAccountsChanged, signerStateToken.socket)
		return returnValue
	})
}

async function changeSignerChain(simulationServicesOwner: SimulationServicesOwner, websiteTabConnections: WebsiteTabConnections, signerStateToken: SignerStateToken, signerChain: bigint, approval: ApprovalState, requestedRpcNetwork?: RpcNetwork) {
	if (approval !== 'hasAccess') return
	const tabStateChange = await updateTabState(signerStateToken.socket.tabId, (previousState: TabState) => {
		return previousState.signerChain === signerChain ? previousState : modifyObject(previousState, { signerChain })
	})
	if (!isSignerStateTokenCurrent(websiteTabConnections, signerStateToken)) return
	const oldSignerChain = tabStateChange.previousState.signerChain
	// update active address if we are using signers address
	const settings = await requireSettingsWithReadableNetwork()
	const selectedSafe = await getConfiguredSigningGnosisSafe(settings, tabStateChange.newState.signerAccounts)
	if (selectedSafe !== undefined) {
		// Safe signing is pinned to the Safe's configured Interceptor chain. A signer-wallet chain change only refreshes signer state; it must not move the dapp away from the active Safe.
		if (oldSignerChain !== signerChain) {
			await sendPopupMessageToOpenWindows({ method: 'popup_chain_update' })
			await sendPopupMessageToOpenWindows({ method: 'popup_accounts_update' })
		}
		return
	}
	if (settings.useSignersAddressAsActiveAddress || !settings.simulationMode) {
		const rpcNetwork = requestedRpcNetwork ?? (settings.activeRpcNetwork.chainId === signerChain ? settings.activeRpcNetwork : await getRpcNetworkForChain(signerChain))
		if (getRpcNetworkChange(settings.activeRpcNetwork, rpcNetwork).selectionChanged) {
			const signerAddress = getWalletSelectedAccount(tabStateChange.newState)
			await changeActiveAddressAndChain(simulationServicesOwner, websiteTabConnections, {
				simulationMode: settings.simulationMode,
				rpcNetwork,
				activeAddress: signerAddress,
				...(!settings.simulationMode ? { signingAddressSelection: 'signer' as const } : {}),
			})
			return
		}
	}
	if (oldSignerChain !== signerChain) sendPopupMessageToOpenWindows({ method: 'popup_chain_update' })
}

export async function signerChainChanged(simulationServicesOwner: SimulationServicesOwner, websiteTabConnections: WebsiteTabConnections, port: browser.runtime.Port, request: ProviderMessage, approval: ApprovalState, _activeAddress: bigint | undefined) {
	const returnValue = { type: 'result' as const, method: 'signer_chainChanged' as const, result: '0x' as const }
	if (!('params' in request)) return returnValue
	const [signerChain, signerProviderGeneration] = EthereumChainReply.parse(request.params)
	const socket = getSocketFromPort(port)
	if (socket === undefined) return returnValue
	// Signer identity and website authorization are separate checks; a confirmed token alone grants no access.
	if (!hasSignerCallbackAccess(websiteTabConnections, socket.tabId, approval)) return returnValue
	return await runSignerStateOperation(websiteTabConnections, socket.tabId, async () => {
		const signerStateToken = getSignerCallbackToken(websiteTabConnections, port, signerProviderGeneration)
		if (signerStateToken === undefined) return returnValue
		// The origin or an approved connection in this tab authorized the callback above.
		await changeSignerChain(simulationServicesOwner, websiteTabConnections, signerStateToken, signerChain, 'hasAccess')
		return returnValue
	})
}

const WALLET_SIGNING_METHODS: ReadonlySet<string> = new Set([
	'eth_sendTransaction',
	'eth_sendRawTransaction',
	'personal_sign',
	'eth_signTypedData',
	'eth_signTypedData_v1',
	'eth_signTypedData_v2',
	'eth_signTypedData_v3',
	'eth_signTypedData_v4',
])

export const isWalletSigningMethod = (method: string) => WALLET_SIGNING_METHODS.has(method)

// Wallets keep a network per website while the Interceptor has one active network. Another website may have moved it since this tab's wallet last reported, so return to the network the wallet will sign on before the request is reviewed.
export async function activateNetworkOfSigningTab(simulationServicesOwner: SimulationServicesOwner, websiteTabConnections: WebsiteTabConnections, tabId: number) {
	await runSignerStateOperation(websiteTabConnections, tabId, async () => {
		const signerStateToken = getConfirmedSignerStateToken(websiteTabConnections, tabId)
		if (signerStateToken === undefined) return
		const settings = await requireSettingsWithReadableNetwork()
		if (settings.simulationMode) return
		const { signerChain } = await getTabState(tabId)
		if (signerChain === undefined || signerChain === settings.activeRpcNetwork.chainId) return
		await changeSignerChain(simulationServicesOwner, websiteTabConnections, signerStateToken, signerChain, 'hasAccess')
	})
}

export async function walletSwitchEthereumChainReply(simulationServicesOwner: SimulationServicesOwner, websiteTabConnections: WebsiteTabConnections, port: browser.runtime.Port, request: ProviderMessage, _approval: ApprovalState, _activeAddress: bigint | undefined) {
	const returnValue = { type: 'result' as const, method: 'wallet_switchEthereumChain_reply' as const, result: '0x' as const }
	const params = WalletSwitchEthereumChainReply.parse(request).params[0]
	let networkApplied = false
	try {
		await applyWalletSwitchReply(websiteTabConnections, port, params, async (token, chainId, rpc) => {
			await changeSignerChain(simulationServicesOwner, websiteTabConnections, token, chainId, 'hasAccess', rpc)
			networkApplied = true
		})
	} finally {
		// The page takes an accepted switch as reported and drops the wallet's own event for it. When the switch was not applied, for example because the reply came after the deadline, read the wallet's network again so the tab does not keep the old one.
		const socket = getSocketFromPort(port)
		if (params.accept && !networkApplied && socket !== undefined) sendCallbackToConfirmedSignerOwner(websiteTabConnections, socket.tabId, { method: 'request_signer_chainId', result: [] })
	}
	return returnValue
}

export async function connectedToSigner(_simulationServicesOwner: SimulationServicesOwner, websiteTabConnections: WebsiteTabConnections, port: browser.runtime.Port, request: ProviderMessage, approval: ApprovalState, activeAddress: bigint | undefined) {
	const [signerConnected, signerName, signerProviderGeneration] = ConnectedToSigner.parse(request).params
	const isTopFrame = isTopFramePort(port)
	const socket = getSocketFromPort(port)
	const requestSocket = request.uniqueRequestIdentifier.requestSocket
	if (socket === undefined || socket.tabId !== requestSocket.tabId || socket.connectionName !== requestSocket.connectionName) return await getConnectedToSignerResult()
	// Persisted origin approval must not let a newly connected child frame claim tab-wide signer ownership or bootstrap address access.
	if (!isTopFrame && !isApprovedWebsitePort(websiteTabConnections, port)) return await getConnectedToSignerResult()
	let shouldRefreshSignerAccounts = false
	const result = await runSignerStateOperation(websiteTabConnections, socket.tabId, async () => {
		const tabConnection = websiteTabConnections.get(socket.tabId)
		if (!isCurrentWebsiteConnection(tabConnection, socket, port) || tabConnection?.signerStateOwner?.connectionName !== socket.connectionName) {
			return await getConnectedToSignerResult()
		}
		const previousSignerProviderGeneration = tabConnection.signerStateOwner.providerGeneration
		if (tabConnection.signerStateOwner.confirmed
			&& previousSignerProviderGeneration !== undefined
			&& signerProviderGeneration < previousSignerProviderGeneration) {
			return await getConnectedToSignerResult()
		}
		const signerStateWasConfirmed = tabConnection.signerStateOwner.confirmed
		beginSignerStateConfirmation(tabConnection)
		const signerMissing = isSignerMissing(signerName)
		await updateTabState(socket.tabId, (previousState: TabState) => {
			const signerIdentityChanged = previousState.signerName !== signerName
			const clearSignerState = !signerStateWasConfirmed
				|| previousSignerProviderGeneration !== signerProviderGeneration
				|| signerIdentityChanged
				|| signerMissing
				|| !signerConnected
			const baseState = clearSignerState ? clearSignerDerivedTabState(previousState) : previousState
			return modifyObject(baseState, { signerName, signerConnected: signerMissing ? false : signerConnected })
		})
		if (!isCurrentWebsiteConnection(tabConnection, socket, port) || tabConnection.signerStateOwner.connectionName !== socket.connectionName) {
			return await getConnectedToSignerResult()
		}
		confirmSignerState(tabConnection, signerProviderGeneration)
		await setDefaultSignerName(signerName)
		await sendPopupMessageToOpenWindows({ method: 'popup_signer_name_changed' })
		if (hasSignerCallbackAccess(websiteTabConnections, socket.tabId, approval)) {
			const settings = await requireSettingsWithReadableNetwork()
			if (!signerMissing && (!settings.simulationMode || settings.useSignersAddressAsActiveAddress)) {
				sendSubscriptionReplyOrCallBackToPort(port, { type: 'result', method: 'request_signer_chainId', result: [] })
			}
		}
		const settings = await requireSettingsWithReadableNetwork()
		// Restore cached address consent for ordinary EOAs as well as Safes, even without lifecycle observers.
		if (isTopFrame && approval === 'hasAccess' && activeAddress !== undefined) {
			const activeAddressEntry = await getActiveAddressEntryForChain(activeAddress, settings.activeRpcNetwork.chainId)
			const connection = getWebsiteConnectionForPort(websiteTabConnections, port)
			if (connection !== undefined) {
				await verifyAccess(websiteTabConnections, socket, false, connection.websiteOrigin, activeAddressEntry, settings)
			}
		}
		// A reload clears signer accounts. Refresh approved sites independently of Safe consent; publication still checks address access.
		shouldRefreshSignerAccounts = isTopFrame && approval === 'hasAccess' && signerConnected && !signerMissing && !settings.simulationMode
		return await getConnectedToSignerResult()
	})
	// Passive account refresh is core signer behavior, independent of Safe Apps compatibility.
	const currentSigner = getConfirmedSignerStateToken(websiteTabConnections, socket.tabId)
	const accountsRequested = shouldRefreshSignerAccounts
		&& currentSigner?.port === port
		&& currentSigner.signerProviderGeneration === signerProviderGeneration
		&& sendSubscriptionReplyOrCallBackToPort(port, { type: 'result', method: 'request_signer_to_eth_accounts', result: [] })
	// Observers see the completed signer handshake without delaying it.
	notifyWebsiteLifecycle(websiteTabConnections.lifecycle?.signerConnected, socket, accountsRequested)
	return result
}

export async function signerReply(simulationServicesOwner: SimulationServicesOwner, websiteTabConnections: WebsiteTabConnections, port: browser.runtime.Port, request: ProviderMessage, _approval: ApprovalState, _activeAddress: bigint | undefined) {
	const signerReply = SignerReply.parse(request)
	const params = signerReply.params[0]
	const doNotReply = { type: 'doNotReply' as const }
	const socket = getSocketFromPort(port)
	if (socket === undefined) return doNotReply
	return await runSignerStateOperation(websiteTabConnections, socket.tabId, async () => {
		const { ethereum, tokenPriceService } = simulationServicesOwner.getCurrent()
		if (params.forwardRequest.method === 'wallet_watchAsset') {
			const context = WatchAssetSignerRequest.parse(params.forwardRequest.params)
			if (context.uniqueRequestIdentifier.requestSocket.tabId !== socket.tabId || context.signerIdentity.tabId !== socket.tabId) return doNotReply
			const currentSigner = getSignerCallbackToken(websiteTabConnections, port, params.signerProviderGeneration)
			if (currentSigner === undefined || !doesSignerStateTokenMatchIdentity(currentSigner, context.signerIdentity)) {
				await resolveWatchAssetSignerReply(context.uniqueRequestIdentifier, context.signerIdentity, {
					success: false,
					error: signerConnectionReplacedError,
				})
				return doNotReply
			}
			await resolveWatchAssetSignerReply(context.uniqueRequestIdentifier, context.signerIdentity, params)
			return doNotReply
		}
		const requestSocket = request.uniqueRequestIdentifier.requestSocket
		const uniqueRequestIdentifier = { requestId: params.forwardRequest.requestId, requestSocket }
		const tabConnection = websiteTabConnections.get(socket.tabId)
		// Signing is routed back through the frame that originated the request, which may be a child frame. Unlike tab-wide account and chain cache updates, this reply is scoped by its request id and exact port; the inpage bridge converts a provider-generation change into a terminal disconnected error.
		if (!isCurrentWebsiteConnection(tabConnection, socket, port)
			|| requestSocket.tabId !== socket.tabId
			|| requestSocket.connectionName !== socket.connectionName) {
			await updatePendingRequestWaitingForSigner(uniqueRequestIdentifier, (transaction) => modifyObject(transaction, { approvalStatus: { status: 'SignerError', ...signerConnectionReplacedError } }))
			await updateConfirmTransactionView(ethereum, tokenPriceService)
			return doNotReply
		}
		switch(params.forwardRequest.method) {
			case 'personal_sign':
			case 'eth_signTypedData':
			case 'eth_signTypedData_v1':
			case 'eth_signTypedData_v2':
			case 'eth_signTypedData_v3':
			case 'eth_signTypedData_v4':
			case 'eth_sendRawTransaction':
			case 'eth_sendTransaction': {
				if (params.success) {
					try {
						await resolvePendingTransactionOrMessage(ethereum, tokenPriceService, websiteTabConnections, {
							method: 'popup_confirmDialog',
							data: {
								uniqueRequestIdentifier,
								action: 'signerIncluded',
								signerReply: params.reply,
							}
						})
					} catch(e) {
						await reportUnexpectedError(e)
					}
					return doNotReply
				}
				if (params.error.code === METAMASK_ERROR_USER_REJECTED_REQUEST) {
					await updatePendingRequestWaitingForSigner(uniqueRequestIdentifier, (transaction) => modifyObject(transaction, { approvalStatus: { status: 'WaitingForUser' } }))
					await updateConfirmTransactionView(ethereum, tokenPriceService)
					return doNotReply
				}
				await updatePendingRequestWaitingForSigner(uniqueRequestIdentifier, (transaction) => modifyObject(transaction, { approvalStatus: { status: 'SignerError', ...params.error } }))
				await updateConfirmTransactionView(ethereum, tokenPriceService)
				return doNotReply
			}
		}
		if (params.success) return { type: 'result' as const, method: 'signer_reply' as const, result: params.reply }
		return { type: 'result' as const, method: 'signer_reply' as const, error: params.error }
	})
}
