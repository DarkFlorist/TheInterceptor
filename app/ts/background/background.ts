import { getConnectionGrantRefusalReply } from './connectionGrant.js'
import { isRpcConfigurationUnavailableError } from '../utils/rpcConfigurationError.js'
import { captureSimulationModeGuard } from '../utils/simulationModeGuard.js'
import { prepareGnosisSafeAppsRequest } from './gnosisSafeAppsRequestHandler.js'
import type { RpcRequestContext } from '../types/confirmationRequest.js'
import type { InpageScriptRequest, InterceptedRequestForward, RPCReply, Settings } from '../types/interceptor-messages.js'
import { getTabState, getUserAddressBookEntriesForChainIdMorePreciseFirst } from './storageVariables.js'
import { requireSettingsWithReadableNetwork, updateWebsiteAccessWithSnapshots } from './settings.js'
import { blockNumber, call, chainId, estimateGas, gasPrice, getAccounts, getBalance, getBlockByNumber, getBlockByHash, getCode, getFilterChanges, getFilterLogs, getLogs, getPermissions, getStorageAt, getTransactionByHash, getTransactionCount, getTransactionReceipt, handleInterceptorError, installNewFilter, maxPriorityFeePerGas, netVersion, personalSign, requestInterceptorSimulatorStack, requestPermissions, sendTransaction, subscribe, switchEthereumChain, syncing, ethSimulateV1, feeHistory, uninstallNewFilter, unsubscribe, web3ClientVersion } from './simulationModeHandlers.js'
import { PASSTHROUGH_STATE, type ResolvedExecutionSimulationState, type ResolvedSimulationInput, toResolvedExecutionSimulationState, toResolvedSimulationInput } from '../types/visualizer-types.js'
import type { WebsiteTabConnections } from '../types/user-interface-types.js'
import { askForSignerAccountsFromSignerIfNotAvailable, requestAccessFromUser } from './windows/interceptorAccess.js'
import { METAMASK_ERROR_FAILED_TO_PARSE_REQUEST, METAMASK_ERROR_NOT_AUTHORIZED, METAMASK_ERROR_NOT_CONNECTED_TO_CHAIN, METAMASK_ERROR_PROVIDER_DISCONNECTED, METAMASK_ERROR_USER_REJECTED_REQUEST, ERROR_INTERCEPTOR_DISABLED, ERROR_SIMULATION_MODE_ENABLED_AFTER_REQUEST } from '../utils/constants.js'
import { withSuppressedUnscopedConnectionEventsForSocketAsync } from './websiteConnectionEvents.js'
import { clearWebsiteConnectionIntent, reconcileCommittedAccessChangeAndUpdateUi, persistWebsiteAccessChange, sendAccountsChangedToPort, verifyRequestedAccess } from './accessManagement.js'
import { getActiveAddressEntryForChain, getWalletActiveAddressEntryForChain } from './metadataUtils.js'
import { getActiveAddress } from './backgroundUtils.js'
import { assertNever, hasOwnKey } from '../utils/typescript.js'
import { JsonRpcResponseError, reportUnexpectedError, isFailedToFetchError } from '../utils/errors.js'
import { InterceptedRequest, type WebsiteSocket } from '../utils/requests.js'
import { runWithActiveBridgeRequest } from './activeBridgeRequests.js'
import { attemptQueuedTerminalReplyDelivery } from './terminalReplyDelivery.js'
import { replyToInterceptedRequest } from './messageSending.js'
import { EthereumJsonRpcRequest, type EthGetStorageAtParams, findEthereumJsonRpcRequestCodec, type SendRawTransactionParams, type SendTransactionParams, type WalletAddEthereumChain, WalletRevokePermissions } from '../types/JsonRpc-types.js'
import type { Website } from '../types/websiteAccessTypes.js'
import { serialize } from '../types/wire-types.js'
import { connectedToSigner, ethAccountsReply, signerChainChanged, signerReply, walletSwitchEthereumChainReply } from './providerMessageHandlers.js'
import { makeSureInterceptorIsNotSleeping } from './sleeping.js'
import type { PublishRpcConnectionStatus } from './rpcSlowRequestTracking.js'
import { buildExecutionSimulationStateFromPreparedInput, getCurrentSimulationInput, getUpdatedSimulationStackSnapshot, prepareSimulationInputForRpc } from './simulationUpdating.js'
import type { SimulationServicesOwner } from '../simulation/serviceLifecycle.js'
import { getWalletSelectedAccount, isActiveSigningGnosisSafe } from '../utils/activeAddressSelection.js'
import { isAccountConnectionMethod, isAccountOnlyMethod } from './accountRequestMethods.js'
import type { ErrorWithCodeAndOptionalData } from '../types/error.js'
import type { AddressBookEntry } from '../types/addressBookTypes.js'
import { getActiveAddressForCurrentSignerState, getConfirmedSignerStateToken, isSignerStateTokenCurrent } from './signerStateOwnership.js'
import { handleWatchAssetRequest } from './windows/watchAsset.js'
import { getGnosisSafeModeRpcPolicyReply } from '../gnosisSafe/gnosisSafeRequestPolicy.js'
import { createMethodHandlerFor } from '../utils/methodHandlers.js'
import { isBypassingInterceptorOnNetworkWithoutRpc, isForwardingRequestsToSigner } from '../utils/requestRouting.js'
import { getWalletCapabilities } from './walletCapabilities.js'
import { getInvalidRpcParamsReply } from './rpcParseFailureReply.js'
import { hasAccess as getWebsiteAccessApprovalState, hasAddressAccess as getWebsiteAddressAccessApprovalState } from './websiteAccessPolicy.js'

const JSON_RPC_METHOD_NOT_FOUND = -32601
const INTERNAL_PROVIDER_METHODS = [
	'connected_to_signer',
	'eth_accounts_reply',
	'InterceptorError',
	'safe_apps_request',
	'signer_chainChanged',
	'signer_reply',
	'wallet_switchEthereumChain_reply',
] as const

const isInternalProviderMethod = (method: string) => INTERNAL_PROVIDER_METHODS.some((internalMethod) => internalMethod === method)

// A reply plus optional work that may only run once the page has it, e.g. notifications for a subscription id the reply carries; keeping the work beside the reply keeps RPCReply plain, serializable wire data. Only handleContentScriptMessage delivers these, right after handling: replies sent later (confirmation windows, MV2 reconnect retries, persisted terminal replies) answer requests whose handler returned doNotReply, so they never have follow-up work.
type HandledRpcRequest = { readonly reply: RPCReply, readonly afterReplyDelivered: AfterReplyDelivered | undefined }
// May be async, so its failures are caught whether it throws or rejects.
type AfterReplyDelivered = () => void | Promise<void>
const replyWithoutFollowUp = (reply: RPCReply): HandledRpcRequest => ({ reply, afterReplyDelivered: undefined })

async function handleRPCRequest(
	simulationServicesOwner: SimulationServicesOwner,
	websiteTabConnections: WebsiteTabConnections,
	socket: WebsiteSocket,
	website: Website,
	context: RpcRequestContext,
	settings: Settings,
	activeAddress: bigint | undefined,
	publishRpcConnectionStatus: PublishRpcConnectionStatus,
	simulationOverlayEnabled: boolean,
	safeSigningMode: boolean,
	activeSafeSigner: bigint | undefined,
): Promise<HandledRpcRequest> {
	// Select one execution pair after admission; lazy simulation preparation uses this same pair.
	const { ethereum, tokenPriceService } = simulationServicesOwner.getCurrent()
	let simulationInputPromise: Promise<ResolvedSimulationInput> | undefined
	let executionSimulationStatePromise: Promise<ResolvedExecutionSimulationState> | undefined
	const getSimulationInput = async () => {
		if (!simulationOverlayEnabled) return PASSTHROUGH_STATE
		if (simulationInputPromise === undefined) simulationInputPromise = (async () => toResolvedSimulationInput(await prepareSimulationInputForRpc(await getCurrentSimulationInput(), ethereum)))()
		return await simulationInputPromise
	}
	const getExecutionSimulationState = async () => {
		if (!simulationOverlayEnabled) return PASSTHROUGH_STATE
		if (executionSimulationStatePromise === undefined) executionSimulationStatePromise = (async () => {
			const simulationInput = await getSimulationInput()
			if (simulationInput.kind === 'passthrough') return PASSTHROUGH_STATE
			return toResolvedExecutionSimulationState(await buildExecutionSimulationStateFromPreparedInput(simulationInput.value, ethereum))
		})()
		return await executionSimulationStatePromise
	}
	const { request, confirmation } = context
	// Supported methods parse with their own codec, so a malformed request does not build validation failures for every other EthereumJsonRpcRequest member.
	const requestCodec = findEthereumJsonRpcRequestCodec(request.method)
	const maybeParsedRequest = confirmation === undefined
		? (requestCodec ?? EthereumJsonRpcRequest).safeParse(request)
		: { success: true as const, value: confirmation.parameters }
	const requestRoutingState = { simulationMode: settings.simulationMode, signerAvailable: !request.usingInterceptorWithoutSigner }
	const forwardToSigner = isForwardingRequestsToSigner(requestRoutingState)
	const bypassInterceptorOnNetworkWithoutRpc = isBypassingInterceptorOnNetworkWithoutRpc(settings.activeRpcNetwork, requestRoutingState)
	const getForwardingMessage = (request: SendRawTransactionParams | SendTransactionParams | WalletAddEthereumChain | EthGetStorageAtParams) => {
		if (!forwardToSigner) throw new Error('Should not forward to signer')
		return { type: 'forwardToSigner' as const, ...request }
	}

	if (maybeParsedRequest.success === false) {
		// Preserve the existing pre-policy rejection of these non-signing wallet methods; all other malformed requests pass through Safe policy first.
		if (request.method === 'wallet_watchAsset' || request.method === 'wallet_getCapabilities') return replyWithoutFollowUp(getInvalidRpcParamsReply(request))
		const safePolicyReply = getGnosisSafeModeRpcPolicyReply({
			rawRequest: request,
			confirmation,
			parsedRequest: undefined,
			safeSigningMode,
			forwardToSigner,
			activeAddress,
			chainId: settings.activeRpcNetwork.chainId,
			hasRpcConnection: settings.activeRpcNetwork.httpsRpc !== undefined,
		})
		if (safePolicyReply !== undefined) return replyWithoutFollowUp(safePolicyReply)
		console.warn({ request })
		console.warn(maybeParsedRequest.fullError)
		// Return the stable invalid-params reply after applying the Safe signing policy.
		if (requestCodec !== undefined) return replyWithoutFollowUp(getInvalidRpcParamsReply(request))
		// Without a method codec the method is not supported here (wallet_revokePermissions is handled before handleRPCRequest), so forward it to the wallet if a signer is available
		if (forwardToSigner) return replyWithoutFollowUp({ type: 'forwardToSigner' as const, replyWithSignersReply: true, ...request })
		return replyWithoutFollowUp({
			type: 'result' as const,
			method: request.method,
			error: {
				message: `Failed to parse RPC request: ${ JSON.stringify(serialize(InterceptedRequest, request)) }`,
				code: METAMASK_ERROR_FAILED_TO_PARSE_REQUEST,
			}
		})
	}
	const parsedRequest = maybeParsedRequest.value
	const safePolicyReply = getGnosisSafeModeRpcPolicyReply({
		rawRequest: request,
		confirmation,
		parsedRequest,
		safeSigningMode,
		forwardToSigner,
		activeAddress,
		chainId: settings.activeRpcNetwork.chainId,
		hasRpcConnection: settings.activeRpcNetwork.httpsRpc !== undefined,
	})
	if (safePolicyReply !== undefined) return replyWithoutFollowUp(safePolicyReply)
	const accountOnlyMethod = isAccountOnlyMethod(parsedRequest.method)
	if (bypassInterceptorOnNetworkWithoutRpc && !accountOnlyMethod) {
		// we are using network that is not supported by us
		return replyWithoutFollowUp({ type: 'forwardToSigner' as const, replyWithSignersReply: true, ...request })
	}
	const withSimulationInput = async (handler: (simulationInput: ResolvedSimulationInput) => Promise<RPCReply>) => await handler(await getSimulationInput())
	const withExecutionSimulationState = async (handler: (simulationState: ResolvedExecutionSimulationState) => Promise<RPCReply>) => await handler(await getExecutionSimulationState())
	if (!accountOnlyMethod) await makeSureInterceptorIsNotSleeping(ethereum, publishRpcConnectionStatus)
	type ParsedRpcRequest = typeof parsedRequest
	type RpcRequestHandler = (context: undefined, request: ParsedRpcRequest) => Promise<HandledRpcRequest>
	// Handlers whose reply needs follow-up work return a HandledRpcRequest; all others return their plain reply.
	const rpcRequestHandlerWithFollowUp = createMethodHandlerFor<ParsedRpcRequest, undefined, Promise<HandledRpcRequest>>()
	const rpcRequestHandler = <Method extends ParsedRpcRequest['method']>(method: Method, handler: (context: undefined, request: Extract<ParsedRpcRequest, { readonly method: Method }>) => Promise<RPCReply>) => {
		return rpcRequestHandlerWithFollowUp(method, async (context, rpcRequest) => replyWithoutFollowUp(await handler(context, rpcRequest)))
	}
	const signMessage = async (signRequest: Extract<ParsedRpcRequest, { readonly method: 'personal_sign' | 'eth_signTypedData' | 'eth_signTypedData_v1' | 'eth_signTypedData_v2' | 'eth_signTypedData_v3' | 'eth_signTypedData_v4' }>) => await personalSign(ethereum, tokenPriceService, activeAddress, confirmation?.kind === 'message' ? confirmation : { kind: 'message', parameters: signRequest }, request, website, websiteTabConnections, !forwardToSigner)
	const sendEthereumTransaction = async (transactionRequest: Extract<ParsedRpcRequest, { readonly method: 'eth_sendRawTransaction' | 'eth_sendTransaction' }>) => {
		if (bypassInterceptorOnNetworkWithoutRpc) return getForwardingMessage(transactionRequest)
		return await sendTransaction(ethereum, tokenPriceService, activeAddress, confirmation?.kind === 'transaction' ? confirmation : { kind: 'transaction', parameters: transactionRequest }, request, website, websiteTabConnections, !forwardToSigner)
	}
	const rpcRequestHandlers = {
		eth_getBlockByHash: rpcRequestHandler('eth_getBlockByHash', async (_context, rpcRequest) => await withSimulationInput((simulationInput) => getBlockByHash(ethereum, simulationInput, rpcRequest))),
		eth_getBlockByNumber: rpcRequestHandler('eth_getBlockByNumber', async (_context, rpcRequest) => await withSimulationInput((simulationInput) => getBlockByNumber(ethereum, simulationInput, rpcRequest))),
		eth_getBalance: rpcRequestHandler('eth_getBalance', async (_context, rpcRequest) => await withSimulationInput((simulationInput) => getBalance(ethereum, simulationInput, rpcRequest))),
		eth_estimateGas: rpcRequestHandler('eth_estimateGas', async (_context, rpcRequest) => await withSimulationInput((simulationInput) => estimateGas(ethereum, simulationInput, rpcRequest))),
		eth_getTransactionByHash: rpcRequestHandler('eth_getTransactionByHash', async (_context, rpcRequest) => await withSimulationInput((simulationInput) => getTransactionByHash(ethereum, simulationInput, rpcRequest))),
		eth_getTransactionReceipt: rpcRequestHandler('eth_getTransactionReceipt', async (_context, rpcRequest) => await withExecutionSimulationState((simulationState) => getTransactionReceipt(ethereum, simulationState, rpcRequest))),
		eth_call: rpcRequestHandler('eth_call', async (_context, rpcRequest) => await withSimulationInput((simulationInput) => call(ethereum, simulationInput, rpcRequest))),
		eth_blockNumber: rpcRequestHandler('eth_blockNumber', async () => await withSimulationInput((simulationInput) => blockNumber(ethereum, simulationInput))),
		eth_subscribe: rpcRequestHandlerWithFollowUp('eth_subscribe', async (_context, rpcRequest) => await subscribe(websiteTabConnections, socket, rpcRequest, request.uniqueRequestIdentifier)),
		eth_unsubscribe: rpcRequestHandler('eth_unsubscribe', async (_context, rpcRequest) => await unsubscribe(socket, rpcRequest)),
		eth_chainId: rpcRequestHandler('eth_chainId', async () => await chainId(ethereum)),
		net_version: rpcRequestHandler('net_version', async () => await netVersion(ethereum)),
		eth_getCode: rpcRequestHandler('eth_getCode', async (_context, rpcRequest) => await withSimulationInput((simulationInput) => getCode(ethereum, simulationInput, rpcRequest))),
		personal_sign: rpcRequestHandler('personal_sign', async (_context, rpcRequest) => await signMessage(rpcRequest)),
		eth_signTypedData: rpcRequestHandler('eth_signTypedData', async (_context, rpcRequest) => await signMessage(rpcRequest)),
		eth_signTypedData_v1: rpcRequestHandler('eth_signTypedData_v1', async (_context, rpcRequest) => await signMessage(rpcRequest)),
		eth_signTypedData_v2: rpcRequestHandler('eth_signTypedData_v2', async (_context, rpcRequest) => await signMessage(rpcRequest)),
		eth_signTypedData_v3: rpcRequestHandler('eth_signTypedData_v3', async (_context, rpcRequest) => await signMessage(rpcRequest)),
		eth_signTypedData_v4: rpcRequestHandler('eth_signTypedData_v4', async (_context, rpcRequest) => await signMessage(rpcRequest)),
		wallet_switchEthereumChain: rpcRequestHandler('wallet_switchEthereumChain', async (_context, rpcRequest) => await switchEthereumChain(simulationServicesOwner, websiteTabConnections, rpcRequest, request, settings.simulationMode, website)),
		wallet_watchAsset: rpcRequestHandler('wallet_watchAsset', async (_context, rpcRequest) => await handleWatchAssetRequest(ethereum, websiteTabConnections, request, website, rpcRequest, {}, activeAddress)),
		wallet_requestPermissions: rpcRequestHandler('wallet_requestPermissions', async () => await requestPermissions(activeAddress, website)),
		wallet_getPermissions: rpcRequestHandler('wallet_getPermissions', async () => await getPermissions(activeAddress, website)),
		wallet_getCapabilities: rpcRequestHandler('wallet_getCapabilities', async (_context, rpcRequest) => {
			if (rpcRequest.params[0] !== activeAddress) {
				return getWalletCapabilities(rpcRequest, activeAddress, settings.activeRpcNetwork.chainId, activeSafeSigner)
			}
			if (!safeSigningMode && activeSafeSigner === undefined && forwardToSigner) {
				return { type: 'forwardToSigner', replyWithSignersReply: true, ...request }
			}
			return getWalletCapabilities(rpcRequest, activeAddress, settings.activeRpcNetwork.chainId, activeSafeSigner)
		}),
		eth_accounts: rpcRequestHandler('eth_accounts', async () => await getAccounts(activeAddress)),
		eth_requestAccounts: rpcRequestHandler('eth_requestAccounts', async () => await getAccounts(activeAddress)),
		eth_gasPrice: rpcRequestHandler('eth_gasPrice', async () => await gasPrice(ethereum)),
		eth_syncing: rpcRequestHandler('eth_syncing', async () => await syncing(ethereum)),
		eth_getTransactionCount: rpcRequestHandler('eth_getTransactionCount', async (_context, rpcRequest) => await withSimulationInput((simulationInput) => getTransactionCount(ethereum, simulationInput, rpcRequest))),
		interceptor_getSimulationStack: rpcRequestHandler('interceptor_getSimulationStack', async (_context, rpcRequest) => await requestInterceptorSimulatorStack(await getUpdatedSimulationStackSnapshot(ethereum, simulationOverlayEnabled), simulationOverlayEnabled, websiteTabConnections, rpcRequest, website, request, socket)),
		eth_simulateV1: rpcRequestHandler('eth_simulateV1', async (_context, rpcRequest) => await withSimulationInput((simulationInput) => ethSimulateV1(ethereum, simulationInput, rpcRequest))),
		wallet_addEthereumChain: rpcRequestHandler('wallet_addEthereumChain', async (_context, rpcRequest) => {
			if (forwardToSigner) return getForwardingMessage(rpcRequest)
			return { type: 'result' as const, method: rpcRequest.method, error: { code: 10000, message: 'wallet_addEthereumChain not implemented' } }
		}),
		eth_getStorageAt: rpcRequestHandler('eth_getStorageAt', async (_context, rpcRequest) => {
			if (forwardToSigner && !simulationOverlayEnabled) return { ...getForwardingMessage(rpcRequest), replyWithSignersReply: true as const }
			return await withSimulationInput((simulationInput) => getStorageAt(ethereum, simulationInput, rpcRequest))
		}),
		eth_getLogs: rpcRequestHandler('eth_getLogs', async (_context, rpcRequest) => await withExecutionSimulationState((simulationState) => getLogs(ethereum, simulationState, rpcRequest))),
		eth_sign: rpcRequestHandler('eth_sign', async (_context, rpcRequest) => ({ type: 'result' as const, method: rpcRequest.method, error: { code: 10000, message: 'eth_sign is deprecated' } })),
		eth_sendRawTransaction: rpcRequestHandler('eth_sendRawTransaction', async (_context, rpcRequest) => await sendEthereumTransaction(rpcRequest)),
		eth_sendTransaction: rpcRequestHandler('eth_sendTransaction', async (_context, rpcRequest) => await sendEthereumTransaction(rpcRequest)),
		web3_clientVersion: rpcRequestHandler('web3_clientVersion', async () => await web3ClientVersion(ethereum)),
		eth_feeHistory: rpcRequestHandler('eth_feeHistory', async (_context, rpcRequest) => await feeHistory(ethereum, rpcRequest)),
		eth_maxPriorityFeePerGas: rpcRequestHandler('eth_maxPriorityFeePerGas', async () => await maxPriorityFeePerGas(ethereum)),
		eth_newFilter: rpcRequestHandler('eth_newFilter', async (_context, rpcRequest) => await withSimulationInput((simulationInput) => installNewFilter(socket, rpcRequest, ethereum, simulationInput, request.uniqueRequestIdentifier))),
		eth_uninstallFilter: rpcRequestHandler('eth_uninstallFilter', async (_context, rpcRequest) => await uninstallNewFilter(socket, rpcRequest)),
		eth_getFilterChanges: rpcRequestHandler('eth_getFilterChanges', async (_context, rpcRequest) => await withExecutionSimulationState((simulationState) => getFilterChanges(socket, rpcRequest, ethereum, simulationState, request.uniqueRequestIdentifier))),
		eth_getFilterLogs: rpcRequestHandler('eth_getFilterLogs', async (_context, rpcRequest) => await withExecutionSimulationState((simulationState) => getFilterLogs(socket, rpcRequest, ethereum, simulationState))),
		InterceptorError: rpcRequestHandler('InterceptorError', async (_context, rpcRequest) => await handleInterceptorError(rpcRequest)),
	} as const satisfies Record<ParsedRpcRequest['method'], RpcRequestHandler>
	return await rpcRequestHandlers[parsedRequest.method](undefined, parsedRequest)
}

const providerHandlers = {
	signer_reply: { method: 'signer_reply' as const, func: signerReply },
	eth_accounts_reply: { method: 'eth_accounts_reply' as const, func: ethAccountsReply },
	signer_chainChanged: { method: 'signer_chainChanged' as const, func: signerChainChanged },
	wallet_switchEthereumChain_reply: { method: 'wallet_switchEthereumChain_reply' as const, func: walletSwitchEthereumChainReply },
	connected_to_signer: { method: 'connected_to_signer' as const, func: connectedToSigner },
}

function isProviderMethod(method: string): method is keyof typeof providerHandlers {
	return hasOwnKey(providerHandlers, method)
}

function getProviderHandler(method: string) {
	if (!isProviderMethod(method)) return { method: 'notProviderMethod' as const }
	return providerHandlers[method]
}

function replyWithEmptyAccounts(websiteTabConnections: WebsiteTabConnections, request: InterceptedRequest) {
	return replyToInterceptedRequest(websiteTabConnections, { type: 'result', method: 'eth_accounts' as const, result: [], uniqueRequestIdentifier: request.uniqueRequestIdentifier })
}

function replyWithEmptyPermissions(websiteTabConnections: WebsiteTabConnections, request: InterceptedRequest) {
	return replyToInterceptedRequest(websiteTabConnections, { type: 'result', method: 'wallet_getPermissions' as const, result: [], uniqueRequestIdentifier: request.uniqueRequestIdentifier })
}

function replyWithoutActiveAccount(websiteTabConnections: WebsiteTabConnections, request: InterceptedRequest) {
	switch (request.method) {
		case 'eth_accounts': return replyWithEmptyAccounts(websiteTabConnections, request)
		case 'wallet_getPermissions': return replyWithEmptyPermissions(websiteTabConnections, request)
		case 'wallet_getCapabilities': return refuseAccess(websiteTabConnections, request)
		default: throw new Error(`Unsupported account identity request method: ${ request.method }`)
	}
}

function getRequestWithDefinedParams(request: InterceptedRequest) {
	return 'params' in request && request.params !== undefined ? { ...request, params: request.params } : request
}

function refusePublicInternalProviderMethod(websiteTabConnections: WebsiteTabConnections, request: InterceptedRequest) {
	return replyToInterceptedRequest(websiteTabConnections, {
		type: 'result',
		method: request.method,
		uniqueRequestIdentifier: request.uniqueRequestIdentifier,
		error: {
			code: JSON_RPC_METHOD_NOT_FOUND,
			message: `Method not found: ${ request.method }`,
		},
	})
}

function getAccountRequestResultAccounts(resolved: RPCReply) {
	if (resolved.type !== 'result') return undefined
	if (!('result' in resolved)) return undefined
	if (!Array.isArray(resolved.result)) return undefined
	if (!resolved.result.every((account) => typeof account === 'bigint')) return undefined
	return resolved.result
}

function getApprovedAccountsForAccountRequest(request: InterceptedRequest, resolved: RPCReply, activeAddress: bigint | undefined) {
	if (!isAccountConnectionMethod(request.method)) return undefined
	if (request.method === 'wallet_requestPermissions' && resolved.type === 'result' && 'result' in resolved) return activeAddress === undefined ? [] : [activeAddress]
	return getAccountRequestResultAccounts(resolved)
}

function replayProviderStateForAccountRequest(websiteTabConnections: WebsiteTabConnections, request: InterceptedRequest, resolved: RPCReply, activeAddress: bigint | undefined) {
	const accounts = getApprovedAccountsForAccountRequest(request, resolved, activeAddress)
	if (accounts === undefined || accounts.length === 0) return
	sendAccountsChangedToPort(websiteTabConnections, request.uniqueRequestIdentifier.requestSocket, accounts, request.uniqueRequestIdentifier.requestId)
}

async function persistApprovedAccountsForAccountRequest(
	simulationServicesOwner: SimulationServicesOwner,
	websiteTabConnections: WebsiteTabConnections,
	request: InterceptedRequest,
	website: Website,
	resolved: RPCReply,
	activeAddress: bigint | undefined,
): Promise<void> {
	const accounts = getApprovedAccountsForAccountRequest(request, resolved, activeAddress)
	if (accounts === undefined || accounts.length === 0) return

	const settings = await requireSettingsWithReadableNetwork()
	for (const account of accounts) {
		const addressEntry = await getActiveAddressEntryForChain(account, settings.activeRpcNetwork.chainId)
		const existingApprovalState = getWebsiteAddressAccessApprovalState(settings.websiteAccess, website.websiteOrigin, addressEntry)
		if (addressEntry.askForAddressAccess === false) continue
		if (existingApprovalState === 'hasAccess') continue
		await persistWebsiteAccessChange(
			simulationServicesOwner,
			websiteTabConnections,
			website,
			true,
			account,
			false,
		)
	}
}

async function revokeWebsitePermissions(
	simulationServicesOwner: SimulationServicesOwner,
	websiteTabConnections: WebsiteTabConnections,
	websiteOrigin: string,
) {
	const committedChange = await updateWebsiteAccessWithSnapshots((previousAccess) => previousAccess.map((access) => {
		if (access.website.websiteOrigin !== websiteOrigin) return access
		const { access: previousPermission, addressAccess: _removedAddressAccess, ...remainingAccess } = access
		return {
			...remainingAccess,
			addressAccess: undefined,
			...previousPermission === false ? { access: false } : {},
		}
	}))
	clearWebsiteConnectionIntent(websiteTabConnections, websiteOrigin)
	await reconcileCommittedAccessChangeAndUpdateUi(simulationServicesOwner, websiteTabConnections, { kind: 'website-access', committedChange }, false)
	return { type: 'result' as const, method: 'wallet_revokePermissions' as const, result: null }
}

function parseWalletRevokePermissionsRequest(websiteTabConnections: WebsiteTabConnections, request: InterceptedRequest) {
	const maybeParsedRequest = WalletRevokePermissions.safeParse(request)
	if (maybeParsedRequest.success) return maybeParsedRequest.value
	console.warn(maybeParsedRequest.fullError)
	// Any page may revoke its own permissions, so this runs before the access check; the readable error only describes wallet_revokePermissions, whose parameters are the public EIP-2255 shape.
	replyToInterceptedRequest(websiteTabConnections, { ...getInvalidRpcParamsReply(request), uniqueRequestIdentifier: request.uniqueRequestIdentifier })
	return undefined
}

async function getActiveAddressForRequest(settings: Settings, websiteTabConnections: WebsiteTabConnections, tabId: number) {
	return await getActiveAddressForCurrentSignerState(websiteTabConnections, settings, tabId, async () => await getActiveAddress(settings, tabId))
}

async function discoverAccountRequestAddressContext(
	websiteTabConnections: WebsiteTabConnections,
	socket: WebsiteSocket,
	request: InterceptedRequest,
	websiteOrigin: string,
) {
	const settings = await requireSettingsWithReadableNetwork()
	const activeAddress = await getActiveAddressForRequest(settings, websiteTabConnections, socket.tabId)
	if (activeAddress !== undefined) return { settings, activeAddress, requestedSignerAccountsForAddressConsent: false, signerAccountError: undefined }
	if (!isAccountConnectionMethod(request.method)) return { settings, activeAddress, requestedSignerAccountsForAddressConsent: false, signerAccountError: undefined }
	const websiteAccess = getWebsiteAccessApprovalState(settings.websiteAccess, websiteOrigin)
	if (websiteAccess === 'noAccess' || websiteAccess === 'interceptorDisabled') return { settings, activeAddress, requestedSignerAccountsForAddressConsent: false, signerAccountError: undefined }

	const signerAccountsResult = await askForSignerAccountsFromSignerIfNotAvailable(websiteTabConnections, socket, true)
	const refreshedSettings = await requireSettingsWithReadableNetwork()
	const refreshedActiveAddress = await getActiveAddressForRequest(refreshedSettings, websiteTabConnections, socket.tabId)
	if (refreshedActiveAddress !== undefined) return { settings: refreshedSettings, activeAddress: refreshedActiveAddress, requestedSignerAccountsForAddressConsent: true, signerAccountError: signerAccountsResult.error }
	const firstSignerAddress = signerAccountsResult.accounts[0] === undefined ? undefined : await getWalletActiveAddressEntryForChain(signerAccountsResult.accounts[0], refreshedSettings.activeRpcNetwork.chainId)
	return { settings: refreshedSettings, activeAddress: firstSignerAddress, requestedSignerAccountsForAddressConsent: true, signerAccountError: signerAccountsResult.error }
}

const isSignerProviderDisconnectedError = (error: ErrorWithCodeAndOptionalData | undefined): error is ErrorWithCodeAndOptionalData => error?.code === METAMASK_ERROR_PROVIDER_DISCONNECTED
const isSignerAccountAccessRejectedError = (error: ErrorWithCodeAndOptionalData | undefined): error is ErrorWithCodeAndOptionalData => error?.code === METAMASK_ERROR_USER_REJECTED_REQUEST
const isTerminalSignerAccountConnectionError = (error: ErrorWithCodeAndOptionalData | undefined): error is ErrorWithCodeAndOptionalData => {
	return isSignerProviderDisconnectedError(error) || isSignerAccountAccessRejectedError(error)
}

function replyWithSignerAccountError(websiteTabConnections: WebsiteTabConnections, request: InterceptedRequest, error: ErrorWithCodeAndOptionalData) {
	// Injected-wallet connection UIs commonly treat 4001 as the only terminal account-access failure. Keep the more precise 4900 internally, but expose unavailable page-level wallet access as a rejected interactive connection.
	const publicError = isAccountConnectionMethod(request.method) && isSignerProviderDisconnectedError(error)
		? { ...error, code: METAMASK_ERROR_USER_REJECTED_REQUEST }
		: error
	return replyToInterceptedRequest(websiteTabConnections, {
		type: 'result',
		...getRequestWithDefinedParams(request),
		error: publicError,
	})
}

function replyWithUnavailableRpcConfiguration(websiteTabConnections: WebsiteTabConnections, request: InterceptedRequest, message: string) {
	return replyToInterceptedRequest(websiteTabConnections, {
		type: 'result',
		...getRequestWithDefinedParams(request),
		error: { code: METAMASK_ERROR_PROVIDER_DISCONNECTED, message },
	})
}

export const handleInterceptedRequest = async (port: browser.runtime.Port | undefined, websiteOrigin: string, websitePromise: Promise<Website> | Website, simulationServicesOwner: SimulationServicesOwner, socket: WebsiteSocket, request: InterceptedRequest, websiteTabConnections: WebsiteTabConnections, publishRpcConnectionStatus: PublishRpcConnectionStatus): Promise<unknown> => {
	try {
		return await runWithActiveBridgeRequest(request.uniqueRequestIdentifier, async () => await handleInterceptedRequestWithSettings(port, websiteOrigin, websitePromise, simulationServicesOwner, socket, request, websiteTabConnections, publishRpcConnectionStatus))
	} catch (error: unknown) {
		if (isRpcConfigurationUnavailableError(error)) return replyWithUnavailableRpcConfiguration(websiteTabConnections, request, error.message)
		const refusal = getConnectionGrantRefusalReply(error)
		if (refusal === undefined) throw error
		return replyToInterceptedRequest(websiteTabConnections, { type: 'result', ...getRequestWithDefinedParams(request), ...refusal })
	}
}

const handleInterceptedRequestWithSettings = async (port: browser.runtime.Port | undefined, websiteOrigin: string, websitePromise: Promise<Website> | Website, simulationServicesOwner: SimulationServicesOwner, socket: WebsiteSocket, request: InterceptedRequest, websiteTabConnections: WebsiteTabConnections, publishRpcConnectionStatus: PublishRpcConnectionStatus): Promise<unknown> => {
	if (request.method === 'wallet_revokePermissions') {
		const parsedRequest = parseWalletRevokePermissionsRequest(websiteTabConnections, request)
		if (parsedRequest === undefined) return
		const result = await revokeWebsitePermissions(simulationServicesOwner, websiteTabConnections, websiteOrigin)
		return replyToInterceptedRequest(websiteTabConnections, { ...getRequestWithDefinedParams(request), ...result })
	}
	const initialSettings = await requireSettingsWithReadableNetwork()
	const initialActiveAddress = await getActiveAddressForRequest(initialSettings, websiteTabConnections, socket.tabId)
	if (request.interceptorInternalRequest !== true && isInternalProviderMethod(request.method)) return refusePublicInternalProviderMethod(websiteTabConnections, request)
	const providerHandler = getProviderHandler(request.method)
	const identifiedMethod = providerHandler.method
	if (identifiedMethod !== 'notProviderMethod') {
		if (port === undefined) return
		const providerCallbackApproval = request.method === 'eth_accounts_reply'
			? 'hasAccess'
			: getWebsiteAccessApprovalState(initialSettings.websiteAccess, websiteOrigin)
		const providerCallbackActiveAddress = initialActiveAddress !== undefined && getWebsiteAddressAccessApprovalState(initialSettings.websiteAccess, websiteOrigin, initialActiveAddress) === 'hasAccess'
			? initialActiveAddress.address
			: undefined
		const providerHandlerReturn = await providerHandler.func(simulationServicesOwner, websiteTabConnections, port, request, providerCallbackApproval, providerCallbackActiveAddress)
		if (providerHandlerReturn.type === 'doNotReply') return
		const message: InpageScriptRequest = { uniqueRequestIdentifier: request.uniqueRequestIdentifier, ...providerHandlerReturn }
		return replyToInterceptedRequest(websiteTabConnections, message)
	}
	const { settings, activeAddress, requestedSignerAccountsForAddressConsent, signerAccountError } = await discoverAccountRequestAddressContext(websiteTabConnections, socket, request, websiteOrigin)
	if (isTerminalSignerAccountConnectionError(signerAccountError)) return replyWithSignerAccountError(websiteTabConnections, request, signerAccountError)
	if (requestedSignerAccountsForAddressConsent && activeAddress === undefined) {
		if (getWebsiteAccessApprovalState(settings.websiteAccess, websiteOrigin) === 'interceptorDisabled') return replyToInterceptedRequest(websiteTabConnections, { type: 'result', ...getRequestWithDefinedParams(request), ...ERROR_INTERCEPTOR_DISABLED })
		return refuseAccess(websiteTabConnections, request)
	}
	const accountConnectionRequest = isAccountConnectionMethod(request.method)
	const accountIdentityRequest = isAccountOnlyMethod(request.method)
	const verifyRequestAccess = () => verifyRequestedAccess(
		websiteTabConnections,
		socket,
		accountConnectionRequest || request.method === 'eth_call' || request.method === 'eth_simulateV1',
		websiteOrigin,
		activeAddress,
		settings,
		{
			ignoreConnectionApproval: accountIdentityRequest,
		},
	)
	const access = await (accountConnectionRequest ? withSuppressedUnscopedConnectionEventsForSocketAsync(socket, verifyRequestAccess) : verifyRequestAccess())
	if (access === 'interceptorDisabled') return replyToInterceptedRequest(websiteTabConnections, { type: 'result', ...getRequestWithDefinedParams(request), ...ERROR_INTERCEPTOR_DISABLED })
	if (access === 'hasAccess' && activeAddress === undefined && accountConnectionRequest) {
		// user has granted access to the site, but not to this account and the application is requesting accounts
		if (requestedSignerAccountsForAddressConsent) return refuseAccess(websiteTabConnections, request)
		const signerAccountsResult = await askForSignerAccountsFromSignerIfNotAvailable(websiteTabConnections, socket, true)
		if (isTerminalSignerAccountConnectionError(signerAccountsResult.error)) return replyWithSignerAccountError(websiteTabConnections, request, signerAccountsResult.error)
		if (signerAccountsResult.accounts.length === 0) return refuseAccess(websiteTabConnections, request)
		const result: unknown = await handleInterceptedRequest(port, websiteOrigin, websitePromise, simulationServicesOwner, socket, request, websiteTabConnections, publishRpcConnectionStatus)
		return result
	}
	if (access === 'hasAccess' && activeAddress === undefined && (request.method === 'eth_accounts' || request.method === 'wallet_getPermissions' || request.method === 'wallet_getCapabilities') && (!settings.simulationMode || settings.useSignersAddressAsActiveAddress)) {
		const signerAccountsResult = await askForSignerAccountsFromSignerIfNotAvailable(websiteTabConnections, socket, false)
		if (isSignerProviderDisconnectedError(signerAccountsResult.error)) {
			if (request.method === 'wallet_getCapabilities') return replyWithoutActiveAccount(websiteTabConnections, request)
			return replyWithSignerAccountError(websiteTabConnections, request, signerAccountsResult.error)
		}
		const signerAccounts = signerAccountsResult.accounts
		if (signerAccounts.length === 0) return replyWithoutActiveAccount(websiteTabConnections, request)
		const firstSignerAccount = signerAccounts[0]
		if (firstSignerAccount === undefined) return replyWithoutActiveAccount(websiteTabConnections, request)
		const refreshedSettings = await requireSettingsWithReadableNetwork()
		let refreshedActiveAddress = await getActiveAddressForRequest(refreshedSettings, websiteTabConnections, socket.tabId)
		if (refreshedActiveAddress === undefined) {
			const signerStateToken = getConfirmedSignerStateToken(websiteTabConnections, socket.tabId)
			if (signerStateToken !== undefined) {
				const firstSignerAddress = await getWalletActiveAddressEntryForChain(firstSignerAccount, refreshedSettings.activeRpcNetwork.chainId)
				if (isSignerStateTokenCurrent(websiteTabConnections, signerStateToken)) refreshedActiveAddress = firstSignerAddress
			}
		}
		if (refreshedActiveAddress === undefined) return replyWithoutActiveAccount(websiteTabConnections, request)
		const refreshedAccess = await verifyRequestedAccess(websiteTabConnections, socket, false, websiteOrigin, refreshedActiveAddress, refreshedSettings, { ignoreConnectionApproval: true })
		if (refreshedAccess !== 'hasAccess') return replyWithoutActiveAccount(websiteTabConnections, request)
		return await handleContentScriptMessage(simulationServicesOwner, websiteTabConnections, request, await websitePromise, refreshedActiveAddress, publishRpcConnectionStatus)
	}

	if (access === 'noAccess' || activeAddress === undefined) {
		switch (request.method) {
			case 'eth_accounts': return replyWithEmptyAccounts(websiteTabConnections, request)
			case 'wallet_getPermissions': return replyWithEmptyPermissions(websiteTabConnections, request)
			// if user has not given access, assume we are on chain 1
			case 'eth_chainId': return replyToInterceptedRequest(websiteTabConnections, { type: 'result', method: request.method, result: 1n, uniqueRequestIdentifier: request.uniqueRequestIdentifier })
			case 'net_version': return replyToInterceptedRequest(websiteTabConnections, { type: 'result', method: request.method, result: 1n, uniqueRequestIdentifier: request.uniqueRequestIdentifier })
			default: break
		}
	}

	switch (access) {
		case 'askAccess': {
			const website = await websitePromise
			const currentSettings = await requireSettingsWithReadableNetwork()
			return await gateKeepRequestBehindAccessDialog(simulationServicesOwner, websiteTabConnections, socket, request, website, activeAddress, currentSettings, publishRpcConnectionStatus)
		}
		case 'noAccess': return refuseAccess(websiteTabConnections, request)
		case 'hasAccess': {
			if (activeAddress === undefined) return refuseAccess(websiteTabConnections, request)
			const website = await websitePromise
			return await handleContentScriptMessage(simulationServicesOwner, websiteTabConnections, request, website, activeAddress, publishRpcConnectionStatus)
		}
		default: assertNever(access)
	}
}

async function handleContentScriptMessage(simulationServicesOwner: SimulationServicesOwner, websiteTabConnections: WebsiteTabConnections, request: InterceptedRequest, website: Website, activeAddress: AddressBookEntry, publishRpcConnectionStatus: PublishRpcConnectionStatus) {
	const { replyDelivered, afterReplyDelivered } = await replyToContentScriptMessage(simulationServicesOwner, websiteTabConnections, request, website, activeAddress, publishRpcConnectionStatus)
	// Follow-up messages, such as notifications for a subscription id the reply carries, only make sense to a page that received the reply.
	if (replyDelivered === true && afterReplyDelivered !== undefined) await runAfterReplyDelivered(afterReplyDelivered)
	return replyDelivered
}

// Runs outside replyToContentScriptMessage's error boundary, like block-driven subscription notifications: the request is already answered, so a failure here is only reported and never becomes a second reply.
export async function runAfterReplyDelivered(afterReplyDelivered: AfterReplyDelivered) {
	try {
		await afterReplyDelivered()
	} catch (error: unknown) {
		await reportUnexpectedError(error)
	}
}

type ContentScriptMessageReply = { readonly replyDelivered: boolean | undefined, readonly afterReplyDelivered: AfterReplyDelivered | undefined }
const replyDeliveredWithoutFollowUp = (replyDelivered: boolean | undefined): ContentScriptMessageReply => ({ replyDelivered, afterReplyDelivered: undefined })

// The first route plus the re-routes allowed when simulation mode keeps being enabled before the signer forward is posted.
const MAX_REQUEST_ROUTING_ATTEMPTS = 3

type RequestRouting =
	| { readonly kind: 'answeredAtAdmission', readonly reply: InterceptedRequestForward }
	| { readonly kind: 'resolved', readonly resolved: RPCReply, readonly afterReplyDelivered: AfterReplyDelivered | undefined }

// One routing decision on the given settings. A re-route repeats all of it because every step depends on the mode: the Safe signing state, Safe Apps admission and rpcContext, the simulation overlay, and the services handleRPCRequest selects.
async function routeRequest(simulationServicesOwner: SimulationServicesOwner, websiteTabConnections: WebsiteTabConnections, request: InterceptedRequest, website: Website, activeAddress: AddressBookEntry, settings: Settings, publishRpcConnectionStatus: PublishRpcConnectionStatus): Promise<RequestRouting> {
	const currentChainEntries = await getUserAddressBookEntriesForChainIdMorePreciseFirst(settings.activeRpcNetwork.chainId)
	const signerTabState = await getTabState(request.uniqueRequestIdentifier.requestSocket.tabId)
	const safeSigningMode = isActiveSigningGnosisSafe(activeAddress, settings.simulationMode, settings.activeSigningSafeAddress, settings.activeRpcNetwork.chainId, signerTabState.signerAccounts, currentChainEntries)
	let rpcContext: RpcRequestContext = { request }
	if (request.method === 'safe_apps_request') {
		const admission = await prepareGnosisSafeAppsRequest(simulationServicesOwner.getCurrent().ethereum, websiteTabConnections, request, website, activeAddress, settings, safeSigningMode)
		if (admission.kind === 'reply') return { kind: 'answeredAtAdmission', reply: admission.reply }
		rpcContext = admission.context
	}
	const selectedWalletAccount = getWalletSelectedAccount(signerTabState)
	// The request's active entry is captured before async handling begins. Recheck Safe ownership without rerouting the request if the popup selects another account meanwhile.
	const simulationOverlayEnabled = settings.simulationMode || safeSigningMode
	const walletSelectedSafeSigner = safeSigningMode ? selectedWalletAccount : undefined
	const { reply: resolved, afterReplyDelivered } = await handleRPCRequest(simulationServicesOwner, websiteTabConnections, request.uniqueRequestIdentifier.requestSocket, website, rpcContext, settings, activeAddress.address, publishRpcConnectionStatus, simulationOverlayEnabled, safeSigningMode, walletSelectedSafeSigner)
	return { kind: 'resolved', resolved, afterReplyDelivered }
}

// Website access itself does not change with the mode, but the mode selects the active address and access is granted per address. So a re-route keeps the earlier access decision only for the address that decision covered; any other address needs its own stored grant. Undefined means the website has no address to be routed on.
async function getActiveAddressForReroute(websiteTabConnections: WebsiteTabConnections, request: InterceptedRequest, website: Website, verifiedActiveAddress: AddressBookEntry, settings: Settings) {
	const activeAddress = await getActiveAddressForRequest(settings, websiteTabConnections, request.uniqueRequestIdentifier.requestSocket.tabId)
	if (activeAddress === undefined || activeAddress.address === verifiedActiveAddress.address) return activeAddress
	return getWebsiteAddressAccessApprovalState(settings.websiteAccess, website.websiteOrigin, activeAddress) === 'hasAccess' ? activeAddress : undefined
}

// Sends the request's only reply, turning handling failures into an error reply. Follow-up work is returned instead of run, so its failures cannot reach this catch and send a second reply.
async function replyToContentScriptMessage(simulationServicesOwner: SimulationServicesOwner, websiteTabConnections: WebsiteTabConnections, request: InterceptedRequest, website: Website, activeAddressInitiallyVerified: AddressBookEntry, publishRpcConnectionStatus: PublishRpcConnectionStatus): Promise<ContentScriptMessageReply> {
	try {
		const requestWithDefinedParams = getRequestWithDefinedParams(request)
		const refuseModeChange = () => replyDeliveredWithoutFollowUp(replyToInterceptedRequest(websiteTabConnections, { type: 'result', ...requestWithDefinedParams, ...ERROR_SIMULATION_MODE_ENABLED_AFTER_REQUEST }))
		for (let routingAttempt = 1; routingAttempt <= MAX_REQUEST_ROUTING_ATTEMPTS; routingAttempt++) {
			const simulationModeGuard = captureSimulationModeGuard()
			const settings = await requireSettingsWithReadableNetwork()
			const activeAddress = routingAttempt === 1 ? activeAddressInitiallyVerified : await getActiveAddressForReroute(websiteTabConnections, request, website, activeAddressInitiallyVerified, settings)
			if (activeAddress === undefined) return replyDeliveredWithoutFollowUp(refuseAccess(websiteTabConnections, request))
			const routing = await routeRequest(simulationServicesOwner, websiteTabConnections, request, website, activeAddress, settings, publishRpcConnectionStatus)
			if (routing.kind === 'answeredAtAdmission') return replyDeliveredWithoutFollowUp(replyToInterceptedRequest(websiteTabConnections, routing.reply))
			const { resolved, afterReplyDelivered } = routing
			if (resolved.type === 'forwardToSigner') {
				const forward = simulationModeGuard.postSignerForwardIfAllowed(() => replyToInterceptedRequest(websiteTabConnections, { ...requestWithDefinedParams, ...resolved }))
				if (forward.posted) return { replyDelivered: forward.result, afterReplyDelivered }
				if (!await simulationModeGuard.waitForPendingWrites()) return refuseModeChange()
				continue
			}
			// Permission persistence carries the owner through any follow-up access prompts.
			await persistApprovedAccountsForAccountRequest(
				simulationServicesOwner,
				websiteTabConnections,
				request,
				website,
				resolved,
				activeAddress.address,
			)
			replayProviderStateForAccountRequest(websiteTabConnections, request, resolved, activeAddress.address)
			if (resolved.type === 'result' && !('error' in resolved) && (resolved.method === 'eth_subscribe' || resolved.method === 'eth_newFilter' || resolved.method === 'eth_getFilterChanges')) {
				// The cursor or subscription and its successful reply are already committed. Delivery errors cannot change the RPC outcome.
				try {
					const replyDelivered = await attemptQueuedTerminalReplyDelivery(websiteTabConnections, { ...resolved, uniqueRequestIdentifier: request.uniqueRequestIdentifier })
					return { replyDelivered, afterReplyDelivered }
				} catch (error) {
					await reportUnexpectedError(error)
					return replyDeliveredWithoutFollowUp(false)
				}
			}
			return { replyDelivered: replyToInterceptedRequest(websiteTabConnections, { ...requestWithDefinedParams, ...resolved }), afterReplyDelivered }
		}
		return refuseModeChange()
	} catch (error: unknown) {
		if (isRpcConfigurationUnavailableError(error)) return replyDeliveredWithoutFollowUp(replyWithUnavailableRpcConfiguration(websiteTabConnections, request, error.message))
		if (isFailedToFetchError(error)) {
			return replyDeliveredWithoutFollowUp(replyToInterceptedRequest(websiteTabConnections, { type: 'result', ...getRequestWithDefinedParams(request), ...METAMASK_ERROR_NOT_CONNECTED_TO_CHAIN }))
		}
		if (error instanceof JsonRpcResponseError) {
			return replyDeliveredWithoutFollowUp(replyToInterceptedRequest(websiteTabConnections, { type: 'result', ...getRequestWithDefinedParams(request), ...error.serialize() }))
		}
		await reportUnexpectedError(error)
		return replyDeliveredWithoutFollowUp(replyToInterceptedRequest(websiteTabConnections, {
			type: 'result',
			...getRequestWithDefinedParams(request),
			error: {
				code: 123456,
				message: 'Unknown error'
			},
		}))
	}
}

export function refuseAccess(websiteTabConnections: WebsiteTabConnections, request: InterceptedRequest) {
	return replyToInterceptedRequest(websiteTabConnections, {
		type: 'result',
		...request,
		error: {
			code: METAMASK_ERROR_NOT_AUTHORIZED,
			message: 'The requested method and/or account has not been authorized by the user.'
		},
	})
}

async function gateKeepRequestBehindAccessDialog(simulationServicesOwner: SimulationServicesOwner, websiteTabConnections: WebsiteTabConnections, socket: WebsiteSocket, request: InterceptedRequest, website: Website, activeAddress: AddressBookEntry | undefined, settings: Settings, publishRpcConnectionStatus: PublishRpcConnectionStatus) {
	return await requestAccessFromUser(simulationServicesOwner, websiteTabConnections, socket, website, request, activeAddress, settings, activeAddress, publishRpcConnectionStatus)
}
