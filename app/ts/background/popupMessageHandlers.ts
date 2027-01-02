import { selectGnosisSafeStacksForExport } from './gnosisSafeStackHandlers.js'
import { consumeImportedSafeProposalReview, createImportedSafeProposalReview } from './importedSafeProposalReview.js'
import { isSamePendingRequestInstance } from '../utils/pendingRequestIdentity.js'
import { backgroundTaskSupervisor } from './backgroundTasks.js'
import { startPopupSimulationRefreshInBackground } from './popupSimulationRefreshQueue.js'
import { identifyAddressWith, lookUpMetadataOnChain } from './metadataUtils.js'
import { getReviewedResultId } from './reviewedResult.js'
import { type ConfirmTransactionSimulationRefresh, reserveConfirmTransactionSimulationRefresh, refreshConfirmTransactionSimulation } from './confirmTransactionSimulation.js'
import { activateAddressSelection, changeActiveAddressAndChain } from './activeSettings.js'
import { buildCurrentSimulationInput, getUpdatedSimulationStackSnapshot, getUpdatedSimulationState, withFailedTransactionPreviewUnlessCancelled } from './simulationUpdating.js'
import { requireSettingsWithReadableNetwork, setUseTabsInsteadOfPopup, setPage, getMakeCurrentAddressRich, setGnosisSafeAppsCompatibilityMode, getPage, setPreSimulationBlockTimeManipulation, getPreSimulationBlockTimeManipulation, getFixedAddressRichList, getWebsiteAccess, updateMakeCurrentAddressRich, updateFixedMakeMeRichList } from './settings.js'
import { updateUserAddressBookEntries, getUserAddressBookEntries, getUserAddressBookEntriesForChainIdMorePreciseFirst } from './addressBookStorage.js'
import { getRpcConnectionStatus } from './connectionStatusStorage.js'
import { getChainChangeConfirmationPromise, getFetchSimulationStackRequestPromise, getPendingAccessRequests } from './dialogRequestStorage.js'
import { addEnsLabelHash, addEnsNodeHash } from './ensStorage.js'
import { getLatestUnexpectedError } from './errorDiagnosticsStorage.js'
import { getPopupVisualisationForDisplay } from './popupVisualisationStorage.js'
import { getPendingTransactionsAndMessages, updatePendingTransactionOrMessageInstance, updateInterceptorTransactionStack, getInterceptorTransactionStack, updateTransactionState, getGnosisSafeTransactionStacks, getTransactionStateSnapshot, updateTransactionStateWithResult } from './requestStateStorage.js'
import { getTabState, setIdsOfOpenedTabs, getIdsOfOpenedTabs } from './tabStorage.js'
import { getPrimaryRpcForChain, getRpcList } from './rpcListStorage.js'
import { parseEvents, parseInputData } from '../simulation/parsing.js'
import type { ChangeActiveAddress, ModifyMakeMeRich, ChangePage, RemoveTransaction, RequestAccountsFromSigner, TransactionConfirmation, InterceptorAccess, ChangeInterceptorAccess, ChainChangeConfirmation, EnableSimulationMode, ChangeActiveChain, AddOrEditAddressBookEntry, GetAddressBookData, RemoveAddressBookEntry, InterceptorAccessRefresh, InterceptorAccessChangeAddress, Settings, ChangeSettings, UpdateHomePage, SimulateGovernanceContractExecution, ChangeAddOrModifyAddressWindowState, OpenWebPage, SetEnsNameForHash, ForceSetGasLimitForTransaction, ChangePreSimulationBlockTimeManipulation, SetTransactionOrMessageBlockTimeManipulator, FetchSimulationStackRequestConfirmation, ImportSimulationStack, PopupReadyAndListeningPage } from '../types/interceptor-messages.js'
import { formEthSendTransaction, formSendRawTransaction, prepareUnformedGnosisSafeProposalAgain, beginPendingTransactionResolution, runWithPendingConfirmationLock, updateConfirmTransactionView, setGasLimitForTransaction, toPopupPendingTransactionOrSignableMessage, publishConfirmTransactionDialogPendingTransactions, buildConfirmTransactionDialogState } from './windows/confirmTransaction.js'
import type { PendingTransactionGnosisSafeFlow, SimulatedPendingTransaction } from '../types/accessRequest.js'
import { askForSignerAccountsFromSignerIfNotAvailable, getAddressMetadataForAccess, isSignerAccountReplyTimeout, refreshSignerAccountsForTab, refreshSignerAccountsFromApprovedWebsitePorts, requestAddressChange, resolveInterceptorAccess, type SignerAccountRefreshOptions } from './windows/interceptorAccess.js'
import { resolveChainChange } from './windows/changeChain.js'
import { changeActiveRpc } from './walletSwitch.js'
import { reconcileCommittedAddressBookChange, startWebsiteAccessUiUpdateInBackground } from './accessManagement.js'
import { applyWebsiteAccessUpdate } from './applyWebsiteAccessUpdate.js'
import { withWebsiteAccessChanges } from './websiteAccessMutations.js'
import { getActiveOrFirstSignerAddress, getHtmlFile, sendPopupMessageToOpenWindows } from './backgroundUtils.js'
import { getActiveAddressForCurrentSignerState, sendCallbackToAllConfirmedSignerOwners, sendCallbackToConfirmedSignerOwner } from './signerStateOwnership.js'
import { findEntryWithSymbolOrName, getMetadataForAddressBookData } from './metadataSearch.js'
import { getActiveAddressEntryForChain, getActiveAddresses, identifyAddress, hasAddressBookDuplicate } from './metadataUtils.js'
import type { TabState, WebsiteTabConnections } from '../types/user-interface-types.js'
import type { ConfirmationRunId, ConfirmTransactionTransactionSingleVisualization } from '../types/accessRequest.js'
import type { EthereumClientService } from '../simulation/services/EthereumClientService.js'
import { authorizesExecutedCall, type CompleteVisualizedSimulation, InterceptorSimulationExport, type InterceptorStackOperation, InterceptorTransactionStack, type ModifyAddressWindowState, type WebsiteCreatedEthereumTransactionOrFailed, toSimulationStateInputMinimalData } from '../types/visualizer-types.js'
import { isJSON } from '../utils/json.js'
import { doAddressBookChainIdsMatch, type AddressBookEntry, type IncompleteAddressBookEntry } from '../types/addressBookTypes.js'
import { fetchAbiFromBlockExplorer, isValidAbi } from '../simulation/services/EtherScanAbiFetcher.js'
import { checksummedAddress, generate256BitRandomBigInt } from '../utils/bigint.js'
import { getIssueWithUserEnteredAddress, parseUserEnteredAddress } from '../utils/addressValidation.js'
import type { Website } from '../types/websiteAccessTypes.js'
import { makeSureInterceptorIsNotSleeping } from './sleeping.js'
import type { PublishRpcConnectionStatus } from './rpcSlowRequestTracking.js'
import { craftPersonalSignPopupMessage } from './windows/personalSign.js'
import { checkAndThrowRuntimeLastError, doesUniqueRequestIdentifiersMatch, silenceChromeUnCaughtPromise, updateTabIfExists, updateWindowIfExists } from '../utils/requests.js'
import { assertNever, modifyObject } from '../utils/typescript.js'
import type { VisualizedPersonalSignRequestGnosisSafeTx } from '../types/personal-message-definitions.js'
import type { TokenPriceService } from '../simulation/services/priceEstimator.js'
import { getCurrentSimulationInput, getMetadataForSimulation, prepareGnosisSafeExecutionsForRpc, simulateGnosisSafeMetaTransaction, simulateGovernanceContractExecution, updateSimulationMetadata, visualizeSimulatorState } from './simulationUpdating.js'
import { getErrorMessage, reportUnexpectedError, isExpectedInfrastructureError } from '../utils/errors.js'
import type { ImportSimulationStackReply, RequestAbiAndNameFromBlockExplorer, RequestIdentifyAddress, SetGnosisSafeSimulationSigner, UnexpectedErrorOccured } from '../types/interceptor-reply-messages.js'
import { getWebsiteCreatedEthereumTransactions } from '../simulation/services/SimulationModeEthereumClientService.js'
import { refreshPopupVisualisationForOpenConsumer, type OpenConsumerVisualisationDependencies, updatePopupVisualisationIfNeeded } from './popupVisualisationUpdater.js'
import { resolveFetchSimulationStackRequest } from './windows/fetchSimulationStack.js'
import { updateChainChangeViewWithPendingRequest } from './windows/changeChain.js'
import { updateWatchAssetViewWithPendingRequest } from './windows/watchAsset.js'
import { updateInterceptorAccessViewWithPendingRequests } from './windows/interceptorAccess.js'
import type { SimulationServicesOwner } from '../simulation/serviceLifecycle.js'
import { updateFetchSimulationStackRequestWithPendingRequest } from './windows/fetchSimulationStack.js'
import { estimateSerializedStateBytes, formatEstimatedBytes } from '../utils/largeStateStore.js'
import { POPUP_PERFORMANCE_MARKS, markPerformance } from '../utils/popupPerformance.js'
import { bumpPopupRefreshGeneration } from './popupRefreshGeneration.js'
import { updateRichListAddress } from '../utils/richList.js'
import { serializeSimulateExecutionReply } from '../types/simulateExecutionReply.js'
import { createGnosisSafeContractValidationFailure, getGnosisSafeContractSnapshot, validateGnosisSafeOwnerIsEoa } from '../gnosisSafe/gnosisSafeCore.js'
import { normalizeConsecutiveTimeManipulations } from '../utils/transactionStack.js'
import { getCreatedGnosisSafeProposal, getPendingTransactionGasPayment, getPendingTransactionRefresh, getGnosisSafePendingFlow } from '../gnosisSafe/gnosisSafePendingFlow.js'
import { admitImportedSimulationStack } from './importedSimulationStack.js'
import { getOperationsForStackExport } from '../utils/activeStackContext.js'
import { mergeImportedSafeProposals } from './importedSafeProposals.js'
import { type ActiveAddressSelection, assertActiveAddressSelectionAllowed, getActiveAddressSelection, getWalletSelectedAccount } from '../utils/activeAddressSelection.js'
export { importGnosisSafeStack, requestGnosisSafeStackExport, validateGnosisSafeTransactionStackForCurrentContract } from './gnosisSafeStackHandlers.js'
export { getLastKnownCurrentTabId } from './currentTab.js'
export { exportSettings, importSettings, importSettingsAndRefresh, setNewRpcList, settingsOpened } from './popupMessageHandlers/settings.js'
export { allowOrPreventAddressAccessForWebsite, blockOrAllowExternalRequests, disableInterceptor, removeWebsiteAccess, removeWebsiteAddressAccess, retrieveWebsiteAccess } from './popupMessageHandlers/websiteAccess.js'
import { getLastKnownCurrentTabId } from './currentTab.js'
import { getConfiguredSigningGnosisSafeForChain } from './signingAddressSelection.js'
import { setMetamaskCompatibilityMode } from './metamaskCompatibilityMode.js'

type TimestampedPopupVisualisation = {
	data: {
		simulationState: {
			simulationConductedTimestamp: Date
		}
	}
}

const getSimulationConductedTimestamp = (popupVisualisation: TimestampedPopupVisualisation) => popupVisualisation.data.simulationState.simulationConductedTimestamp

const formatCaughtErrorMessage = (error: unknown) => getErrorMessage(error) ?? 'Unknown error'

const importSimulationStackSuccess = (): ImportSimulationStackReply => ({ type: 'ImportSimulationStackReply', state: 'committed' })
const importSimulationStackFailure = (message: string): ImportSimulationStackReply => ({ type: 'ImportSimulationStackReply', state: 'error', message })

function isInterceptorDisabledForWebsite(settings: Settings, websiteOrigin: string | undefined) {
	if (websiteOrigin === undefined) return false
	return settings.websiteAccess.some((entry) => entry.website.websiteOrigin === websiteOrigin && entry.interceptorDisabled === true)
}

async function refreshSignerAccountsForTabIfNeeded(websiteTabConnections: WebsiteTabConnections, tabId: number | undefined, tabState: TabState, shouldRefreshSignerAccounts: boolean) {
	if (!shouldRefreshSignerAccounts || tabId === undefined) return tabState
	if (tabState.signerAccounts.length !== 0) return tabState
	if (tabState.signerName === 'NoSigner' || tabState.signerName === 'NoSignerDetected') return tabState

	const tabConnections = websiteTabConnections.get(tabId)
	if (tabConnections === undefined) return tabState
	const approvedConnection = Object.values(tabConnections.connections).find((connection) => connection.approved)
	if (approvedConnection === undefined) return tabState

	await askForSignerAccountsFromSignerIfNotAvailable(websiteTabConnections, approvedConnection.socket, false)
	return await getTabState(tabId)
}

async function getWalletSelectedAddressBookEntry(tabState: TabState, chainId: bigint) {
	const walletSelectedAccount = getWalletSelectedAccount(tabState)
	if (walletSelectedAccount === undefined) return undefined
	return (await getUserAddressBookEntriesForChainIdMorePreciseFirst(chainId)).find((entry) => entry.address === walletSelectedAccount)
}

type GnosisSafeSignerAccountRefresh = Awaited<ReturnType<typeof refreshSignerAccountsForTab>>

// Wallets such as Ambire queue every provider request, eth_accounts included, until the website's tab is visible, and the confirmation popup or tab usually hides it. Waiting longer only delays the click past the next block's re-simulation, so a Gnosis Safe confirmation waits briefly and then uses the accounts the wallet last reported.
const GNOSIS_SAFE_CONFIRMATION_ACCOUNT_REPLY_TIMEOUT_MS = 1_000

// An unanswered account request is not evidence of a different wallet selection: the wallet's accountsChanged events keep the last reported accounts current. Those accounts only choose the owner the signing request names; the returned owner signature is still verified against that owner before it is stored or forwarded.
export function getGnosisSafeSignerSelectionFromAccountRefresh(refreshResult: GnosisSafeSignerAccountRefresh) {
	if (refreshResult === undefined) return { selectedSigner: undefined, verificationError: 'The connected signer wallet is unavailable.' }
	const [walletSelectedAccount] = refreshResult.accounts
	if (refreshResult.error === undefined) return { selectedSigner: walletSelectedAccount, verificationError: undefined }
	if (isSignerAccountReplyTimeout(refreshResult.error) && walletSelectedAccount !== undefined) return { selectedSigner: walletSelectedAccount, verificationError: undefined }
	return { selectedSigner: undefined, verificationError: refreshResult.error.message }
}

export async function confirmDialog(simulationServicesOwner: SimulationServicesOwner, websiteTabConnections: WebsiteTabConnections, confirmation: TransactionConfirmation, signerAccountRefreshOptions: SignerAccountRefreshOptions = { passiveReplyTimeoutMs: GNOSIS_SAFE_CONFIRMATION_ACCOUNT_REPLY_TIMEOUT_MS }) {
	// Captured before the pending-request read and the Safe signer refresh below, so a simulation mode switch during either still refuses the signer forward.
	const resolvePreparedConfirmation = beginPendingTransactionResolution()
	const pending = confirmation.data.action === 'accept'
		? (await getPendingTransactionsAndMessages()).find((entry) =>
			doesUniqueRequestIdentifiersMatch(entry.uniqueRequestIdentifier, confirmation.data.uniqueRequestIdentifier)
		)
		: undefined
	const refreshedSafeSignerSelection = pending !== undefined && getGnosisSafePendingFlow(pending) !== undefined
		? await (async () => {
			const refreshResult = await refreshSignerAccountsForTab(
				websiteTabConnections,
				pending.uniqueRequestIdentifier.requestSocket.tabId,
				false,
				signerAccountRefreshOptions,
			)
			return getGnosisSafeSignerSelectionFromAccountRefresh(refreshResult)
		})()
		: undefined
	// Wallet account refresh may outlive an RPC switch; resolution starts with the installed pair.
	const { ethereum, tokenPriceService } = simulationServicesOwner.getCurrent()
	await resolvePreparedConfirmation(ethereum, tokenPriceService, websiteTabConnections, confirmation, refreshedSafeSignerSelection)
}

export async function confirmRequestAccess(simulationServicesOwner: SimulationServicesOwner, websiteTabConnections: WebsiteTabConnections, confirmation: InterceptorAccess, publishRpcConnectionStatus: PublishRpcConnectionStatus) {
	await resolveInterceptorAccess(simulationServicesOwner, websiteTabConnections, confirmation.data, publishRpcConnectionStatus)
}

export async function popupReadyAndListening(ethereum: EthereumClientService, websiteTabConnections: WebsiteTabConnections, page: PopupReadyAndListeningPage) {
	switch (page) {
		case 'watchAsset': {
			const request = await updateWatchAssetViewWithPendingRequest(websiteTabConnections)
			if (request === undefined) return undefined
			return {
				method: 'popup_readyAndListening' as const,
				data: {
					popupOrTabId: request.popupOrTabId,
					confirmTransactionBootstrap: undefined,
				},
			}
		}
		case 'changeChain': {
			const promise = await getChainChangeConfirmationPromise()
			if (promise === undefined) return undefined
			await updateChainChangeViewWithPendingRequest()
			return {
				method: 'popup_readyAndListening' as const,
				data: {
					popupOrTabId: promise.popupOrTabId,
					confirmTransactionBootstrap: undefined,
				},
			}
		}
		case 'confirmTransaction': {
			const currentBlockNumber = await ethereum.getBlockNumber(undefined)
			const rpcConnectionStatus = await getRpcConnectionStatus()
			const visualizedSimulatorState = await getPopupVisualisationForDisplay()
			// The request may be replaced during the lookups; bootstrap carries only the queue stored after them.
			const pendingTransactions = await getPendingTransactionsAndMessages()
			const firstPendingTransaction = pendingTransactions[0]
			if (firstPendingTransaction === undefined) return undefined
			return {
				method: 'popup_readyAndListening' as const,
				data: {
					popupOrTabId: firstPendingTransaction.popupOrTabId,
					confirmTransactionBootstrap: {
						pendingTransactionAndSignableMessages: pendingTransactions.map(toPopupPendingTransactionOrSignableMessage),
						currentBlockNumber,
						rpcConnectionStatus,
						visualizedSimulatorState,
					},
				},
			}
		}
		case 'interceptorAccess': {
			const pendingAccessRequests = await getPendingAccessRequests()
			const firstPendingAccessRequest = pendingAccessRequests[0]
			if (firstPendingAccessRequest === undefined) return undefined
			await updateInterceptorAccessViewWithPendingRequests()
			return {
				method: 'popup_readyAndListening' as const,
				data: {
					popupOrTabId: firstPendingAccessRequest.popupOrTabId,
					confirmTransactionBootstrap: undefined,
				},
			}
		}
		case 'fetchSimulationStack': {
			const promise = await getFetchSimulationStackRequestPromise()
			if (promise === undefined) return undefined
			await updateFetchSimulationStackRequestWithPendingRequest()
			return {
				method: 'popup_readyAndListening' as const,
				data: {
					popupOrTabId: promise.popupOrTabId,
					confirmTransactionBootstrap: undefined,
				},
			}
		}
		default:
			assertNever(page)
	}
}

async function getSignerAccount() {
	const tabId = await getLastKnownCurrentTabId()
	const signerAccounts = tabId === undefined ? undefined : (await getTabState(tabId)).signerAccounts
	return signerAccounts !== undefined && signerAccounts.length > 0 ? signerAccounts[0] : undefined
}

export async function changeActiveAddress(simulationServicesOwner: SimulationServicesOwner, websiteTabConnections: WebsiteTabConnections, addressChange: ChangeActiveAddress) {
	if (addressChange.data.activeAddress === 'signer') {
		await refreshSignerAccountsFromApprovedWebsitePorts(websiteTabConnections, false)
		sendCallbackToAllConfirmedSignerOwners(websiteTabConnections, { method: 'request_signer_chainId', result: [] })
	}
	const settings = await requireSettingsWithReadableNetwork()
	const signerAccount = await getSignerAccount()
	const activeAddresses = await getActiveAddresses()
	const signerAccounts = signerAccount === undefined ? [] : [signerAccount]
	const selection = getActiveAddressSelection(addressChange.data.activeAddress, activeAddresses, addressChange.data.simulationMode, settings.activeRpcNetwork.chainId, signerAccounts)
	if (selection === undefined) {
		if (!addressChange.data.simulationMode) {
			if (addressChange.data.activeAddress === 'signer') {
				await activateAddressSelection(simulationServicesOwner, websiteTabConnections, undefined, {
					simulationMode: false,
					signerAddress: undefined,
				})
				return { type: 'ChangeActiveAddressReply', ok: true } as const
			}
		}
		try {
			assertActiveAddressSelectionAllowed(addressChange.data.activeAddress, activeAddresses, addressChange.data.simulationMode, settings.activeRpcNetwork.chainId, signerAccounts)
		} catch (error) {
			return {
				type: 'ChangeActiveAddressReply',
				ok: false,
				message: error instanceof Error ? error.message : 'The selected address is not available.',
			} as const
		}
		return { type: 'ChangeActiveAddressReply', ok: false, message: 'The selected address is not available.' } as const
	}
	await activateAddressSelection(simulationServicesOwner, websiteTabConnections, selection, {
		simulationMode: addressChange.data.simulationMode,
		signerAddress: signerAccount,
	})
	return { type: 'ChangeActiveAddressReply', ok: true } as const
}

export async function modifyMakeMeRich(makeMeRichChange: ModifyMakeMeRich) {
	if (makeMeRichChange.data.address === 'CurrentAddress') {
		return await updateMakeCurrentAddressRich(() => makeMeRichChange.data.add)
	}
	const address = makeMeRichChange.data.address
	return await updateFixedMakeMeRichList((currentList) => updateRichListAddress(
		currentList,
		address,
		makeMeRichChange.data.add,
		(element) => element.address,
		() => ({
			address,
			makingRich: true,
			type: 'UserAdded' as const
		}),
	))
}

// These edits are already persisted. Access recovery still fails closed, but its failure must not suppress the address-book notification or leave a reply request unanswered.
async function refreshAccessAfterSavedAddressBookEdit(simulationServicesOwner: SimulationServicesOwner, websiteTabConnections: WebsiteTabConnections) {
	try {
		const accessUpdate = await reconcileCommittedAddressBookChange(websiteTabConnections)
		startWebsiteAccessUiUpdateInBackground(simulationServicesOwner, websiteTabConnections, accessUpdate, true)
		return undefined
	} catch (error) {
		await reportUnexpectedError(error, { source: 'address_book_access_reconciliation', code: 'saved_address_book_access_refresh_failed' })
		return getErrorMessage(error) ?? 'Website access could not be refreshed.'
	}
}

export async function removeAddressBookEntry(simulationServicesOwner: SimulationServicesOwner, websiteTabConnections: WebsiteTabConnections, scheduleAddressBookChanged: () => void, removeAddressBookEntry: RemoveAddressBookEntry) {
	await updateUserAddressBookEntries((previousContacts) => previousContacts.filter((contact) =>
		!(contact.address === removeAddressBookEntry.data.address
		&& (contact.chainId === removeAddressBookEntry.data.chainId || (contact.chainId === undefined && removeAddressBookEntry.data.chainId === 1n))))
	)
	if (removeAddressBookEntry.data.addressBookCategory === 'My Active Addresses' || removeAddressBookEntry.data.addressBookCategory === 'My Safes') {
		await refreshAccessAfterSavedAddressBookEdit(simulationServicesOwner, websiteTabConnections)
	}
	scheduleAddressBookChanged()
}

export async function addOrModifyAddressBookEntry(simulationServicesOwner: SimulationServicesOwner, websiteTabConnections: WebsiteTabConnections, scheduleAddressBookChanged: () => void, entry: AddOrEditAddressBookEntry) {
	const { ethereum } = simulationServicesOwner.getCurrent()
	try {
		let entryToStore: AddressBookEntry = entry.data
		if (entry.data.type === 'safe') {
			try {
				if (entry.data.chainId !== ethereum.getChainId()) {
					return {
						type: 'AddOrModifyAddressBookEntryReply' as const,
						ok: false as const,
						message: `Switch Interceptor to chain ${ entry.data.chainId.toString() } before validating this Gnosis Safe.`,
					}
				}
				const safeSimulationSignerAddress = entry.data.safeSimulationSignerAddress
				if (safeSimulationSignerAddress === undefined) {
					throw createGnosisSafeContractValidationFailure('Select a current Gnosis Safe owner for simulation.')
				}
				const { snapshot: { state: safeState } } = await validateGnosisSafeOwnerIsEoa(ethereum, entry.data.address, safeSimulationSignerAddress)
				entryToStore = {
					...entry.data,
					safeSimulationSignerAddress,
					safeSignerAddresses: [...safeState.owners],
					safeVersion: safeState.version,
				}
			} catch(error) {
				await reportUnexpectedError(error, {
					source: 'address_book_safe_validation',
					code: 'address_book_safe_validation_failed',
					displayMessage: 'Failed to validate the Gnosis Safe address.',
				})
				return {
					type: 'AddOrModifyAddressBookEntryReply' as const,
					ok: false as const,
					message: getErrorMessage(error) ?? 'Failed to validate Gnosis Safe address.',
				}
			}
		}
		await updateUserAddressBookEntries((previousContacts) => {
			if (previousContacts.find((previous) => previous.address === entryToStore.address && doAddressBookChainIdsMatch(previous.chainId, entryToStore.chainId)) ) {
				return previousContacts.map((previous) => previous.address === entryToStore.address && doAddressBookChainIdsMatch(previous.chainId, entryToStore.chainId) ? entryToStore : previous)
			}
			return previousContacts.concat([entryToStore])
		})
		// The entry is persisted, so open address-book views are notified even when the access refresh below fails and the save reports that failure.
		try {
			if (entryToStore.useAsActiveAddress) {
				const accessUpdate = await reconcileCommittedAddressBookChange(websiteTabConnections)
				startWebsiteAccessUiUpdateInBackground(simulationServicesOwner, websiteTabConnections, accessUpdate, true)
			}
		} finally {
			scheduleAddressBookChanged()
		}
		return { type: 'AddOrModifyAddressBookEntryReply' as const, ok: true as const }
	} catch(error) {
		if (!isExpectedInfrastructureError(error)) await reportUnexpectedError(error, {
			source: 'address_book_save',
			code: 'address_book_save_failed',
			displayMessage: 'Failed to save address-book entry.',
		})
		return {
			type: 'AddOrModifyAddressBookEntryReply' as const,
			ok: false as const,
			message: getErrorMessage(error) ?? 'Failed to save address-book entry.',
		}
	}
}

export async function setGnosisSafeSimulationSigner(
	simulationServicesOwner: SimulationServicesOwner,
	websiteTabConnections: WebsiteTabConnections,
	scheduleAddressBookChanged: () => void,
	request: SetGnosisSafeSimulationSigner,
) {
	const { ethereum } = simulationServicesOwner.getCurrent()
	if (request.data.chainId !== ethereum.getChainId()) {
		return {
			type: 'SetSafeSimulationSignerReply' as const,
			ok: false as const,
			message: `Switch Interceptor to chain ${ request.data.chainId.toString() } before changing the Gnosis Safe simulation signer.`,
		}
	}
	const safeEntry = (await getUserAddressBookEntries()).find((entry) =>
		entry.type === 'safe' && entry.address === request.data.safeAddress && entry.chainId === request.data.chainId
	)
	if (safeEntry?.type !== 'safe') {
		return { type: 'SetSafeSimulationSignerReply' as const, ok: false as const, message: 'The Gnosis Safe address-book entry no longer exists.' }
	}
	let validatedSafeState: Awaited<ReturnType<typeof validateGnosisSafeOwnerIsEoa>>['snapshot']['state']
	try {
		const snapshot = request.data.safeSimulationSignerAddress === undefined
			? await getGnosisSafeContractSnapshot(ethereum, safeEntry.address)
			: (await validateGnosisSafeOwnerIsEoa(ethereum, safeEntry.address, request.data.safeSimulationSignerAddress)).snapshot
		validatedSafeState = snapshot.state
	} catch(error) {
		await reportUnexpectedError(error, {
			source: 'safe_simulation_signer',
			code: 'safe_simulation_signer_validation_failed',
			displayMessage: request.data.safeSimulationSignerAddress === undefined
				? 'Failed to refresh the Gnosis Safe owners.'
				: 'Failed to validate the Gnosis Safe simulation signer.',
		})
		return {
			type: 'SetSafeSimulationSignerReply' as const,
			ok: false as const,
			message: getErrorMessage(error) ?? (request.data.safeSimulationSignerAddress === undefined
				? 'Failed to refresh the Gnosis Safe owners.'
				: 'The selected address is not a current wallet-signable Gnosis Safe owner.'),
		}
	}
	let updatedEntry: AddressBookEntry | undefined
	await updateUserAddressBookEntries((entries) => entries.map((entry) => {
		if (entry.type !== 'safe' || entry.address !== request.data.safeAddress || entry.chainId !== request.data.chainId) return entry
		const { safeSimulationSignerAddress: _previousSafeSimulationSignerAddress, ...entryWithoutSimulationSigner } = entry
		updatedEntry = {
			...entryWithoutSimulationSigner,
			...(request.data.safeSimulationSignerAddress === undefined ? {} : { safeSimulationSignerAddress: request.data.safeSimulationSignerAddress }),
			safeSignerAddresses: [...validatedSafeState.owners],
			safeVersion: validatedSafeState.version,
		}
		return updatedEntry
	}))
	if (updatedEntry === undefined) {
		return {
			type: 'SetSafeSimulationSignerReply' as const,
			ok: false as const,
			message: 'The Gnosis Safe address-book entry no longer exists.',
		}
	}
	const accessRefreshError = updatedEntry.useAsActiveAddress
		? await refreshAccessAfterSavedAddressBookEdit(simulationServicesOwner, websiteTabConnections)
		: undefined
	scheduleAddressBookChanged()
	if (accessRefreshError !== undefined) return {
		type: 'SetSafeSimulationSignerReply' as const,
		ok: false as const,
		message: `The Gnosis Safe simulation signer was saved, but website access could not be refreshed: ${ accessRefreshError }`,
	}
	return { type: 'SetSafeSimulationSignerReply' as const, ok: true as const }
}

export async function changeInterceptorAccess(simulationServicesOwner: SimulationServicesOwner, websiteTabConnections: WebsiteTabConnections, accessChange: ChangeInterceptorAccess) {
	await applyWebsiteAccessUpdate(simulationServicesOwner, websiteTabConnections, 'whenInjectionChanges', withWebsiteAccessChanges(accessChange.data))
	await sendPopupMessageToOpenWindows({ method: 'popup_interceptor_access_changed' })
}

export const changePage = async (page: ChangePage) => await setPage(page.data)

export async function requestAccountsFromSigner(websiteTabConnections: WebsiteTabConnections, params: RequestAccountsFromSigner) {
	if (params.data) {
		await refreshSignerAccountsFromApprovedWebsitePorts(websiteTabConnections, true)
		sendCallbackToAllConfirmedSignerOwners(websiteTabConnections, { method: 'request_signer_chainId', result: [] })
	}
}

export async function removeTransactionOrSignedMessage(ethereum: EthereumClientService, tokenPriceService: TokenPriceService, params: RemoveTransaction) {
	if (params.data.type === 'Transaction') {
		const currentStack = await getInterceptorTransactionStack()
		const transactionIdentifier = params.data.transactionIdentifier
		const safeOperation = currentStack.operations.find((operation): operation is Extract<InterceptorStackOperation, { type: 'Transaction' }> =>
			operation.type === 'Transaction'
			&& operation.preSimulationTransaction.transactionIdentifier === transactionIdentifier
		)
		const safeTransactionToRemove = safeOperation?.preSimulationTransaction.safeTransaction
		if (safeTransactionToRemove !== undefined) {
			await updateTransactionState((previousState) => {
				const identifiersToRemove = new Set<bigint>()
				const safeTransactionStacks = previousState.safeTransactionStacks.map((stack) => {
					const transactionIndex = stack.transactions.findIndex((transaction) => transaction.safeTxHash === safeTransactionToRemove.safeTxHash)
					if (transactionIndex === -1) return stack
					for (const transaction of stack.transactions.slice(transactionIndex)) identifiersToRemove.add(transaction.transactionIdentifier)
					return { ...stack, transactions: stack.transactions.slice(0, transactionIndex) }
				}).filter((stack) => stack.transactions.length > 0)
				return {
					safeTransactionStacks,
					interceptorTransactionStack: {
						operations: normalizeConsecutiveTimeManipulations(previousState.interceptorTransactionStack.operations.filter((operation) =>
							operation.type !== 'Transaction' || !identifiersToRemove.has(operation.preSimulationTransaction.transactionIdentifier)
						)),
					},
				}
			})
			await startPopupSimulationRefreshInBackground({ ethereum, tokenPriceService, invalidateOldState: true })
			return
		}
	}
	await updateInterceptorTransactionStack((prevStack: InterceptorTransactionStack) => {
		switch (params.data.type) {
			case 'Transaction': {
				const transactionIdentifier = params.data.transactionIdentifier
				const transactionToBeRemoved = prevStack.operations.find((transaction): transaction is Extract<InterceptorStackOperation, { type: 'Transaction' }> => transaction.type === 'Transaction' && transaction.preSimulationTransaction.transactionIdentifier === transactionIdentifier)
				if (transactionToBeRemoved === undefined) return prevStack
				const removedTransaction = transactionToBeRemoved.preSimulationTransaction
				const shouldShiftNonceAfterRemoval = (transaction: typeof removedTransaction) => {
					return transactionWasFound
						&& transaction.originalRequestParameters.method === 'eth_sendTransaction'
						&& transaction.signedTransaction.from === removedTransaction.signedTransaction.from
						&& transaction.signedTransaction.nonce > removedTransaction.signedTransaction.nonce
						// A Gnosis Safe execution raises no account nonce of the Safe, and its own nonce field is a sequence that stays unique only if it is never renumbered (getSimulatedSafeCallNonce).
						&& !authorizesExecutedCall(removedTransaction)
						&& !authorizesExecutedCall(transaction)
				}

				const newOperations: InterceptorStackOperation[] = []
				let transactionWasFound = false
				for (const operation of prevStack.operations) {
					if (operation.type === 'Transaction' && transactionIdentifier === operation.preSimulationTransaction.transactionIdentifier) {
						transactionWasFound = true
						continue
					}
					if (operation.type === 'Transaction') {
						const transaction = operation.preSimulationTransaction
						const shouldUpdateNonce = shouldShiftNonceAfterRemoval(transaction)
						const newTransaction = shouldUpdateNonce ? modifyObject(transaction.signedTransaction, { nonce: transaction.signedTransaction.nonce - 1n }) : transaction.signedTransaction
						newOperations.push({ type: operation.type, preSimulationTransaction: modifyObject(transaction, { signedTransaction: newTransaction }) })
						continue
					}
					newOperations.push(operation)
				}
				return { operations: normalizeConsecutiveTimeManipulations(newOperations) }
			}
			case 'Message': {
				const messageIdentifier = params.data.messageIdentifier
				return {
					operations: normalizeConsecutiveTimeManipulations(prevStack.operations)
						.filter((operation) => !(operation.type === 'Message' && messageIdentifier === operation.signedMessageTransaction.messageIdentifier))
				}
			}
			default: assertNever(params.data)
		}
	})

	await startPopupSimulationRefreshInBackground({ ethereum, tokenPriceService, invalidateOldState: true })
}

type ConfirmTransactionMetadataDependencies = {
	readonly visualisation?: OpenConsumerVisualisationDependencies
	readonly visualize?: typeof visualizeSimulatorState
}

// No two runs share an id, across background restarts too, so equal ids mean the same run, whatever names or timestamps a metadata refresh stored on it since. See "Confirmation dialog staleness" in docs/popup-simulation-refresh.md.
const isSameConfirmationRun = (first: ConfirmationRunId, second: ConfirmationRunId) => first.lifetime === second.lifetime && first.sequence === second.sequence

// Counts started confirmation metadata refreshes, so only the latest started one stores and sends its lookups; see refreshPopupConfirmTransactionMetadata and "Confirmation dialog staleness" in docs/popup-simulation-refresh.md.
let latestConfirmationMetadataRefresh = 0

export async function refreshPopupConfirmTransactionMetadata(ethereum: EthereumClientService, tokenPriceService: TokenPriceService, requestAbortController: AbortController | undefined, dependencies: ConfirmTransactionMetadataDependencies = {}) {
	latestConfirmationMetadataRefresh += 1
	const thisConfirmationMetadataRefresh = latestConfirmationMetadataRefresh
	const [first] = await getPendingTransactionsAndMessages()
	if (first === undefined) return
	// Signing confirmations are independent of the simulation-mode stack, so the request's own mode decides. Safe proposals carry their own isolated optimistic simulation in the pending transaction payload.
	const dialogStatePromise = silenceChromeUnCaughtPromise(buildConfirmTransactionDialogState(ethereum, {
		simulationMode: first.simulationMode,
		getVisualisation: async () => await refreshPopupVisualisationForOpenConsumer(ethereum, tokenPriceService, dependencies.visualisation),
		blockNumberSource: { kind: 'fetch', abortController: requestAbortController },
	}))
	switch (first.type) {
		case 'SignableMessage': {
			const visualizedPersonalSignRequestPromise = craftPersonalSignPopupMessage(identifyAddressWith(ethereum, requestAbortController), first.signedMessageTransaction, ethereum.getRpcEntry())
			silenceChromeUnCaughtPromise(visualizedPersonalSignRequestPromise)
			const visualizedPersonalSignRequest = await visualizedPersonalSignRequestPromise
			// Persisting the refreshed visualization means the popup only shows content the background will match an accept against. A message still being crafted is left to its creation flow.
			await updatePendingTransactionOrMessageInstance(first, (current) => {
				if (current.type !== 'SignableMessage' || current.transactionOrMessageCreationStatus !== 'Simulated') return current
				if (thisConfirmationMetadataRefresh !== latestConfirmationMetadataRefresh || getReviewedResultId(current) !== getReviewedResultId(first)) return current
				return { ...current, visualizedPersonalSignRequest }
			})
			const dialog = await dialogStatePromise
			// The request can be resolved during the awaits above; the popup needs a non-empty queue, and it closes by itself once the queue is empty.
			const pendingTransactionAndSignableMessages = await getPendingTransactionsAndMessages()
			if (thisConfirmationMetadataRefresh !== latestConfirmationMetadataRefresh) return
			const [currentFirst] = pendingTransactionAndSignableMessages
			if (currentFirst === undefined || !isSamePendingRequestInstance(currentFirst, first)) return
			await publishConfirmTransactionDialogPendingTransactions(pendingTransactionAndSignableMessages, dialog)
			return
		}
		case 'Transaction': {
			if (first.transactionOrMessageCreationStatus !== 'Simulated' && first.transactionOrMessageCreationStatus !== 'FailedToSimulate') return
			const popupVisualisation = first.popupVisualisation
			try {
				const refreshedPopupVisualisation: ConfirmTransactionTransactionSingleVisualization | undefined = popupVisualisation.statusCode === 'failed' || popupVisualisation.data.transactionToSimulate.success === false
					? await withFailedTransactionPreviewUnlessCancelled(ethereum, requestAbortController, first.transactionToSimulate, popupVisualisation)
					: {
						statusCode: 'success',
						data: modifyObject(popupVisualisation.data, { ...await (dependencies.visualize ?? visualizeSimulatorState)(popupVisualisation.data.simulationState, ethereum, tokenPriceService, requestAbortController) })
					}
				if (refreshedPopupVisualisation === undefined) return
				await updatePendingTransactionOrMessageInstance(first, (current) => {
					if (current.type !== 'Transaction' || (current.transactionOrMessageCreationStatus !== 'Simulated' && current.transactionOrMessageCreationStatus !== 'FailedToSimulate')) return current
					// A simulation run stored during the metadata lookups has another id even within the same second or after a background restart, so the metadata of the older run must not replace it. See "Confirmation dialog staleness" in docs/popup-simulation-refresh.md.
					if (!isSameConfirmationRun(current.popupVisualisation.data.confirmationRunId, popupVisualisation.data.confirmationRunId)) return current
					// Overlapping metadata refreshes, such as after two address-book changes, share the run and its id, so the run id alone would let an older refresh that finishes last store names from the older address book. See "Confirmation dialog staleness" in docs/popup-simulation-refresh.md.
					if (thisConfirmationMetadataRefresh !== latestConfirmationMetadataRefresh) return current
					return modifyObject(current, { popupVisualisation: refreshedPopupVisualisation })
				})
				const dialog = await dialogStatePromise
				// Read after every await, so the dialog is sent the pending requests as stored now. A newer metadata refresh that started meanwhile sends its own update, which this older one must not follow. See "Confirmation dialog staleness" in docs/popup-simulation-refresh.md.
				const pendingTransactionAndSignableMessages = await getPendingTransactionsAndMessages()
				if (thisConfirmationMetadataRefresh !== latestConfirmationMetadataRefresh) return
				await publishConfirmTransactionDialogPendingTransactions(pendingTransactionAndSignableMessages, dialog)
				return
			} catch(error: unknown) {
				if (isExpectedInfrastructureError(error)) return
				throw error
			}
		}
		default: assertNever(first)
	}
}

// Forms a pending transaction's request again with the fee mode of its flow.
async function formPendingTransactionAgain(ethereum: EthereumClientService, pending: SimulatedPendingTransaction) {
	if (pending.originalRequestParameters.method === 'eth_sendTransaction') return await formEthSendTransaction(
		ethereum,
		undefined,
		pending.activeAddress,
		pending.transactionToSimulate.website,
		pending.originalRequestParameters,
		pending.created,
		pending.transactionIdentifier,
		pending.simulationMode,
		getPendingTransactionGasPayment(pending),
	)
	return await formSendRawTransaction(ethereum, pending.originalRequestParameters, pending.transactionToSimulate.website, pending.created, pending.transactionIdentifier)
}

export async function refreshPopupConfirmTransactionSimulation(ethereum: EthereumClientService, tokenPriceService: TokenPriceService) {
	const simulationRefresh = reserveConfirmTransactionSimulationRefresh()
	const [firstTxn] = await getPendingTransactionsAndMessages()
	if (firstTxn === undefined || firstTxn.type !== 'Transaction' || (firstTxn.transactionOrMessageCreationStatus !== 'Simulated' && firstTxn.transactionOrMessageCreationStatus !== 'FailedToSimulate')) return
	if (!simulationRefresh.claim()) return
	const refresh = getPendingTransactionRefresh(firstTxn)
	switch (refresh.kind) {
		case 'keepFailure': return
		case 'prepareSafeProposal': return await runWithPendingConfirmationLock(async () => {
			const prepared = await prepareUnformedGnosisSafeProposalAgain(ethereum, firstTxn, refresh.safeRequestContext)
			if (prepared === undefined) return
			await simulateAndStoreRefreshedTransaction(ethereum, tokenPriceService, firstTxn, prepared.transactionToSimulate, prepared.preparedSafeProposal, simulationRefresh)
		})
		case 'formTransaction': return await simulateAndStoreRefreshedTransaction(ethereum, tokenPriceService, firstTxn, await formPendingTransactionAgain(ethereum, firstTxn), undefined, simulationRefresh)
		default: return assertNever(refresh)
	}
}

// Simulates the transaction a refresh formed and stores it in the pending transaction it was formed from, with the flow and approval status of a Gnosis Safe proposal the refresh prepared again.
async function simulateAndStoreRefreshedTransaction(
	ethereum: EthereumClientService,
	tokenPriceService: TokenPriceService,
	pending: SimulatedPendingTransaction,
	transactionToSimulate: WebsiteCreatedEthereumTransactionOrFailed,
	preparedSafeProposal: { readonly safeFlow: PendingTransactionGnosisSafeFlow, readonly approvalStatus: SimulatedPendingTransaction['approvalStatus'] } | undefined,
	simulationRefresh: ConfirmTransactionSimulationRefresh,
) {
	// Forming the transaction can yield to a newer refresh, such as one for a later gas edit, which this one must not cancel.
	if (!simulationRefresh.isCurrent()) return
	const refreshMessage = await refreshConfirmTransactionSimulation(
		ethereum,
		tokenPriceService,
		pending.activeAddress,
		pending.simulationMode,
		pending.uniqueRequestIdentifier,
		transactionToSimulate,
		getCreatedGnosisSafeProposal(preparedSafeProposal?.safeFlow ?? pending.safeFlow),
		simulationRefresh,
	)
	if (refreshMessage === undefined) return
	await updatePendingTransactionOrMessageInstance(pending, (transactionOrMessage) => {
		if (!simulationRefresh.isCurrent()) return transactionOrMessage
		switch (transactionOrMessage.type) {
			case 'SignableMessage': throw new Error('Tried to refresh simulation of a message')
			case 'Transaction': {
				if (transactionOrMessage.transactionOrMessageCreationStatus !== 'Simulated' && transactionOrMessage.transactionOrMessageCreationStatus !== 'FailedToSimulate') return transactionOrMessage
				// A later gas edit must not be overwritten by the earlier refresh.
				if (transactionOrMessage.originalRequestParameters.method === 'eth_sendTransaction' && pending.originalRequestParameters.method === 'eth_sendTransaction' && transactionOrMessage.originalRequestParameters.params[0].gas !== pending.originalRequestParameters.params[0].gas) return transactionOrMessage
				// Keeps a simulation that ran later than this refresh's; see "Confirmation dialog staleness" in docs/popup-simulation-refresh.md.
				const currentTimestamp = getSimulationConductedTimestamp(transactionOrMessage.popupVisualisation)
				const nextTimestamp = getSimulationConductedTimestamp(refreshMessage)
				if (currentTimestamp !== undefined && nextTimestamp !== undefined && nextTimestamp.getTime() < currentTimestamp.getTime()) return transactionOrMessage
				// The proposal prepared again replaces only the unformed proposal it was prepared from.
				if (preparedSafeProposal !== undefined && getPendingTransactionRefresh(transactionOrMessage).kind !== 'prepareSafeProposal') return transactionOrMessage
				if (transactionToSimulate.success) {
					return {
						...transactionOrMessage,
						...preparedSafeProposal,
						transactionToSimulate,
						popupVisualisation: refreshMessage,
						transactionOrMessageCreationStatus: 'Simulated' as const,
					}
				}
				return {
					...transactionOrMessage,
					...preparedSafeProposal,
					transactionToSimulate,
					popupVisualisation: refreshMessage,
					transactionOrMessageCreationStatus: 'FailedToSimulate' as const,
				}
			}
			default: assertNever(transactionOrMessage)
		}
	})
	await updateConfirmTransactionView(ethereum, tokenPriceService, true)
}

export async function popupChangeActiveRpc(simulationServicesOwner: SimulationServicesOwner, websiteTabConnections: WebsiteTabConnections, params: ChangeActiveChain) {
	const result = await changeActiveRpc(simulationServicesOwner, websiteTabConnections, params.data, { source: 'popup', signerTabId: await getLastKnownCurrentTabId() })
	if (result.error !== undefined) return { type: 'PopupSettingsChangeReply', ok: false, message: result.error.message } as const
	return { type: 'PopupSettingsChangeReply', ok: true } as const
}

export async function changeChainDialog(simulationServicesOwner: SimulationServicesOwner, websiteTabConnections: WebsiteTabConnections, chainChange: ChainChangeConfirmation) {
	await resolveChainChange(simulationServicesOwner, websiteTabConnections, chainChange)
}

export async function enableSimulationMode(
	simulationServicesOwner: SimulationServicesOwner,
	websiteTabConnections: WebsiteTabConnections,
	params: EnableSimulationMode,
	signerAccountRefreshOptions: SignerAccountRefreshOptions = {},
) {
	const settings = await requireSettingsWithReadableNetwork()
	if (settings.simulationMode === params.data) return
	// if we are on unsupported chain, force change to a supported one
	if (settings.useSignersAddressAsActiveAddress || params.data === false) {
		const tabId = await getLastKnownCurrentTabId()
		if (tabId !== undefined) await refreshSignerAccountsForTab(websiteTabConnections, tabId, false, signerAccountRefreshOptions)
		if (tabId !== undefined) sendCallbackToConfirmedSignerOwner(websiteTabConnections, tabId, { method: 'request_signer_chainId', result: [] })
		const chainToSwitch = tabId === undefined ? undefined : (await getTabState(tabId)).signerChain
		const networkToSwitch = chainToSwitch === undefined ? (await getRpcList())[0] : await getPrimaryRpcForChain(chainToSwitch)
		const signerAccount = await getSignerAccount()
		if (!params.data) {
			const targetChainId = networkToSwitch?.chainId ?? settings.activeRpcNetwork.chainId
			const activeChainEntries = await getUserAddressBookEntriesForChainIdMorePreciseFirst(targetChainId)
			const configuredSigningSafe = await getConfiguredSigningGnosisSafeForChain(
				settings.activeSigningSafeAddress,
				targetChainId,
				signerAccount === undefined ? [] : [signerAccount],
			)
			const signingSelection: ActiveAddressSelection | undefined = configuredSigningSafe === undefined
				? signerAccount === undefined ? undefined : getActiveAddressSelection('signer', activeChainEntries, false, targetChainId, [signerAccount])
				: { type: 'addressBookEntry', entry: configuredSigningSafe }
			await activateAddressSelection(simulationServicesOwner, websiteTabConnections, signingSelection, {
				simulationMode: false,
				signerAddress: signerAccount,
				...(chainToSwitch === undefined || networkToSwitch === undefined ? {} : { rpcNetwork: networkToSwitch }),
			})
			return
		}
		await changeActiveAddressAndChain(simulationServicesOwner, websiteTabConnections, {
			simulationMode: params.data,
			activeAddress: signerAccount,
			...chainToSwitch === undefined ? {} : { rpcNetwork: networkToSwitch },
		})
	} else {
		const selectedNetworkToSwitch = settings.activeRpcNetwork.httpsRpc !== undefined ? settings.activeRpcNetwork : (await getRpcList())[0]
		await changeActiveAddressAndChain(simulationServicesOwner, websiteTabConnections, {
			simulationMode: params.data,
			...settings.activeRpcNetwork === selectedNetworkToSwitch ? {} : { rpcNetwork: selectedNetworkToSwitch }
		})
	}
}

export async function getAddressBookData(parsed: GetAddressBookData) {
	const data = await getMetadataForAddressBookData(parsed.data)
	await sendPopupMessageToOpenWindows({
		method: 'popup_getAddressBookDataReply',
		data: {
			data: parsed.data,
			entries: data.entries,
			maxDataLength: data.maxDataLength,
		}
	})
}

type ExtensionTabName = 'settingsView' | 'addressBook' | 'websiteAccess' | 'simulationStack'

type ExistingTabUpdate = {
	active: true
	highlighted: true
	url?: string
}

function getExistingTabUpdate(tabName: ExtensionTabName, targetUrl: string, resolvedTargetUrl: URL, currentTabUrl: string | undefined, targetHash: string): ExistingTabUpdate {
	const url = getExistingTabUrlUpdate(tabName, targetUrl, resolvedTargetUrl, currentTabUrl, targetHash)
	if (url === undefined) return { active: true, highlighted: true }
	return { active: true, highlighted: true, url }
}

function getExistingTabUrlUpdate(tabName: ExtensionTabName, targetUrl: string, resolvedTargetUrl: URL, currentTabUrl: string | undefined, targetHash: string) {
	if (targetHash.length !== 0) return targetUrl
	if (tabName !== 'simulationStack') return undefined
	if (currentTabUrl === undefined) return undefined
	return shouldClearSimulationStackHash(currentTabUrl, targetUrl, resolvedTargetUrl) ? targetUrl : undefined
}

function shouldClearSimulationStackHash(currentTabUrl: string, targetUrl: string, resolvedTargetUrl: URL) {
	try {
		const currentUrl = new URL(currentTabUrl, browser.runtime.getURL('/'))
		return currentUrl.pathname !== resolvedTargetUrl.pathname || currentUrl.hash !== ''
	} catch {
		return currentTabUrl !== targetUrl
	}
}

export const openNewTab = async (tabName: ExtensionTabName, targetHash = '') => {
	const targetUrl = `${ getHtmlFile(tabName) }${ targetHash }`
	const resolvedTargetUrl = new URL(targetUrl, browser.runtime.getURL('/'))
	const openInNewTab = async () => {
		const tab = await browser.tabs.create({ url: targetUrl })
		if (tab.id !== undefined) await setIdsOfOpenedTabs({ [tabName]: tab.id })
	}

	const tabId = (await getIdsOfOpenedTabs())[tabName]
	if (tabId === undefined) return await openInNewTab()
	const allTabs = await browser.tabs.query({})
	const addressBookTab = allTabs.find((tab) => tab.id === tabId)

	if (addressBookTab?.id === undefined) return await openInNewTab()
	const tab = await updateTabIfExists(addressBookTab.id, getExistingTabUpdate(tabName, targetUrl, resolvedTargetUrl, addressBookTab.url, targetHash))
	if (tab === undefined) return await openInNewTab()
	if (tab?.windowId !== undefined) await updateWindowIfExists(tab.windowId, { focused: true })
}

export async function requestNewHomeData(
	ethereum: EthereumClientService,
	websiteTabConnections: WebsiteTabConnections,
	shouldRefreshSignerAccounts: boolean,
	includeWebsiteAccessAddressMetadata: boolean,
	requestAbortController: AbortController | undefined,
	popupRefreshGeneration: number,
) {
	const newPopupRefreshGeneration = popupRefreshGeneration
	const updatedPage = await buildHomePageUpdate(ethereum, websiteTabConnections, {
		requestAbortController,
		richDataSource: 'cached',
		shouldRefreshSignerAccounts,
		includeWebsiteAccessAddressMetadata,
		popupRefreshGeneration: newPopupRefreshGeneration,
	})
	await sendPopupMessageToOpenWindows(updatedPage)
}

export async function requestHomePageBootstrap(websiteTabConnections: WebsiteTabConnections, popupRefreshGeneration: number) {
	const settingsPromise = silenceChromeUnCaughtPromise(requireSettingsWithReadableNetwork())
	const rpcEntriesPromise = silenceChromeUnCaughtPromise(getRpcList())
	const activeAddressesPromise = silenceChromeUnCaughtPromise(getActiveAddresses())
	const safeTransactionStacksPromise = silenceChromeUnCaughtPromise(getGnosisSafeTransactionStacks())
	const tabId = await getLastKnownCurrentTabId()
	const tabStatePromise = silenceChromeUnCaughtPromise(tabId === undefined ? getTabState(-1) : getTabState(tabId))
	const settings = await settingsPromise
	const tabState = await tabStatePromise
	const activeSigningAddress = tabId === undefined ? undefined : (await getActiveAddressForCurrentPopupSignerState(settings, websiteTabConnections, tabId))?.address
	const walletSelectedAddressBookEntry = await getWalletSelectedAddressBookEntry(tabState, settings.activeRpcNetwork.chainId)
	const interceptorDisabled = isInterceptorDisabledForWebsite(settings, tabState.website?.websiteOrigin)
	await sendPopupMessageToOpenWindows({
		method: 'popup_homePageBootstrap',
		popupRefreshGeneration,
		data: {
			activeAddresses: await activeAddressesPromise,
			hasSafeTransactionsToExport: (await safeTransactionStacksPromise).some((stack) =>
				stack.chainId === settings.activeRpcNetwork.chainId && stack.transactions.length > 0
			),
			walletSelectedAddressBookEntry,
			tabState,
			settings,
			activeSigningAddressInThisTab: activeSigningAddress,
			tabId,
			rpcEntries: await rpcEntriesPromise,
			interceptorDisabled,
		},
	})
}

export async function refreshHomeData(
	ethereum: EthereumClientService,
	tokenPriceService: TokenPriceService,
	websiteTabConnections: WebsiteTabConnections,
	shouldRefreshSignerAccounts: boolean,
	popupRefreshGeneration: number,
	publishRpcConnectionStatus: PublishRpcConnectionStatus,
	refreshSimulation = true,
	requestAbortController: AbortController | undefined = undefined,
) {
	const newPopupRefreshGeneration = popupRefreshGeneration
	markPerformance(POPUP_PERFORMANCE_MARKS.backgroundRefreshStart)
	try {
		const currentSettings = await requireSettingsWithReadableNetwork()
		if (currentSettings.simulationMode) await updateSimulationMetadata(ethereum, requestAbortController)
		if (refreshSimulation) await updatePopupVisualisationIfNeeded(ethereum, tokenPriceService, { skipIfUnchanged: true })
		const settings = await requireSettingsWithReadableNetwork()
		if (settings.activeRpcNetwork.httpsRpc !== undefined) await makeSureInterceptorIsNotSleeping(ethereum, publishRpcConnectionStatus)
		const updatedPage = await buildHomePageUpdate(ethereum, websiteTabConnections, {
			requestAbortController,
			richDataSource: 'fresh',
			shouldRefreshSignerAccounts,
			includeWebsiteAccessAddressMetadata: true,
			popupRefreshGeneration: newPopupRefreshGeneration,
		})
		await sendPopupMessageToOpenWindows(updatedPage)
	} finally {
		markPerformance(POPUP_PERFORMANCE_MARKS.backgroundRefreshEnd)
	}
}

export async function interceptorAccessChangeAddressOrRefresh(websiteTabConnections: WebsiteTabConnections, params: InterceptorAccessChangeAddress | InterceptorAccessRefresh) {
	await requestAddressChange(websiteTabConnections, params)
}

export async function changeSettings(simulationServicesOwner: SimulationServicesOwner, websiteTabConnections: WebsiteTabConnections, parsedRequest: ChangeSettings, requestAbortController: AbortController | undefined) {
	if (parsedRequest.data.useTabsInsteadOfPopup !== undefined) await setUseTabsInsteadOfPopup(parsedRequest.data.useTabsInsteadOfPopup)
	if (parsedRequest.data.metamaskCompatibilityMode !== undefined) await setMetamaskCompatibilityMode(websiteTabConnections, parsedRequest.data.metamaskCompatibilityMode)
	if (parsedRequest.data.safeAppsCompatibilityMode !== undefined) {
		await setGnosisSafeAppsCompatibilityMode(parsedRequest.data.safeAppsCompatibilityMode)
	}
	return await requestNewHomeData(simulationServicesOwner.getCurrent().ethereum, websiteTabConnections, false, true, requestAbortController, bumpPopupRefreshGeneration())
}

export async function simulateGovernanceContractExecutionOnPass(ethereum: EthereumClientService, tokenPriceService: TokenPriceService, request: SimulateGovernanceContractExecution) {
	const pendingTransactions = await getPendingTransactionsAndMessages()
	const transaction = pendingTransactions.find((tx) => tx.type === 'Transaction' && tx.transactionIdentifier === request.data.transactionIdentifier)
	if (transaction === undefined || transaction.type !== 'Transaction') throw new Error(`Could not find transactionIdentifier: ${ request.data.transactionIdentifier }`)
	const governanceContractExecutionVisualisation = await simulateGovernanceContractExecution(transaction, ethereum, tokenPriceService)
	const reply = {
		method: 'popup_simulateExecutionReply' as const,
		data: { ...governanceContractExecutionVisualisation, transactionOrMessageIdentifier: request.data.transactionIdentifier }
	}
	await sendPopupMessageToOpenWindows(serializeSimulateExecutionReply(reply))
	return reply
}

export async function simulateGnosisSafeTransactionOnPass(ethereum: EthereumClientService, tokenPriceService: TokenPriceService, gnosisSafeMessage: VisualizedPersonalSignRequestGnosisSafeTx) {
	const gnosisTransactionExecutionVisualisation = await simulateGnosisSafeMetaTransaction(gnosisSafeMessage, await getCurrentSimulationInput(), ethereum, tokenPriceService)
	const reply = {
		method: 'popup_simulateExecutionReply' as const,
		data: { ...gnosisTransactionExecutionVisualisation, transactionOrMessageIdentifier: gnosisSafeMessage.messageIdentifier }
	}
	await sendPopupMessageToOpenWindows(serializeSimulateExecutionReply(reply))
	return reply
}

const getErrorIfAnyWithIncompleteAddressBookEntry = async (ethereum: EthereumClientService, incompleteAddressBookEntry: IncompleteAddressBookEntry) => {
	// check for duplicates
	const duplicateEntry = await findEntryWithSymbolOrName(incompleteAddressBookEntry.symbol, incompleteAddressBookEntry.name, incompleteAddressBookEntry.chainId)
	if (duplicateEntry !== undefined && duplicateEntry.address !== parseUserEnteredAddress(incompleteAddressBookEntry.address, incompleteAddressBookEntry.chainId)) {
		return `There already exists ${ duplicateEntry.type } with ${ 'symbol' in duplicateEntry ? `the symbol "${ duplicateEntry.symbol }" and` : '' } the name "${ duplicateEntry.name }".`
	}

	// check that address is valid
	if (incompleteAddressBookEntry.address !== undefined) {
		const address = parseUserEnteredAddress(incompleteAddressBookEntry.address, incompleteAddressBookEntry.chainId)
		if (address !== undefined && incompleteAddressBookEntry.addingAddress) {
			if (await hasAddressBookDuplicate(address, ethereum.getRpcEntry())) {
				return 'The address already exists. Edit the existing record instead trying to add it again.'
			}
		}
		const issue = getIssueWithUserEnteredAddress(incompleteAddressBookEntry.address, incompleteAddressBookEntry.chainId)
		if (issue !== undefined) return issue
	}

	// check that ABI is valid
	const trimmedAbi = incompleteAddressBookEntry.abi === undefined ? undefined : incompleteAddressBookEntry.abi.trim()
	if (trimmedAbi !== undefined && trimmedAbi.length !== 0 && (!isJSON(trimmedAbi) || !isValidAbi(trimmedAbi))) {
		return 'The Abi provided is not a JSON ABI. Please provide a valid JSON ABI.'
	}
	return undefined
}

export async function changeAddOrModifyAddressWindowState(ethereum: EthereumClientService, parsedRequest: ChangeAddOrModifyAddressWindowState) {
	const updatePage = async (newState: ModifyAddressWindowState) => {
		const currentPage = await getPage()
		if ((currentPage.page === 'AddNewAddress' || currentPage.page === 'ModifyAddress') && currentPage.state.windowStateId === parsedRequest.data.windowStateId) {
			await setPage({ page: currentPage.page, state: newState })
		}
	}
	await updatePage(parsedRequest.data.newState)
	const message = await getErrorIfAnyWithIncompleteAddressBookEntry(ethereum, parsedRequest.data.newState.incompleteAddressBookEntry)

	const errorState = message === undefined ? undefined : { blockEditing: true, message }
	if (errorState?.message !== parsedRequest.data.newState.errorState?.message) await updatePage({ ...parsedRequest.data.newState, errorState })
	await sendPopupMessageToOpenWindows({
		method: 'popup_addOrModifyAddressWindowStateInformation',
		data: { windowStateId: parsedRequest.data.windowStateId, errorState: errorState }
	})
}

export async function requestAbiAndNameFromBlockExplorer(parsedRequest: RequestAbiAndNameFromBlockExplorer) {
	const etherscanReply = await fetchAbiFromBlockExplorer(parsedRequest.data.address, parsedRequest.data.chainId)
	if (etherscanReply.success) {
		return {
			method: 'popup_requestAbiAndNameFromBlockExplorer' as const,
			data: {
				success: true,
				abi: etherscanReply.abi,
				contractName: etherscanReply.contractName,
			}
		} as const
	}
	return {
		method: 'popup_requestAbiAndNameFromBlockExplorer' as const,
		data: {
			success: false,
			error: etherscanReply.error
		}
	} as const
}

export async function openWebPage(parsedRequest: OpenWebPage) {
	const allTabs = await browser.tabs.query({})
	const addressBookTab = allTabs.find((tab) => tab.id === parsedRequest.data.websiteSocket.tabId)
	if (addressBookTab === undefined) {
		await browser.tabs.create({ url: parsedRequest.data.url, active: true })
		return
	}
	try {
		await browser.tabs.update(parsedRequest.data.websiteSocket.tabId, { url: parsedRequest.data.url, active: true })
		checkAndThrowRuntimeLastError()
		return
	} catch (error) {
		console.warn('Failed to update tab with new webpage')
		console.warn({ error })
	}
	await browser.tabs.create({ url: parsedRequest.data.url, active: true })
}

export async function setEnsNameForHash(scheduleAddressBookChanged: () => void, parsedRequest: SetEnsNameForHash) {
	if (parsedRequest.data.type === 'labelHash') {
		await addEnsLabelHash(parsedRequest.data.name)
	} else {
		await addEnsNodeHash(parsedRequest.data.name)
	}
	scheduleAddressBookChanged()
}

export async function forceSetGasLimitForTransaction(ethereum: EthereumClientService, tokenPriceService: TokenPriceService, parsedRequest: ForceSetGasLimitForTransaction) {
	await setGasLimitForTransaction(parsedRequest.data.transactionIdentifier, parsedRequest.data.gasLimit)
	await startPopupSimulationRefreshInBackground({ ethereum, tokenPriceService, invalidateOldState: true })
	// Published after the local invalidation above with the cached block, so the dialog shows the edited gas limit with the invalidated visualisation instead of waiting for RPC work. Stack-only edits have no pending request to show.
	try {
		const pending = await getPendingTransactionsAndMessages()
		if (pending.length > 0) {
			const dialog = await buildConfirmTransactionDialogState(ethereum, { simulationMode: 'activeSettings', blockNumberSource: { kind: 'cached' } })
			// Requests can resolve or be replaced during the builder's storage reads.
			await publishConfirmTransactionDialogPendingTransactions(await getPendingTransactionsAndMessages(), dialog)
		}
	} finally {
		backgroundTaskSupervisor.start({ source: 'popup_forceSetGasLimitForTransaction', details: parsedRequest.data }, async () => await refreshPopupConfirmTransactionSimulation(ethereum, tokenPriceService))
	}
}

export async function changePreSimulationBlockTimeManipulation(ethereum: EthereumClientService, tokenPriceService: TokenPriceService, parsedRequest: ChangePreSimulationBlockTimeManipulation) {
	await setPreSimulationBlockTimeManipulation(parsedRequest.data.blockTimeManipulation)
	await startPopupSimulationRefreshInBackground({ ethereum, tokenPriceService, invalidateOldState: true })
}

export async function setTransactionOrMessageBlockTimeManipulator(ethereum: EthereumClientService, tokenPriceService: TokenPriceService, parsedRequest: SetTransactionOrMessageBlockTimeManipulator) {
	await updateInterceptorTransactionStack((prevStack: InterceptorTransactionStack) => {
		const normalizedPrevStack = { operations: normalizeConsecutiveTimeManipulations(prevStack.operations) }
		const identifier = parsedRequest.data.transactionOrMessageIdentifier
		const appendAfterIndex = normalizedPrevStack.operations.findIndex((operation) => {
			switch(operation.type) {
				case 'Transaction': return identifier.type === operation.type && identifier.transactionIdentifier === operation.preSimulationTransaction.transactionIdentifier
				case 'Message': return identifier.type === operation.type && identifier.messageIdentifier === operation.signedMessageTransaction.messageIdentifier
				case 'TimeManipulation': return false
				default: return assertNever(operation)
			}
		})
		if (appendAfterIndex < 0) return normalizedPrevStack
		const indexOfMaybeManipulator = appendAfterIndex + 1
		const maybeExistingManipulator = normalizedPrevStack.operations[indexOfMaybeManipulator]
		if (maybeExistingManipulator?.type === 'TimeManipulation') {
			// no delay, so we can remove the manipulator
			if (parsedRequest.data.blockTimeManipulation.type === 'No Delay') return { operations: normalizeConsecutiveTimeManipulations([...normalizedPrevStack.operations.slice(0, indexOfMaybeManipulator), ...normalizedPrevStack.operations.slice(indexOfMaybeManipulator + 1)]) }
			const newManipulator = { type: 'TimeManipulation', blockTimeManipulation: parsedRequest.data.blockTimeManipulation } as const
			// replace manipulator
			return { operations: normalizeConsecutiveTimeManipulations(normalizedPrevStack.operations.map((operation, index) => index === indexOfMaybeManipulator ? newManipulator : operation)) }
		}
		// insert new manipulator
		if (parsedRequest.data.blockTimeManipulation.type === 'No Delay') return normalizedPrevStack
		const newManipulator = { type: 'TimeManipulation', blockTimeManipulation: parsedRequest.data.blockTimeManipulation } as const
		return { operations: normalizeConsecutiveTimeManipulations([...normalizedPrevStack.operations.slice(0, indexOfMaybeManipulator), newManipulator, ...normalizedPrevStack.operations.slice(indexOfMaybeManipulator)]) }
	})
	await startPopupSimulationRefreshInBackground({ ethereum, tokenPriceService, invalidateOldState: true })
}

export async function requestMakeMeRichList(ethereumClientService: EthereumClientService, requestAbortController: AbortController | undefined) {
	const makeMeRichPromise = silenceChromeUnCaughtPromise(getMakeCurrentAddressRich())
	const fixedAddressRichList = await getFixedAddressRichList()
	const fixedRichListPromises = Array.from(fixedAddressRichList.values()).map(async(element) => {
		try {
			return { ...element, addressBookEntry: await identifyAddress(ethereumClientService, requestAbortController, element.address) }
		} catch (error) {
			if (isExpectedInfrastructureError(error)) throw error
			const address = checksummedAddress(element.address)
			const errorMessage = formatCaughtErrorMessage(error)
			await reportUnexpectedError(error, {
				displayMessage: `Failed to identify rich list address ${ address }: ${ errorMessage }`,
				details: { address, richListEntry: element },
				suppressExpectedHandledErrors: false,
			})
			return {
				...element,
				addressBookEntry: {
					type: 'contact' as const,
					name: address,
					address: element.address,
					entrySource: 'FilledIn' as const,
				}
			}
		}
	})
	return {
		method: 'popup_requestMakeMeRichData' as const,
		richList: await Promise.all(fixedRichListPromises),
		makeCurrentAddressRich: await makeMeRichPromise,
	}
}

export const requestActiveAddresses = async () => ({ method: 'popup_requestActiveAddresses' as const, activeAddresses: await getActiveAddresses() })

export const requestSimulationMode = async () => ({ method: 'popup_requestSimulationMode' as const, simulationMode: (await requireSettingsWithReadableNetwork()).simulationMode })

export const requestLatestUnexpectedError = async () => ({ method: 'popup_requestLatestUnexpectedError' as const, latestUnexpectedError: await getLatestUnexpectedError() })

async function getCachedRichData(chainId: bigint) {
	const [makeCurrentAddressRich, fixedAddressRichList] = await Promise.all([
		getMakeCurrentAddressRich(),
		getFixedAddressRichList(),
	])
	return {
		method: 'popup_requestMakeMeRichData' as const,
		richList: await Promise.all(fixedAddressRichList.map(async(element) => (
			{ ...element, addressBookEntry: await getActiveAddressEntryForChain(element.address, chainId) }
		))),
		makeCurrentAddressRich,
	}
}

async function getActiveAddressForCurrentPopupSignerState(settings: Settings, websiteTabConnections: WebsiteTabConnections, tabId: number) {
	return await getActiveAddressForCurrentSignerState(websiteTabConnections, settings, tabId, async () => await getActiveOrFirstSignerAddress(settings, tabId))
}

async function buildHomePageUpdate(
	ethereum: EthereumClientService,
	websiteTabConnections: WebsiteTabConnections,
	{
		requestAbortController,
		richDataSource,
		shouldRefreshSignerAccounts,
		includeWebsiteAccessAddressMetadata,
		popupRefreshGeneration,
	}: {
		requestAbortController?: AbortController
		richDataSource: 'cached' | 'fresh'
		shouldRefreshSignerAccounts: boolean
		includeWebsiteAccessAddressMetadata: boolean
		popupRefreshGeneration: number
	}
): Promise<UpdateHomePage> {
	const settingsPromise = silenceChromeUnCaughtPromise(requireSettingsWithReadableNetwork())
	const rpcConnectionStatusPromise = silenceChromeUnCaughtPromise(getRpcConnectionStatus())
	const rpcEntriesPromise = silenceChromeUnCaughtPromise(getRpcList())
	const preSimulationBlockTimeManipulationPromise = silenceChromeUnCaughtPromise(getPreSimulationBlockTimeManipulation())
	const visualizedSimulatorStatePromise: Promise<CompleteVisualizedSimulation> = silenceChromeUnCaughtPromise(getPopupVisualisationForDisplay())
	const activeAddressesPromise = silenceChromeUnCaughtPromise(getActiveAddresses())
	const latestUnexpectedErrorPromise = silenceChromeUnCaughtPromise(getLatestUnexpectedError())
	const richDataPromise = silenceChromeUnCaughtPromise(
		richDataSource === 'fresh'
			? requestMakeMeRichList(ethereum, requestAbortController)
			: settingsPromise.then(async (currentSettings) => await getCachedRichData(currentSettings.activeRpcNetwork.chainId))
	)
	const hasSafeTransactionsToExportPromise = silenceChromeUnCaughtPromise(getGnosisSafeTransactionStacks().then((stacks) => stacks.some((stack) =>
		stack.chainId === ethereum.getChainId() && stack.transactions.length > 0
	)))
	const tabId = await getLastKnownCurrentTabId()
	const tabStatePromise = silenceChromeUnCaughtPromise(tabId === undefined ? getTabState(-1) : getTabState(tabId))
	let settings = await settingsPromise
	let tabState = await tabStatePromise
	tabState = await refreshSignerAccountsForTabIfNeeded(websiteTabConnections, tabId, tabState, shouldRefreshSignerAccounts)
	if (shouldRefreshSignerAccounts) settings = await requireSettingsWithReadableNetwork()
	const activeSigningAddress = tabId === undefined ? undefined : (await getActiveAddressForCurrentPopupSignerState(settings, websiteTabConnections, tabId))?.address
	const walletSelectedAddressBookEntry = await getWalletSelectedAddressBookEntry(tabState, settings.activeRpcNetwork.chainId)
	const interceptorDisabled = isInterceptorDisabledForWebsite(settings, tabState.website?.websiteOrigin)
	const richData = await richDataPromise
	const websiteAccessAddressMetadata = includeWebsiteAccessAddressMetadata ? await getAddressMetadataForAccess(settings.websiteAccess, settings.activeRpcNetwork.chainId) : []
	return {
		method: 'popup_UpdateHomePage' as const,
		homeDataSource: richDataSource,
		popupRefreshGeneration: popupRefreshGeneration,
		data: {
			visualizedSimulatorState: await visualizedSimulatorStatePromise,
			activeAddresses: await activeAddressesPromise,
			walletSelectedAddressBookEntry,
			richList: richData.richList,
			makeCurrentAddressRich: richData.makeCurrentAddressRich,
			hasSafeTransactionsToExport: await hasSafeTransactionsToExportPromise,
			latestUnexpectedError: await latestUnexpectedErrorPromise,
			websiteAccessAddressMetadata,
			tabState,
			activeSigningAddressInThisTab: activeSigningAddress,
			currentBlockNumber: ethereum.getCachedBlock()?.number,
			settings,
			rpcConnectionStatus: await rpcConnectionStatusPromise,
			tabId,
			rpcEntries: await rpcEntriesPromise,
			interceptorDisabled,
			preSimulationBlockTimeManipulation: await preSimulationBlockTimeManipulationPromise,
		}
	}
}

export async function fetchSimulationStackRequestConfirmation(ethereumClientService: EthereumClientService, websiteTabConnections: WebsiteTabConnections, confirmation: FetchSimulationStackRequestConfirmation) {
	const pendingRequest = await getFetchSimulationStackRequestPromise()
	if (pendingRequest === undefined) throw new Error('The pending simulation stack request is unavailable.')
	const snapshot = await getUpdatedSimulationStackSnapshot(ethereumClientService, pendingRequest.simulationOverlayEnabled)
	await resolveFetchSimulationStackRequest(snapshot, websiteTabConnections, confirmation)
}

export async function reportUnexpectedErrorInWindow(parsedRequest: UnexpectedErrorOccured) {
	await reportUnexpectedError(parsedRequest.data.message, {
		displayMessage: parsedRequest.data.message,
		source: parsedRequest.data.source,
		code: parsedRequest.data.code,
		debugId: parsedRequest.data.debugId,
		details: parsedRequest.data,
		suppressExpectedHandledErrors: false,
	})
}

export async function requestInterceptorSimulationInput(ethereumClientService: EthereumClientService) {
	const { interceptorTransactionStack: stack, safeTransactionStacks: storedSafeStacks } = await getTransactionStateSnapshot()
	const selection = selectGnosisSafeStacksForExport(ethereumClientService, storedSafeStacks)
	// Whole-stack sharing fails atomically: silently omitting SAFE proposals/signatures would produce an incomplete backup. Remove the reported SAFE conflict or reduce the stack before retrying.
	if (!selection.ok) return { method: 'popup_requestInterceptorSimulationInput' as const, ...selection }
	const safeTransactionStacks = selection.stacks
	const safeHashes = new Set(safeTransactionStacks.flatMap((safeStack) => safeStack.transactions.map((transaction) => transaction.safeTxHash)))
	const simulationStack = modifyObject(stack, { operations: getOperationsForStackExport(stack, safeHashes) })
	const simulationInput = await prepareGnosisSafeExecutionsForRpc(await getCurrentSimulationInput(), ethereumClientService)
	const currentBlockNumberPromise = silenceChromeUnCaughtPromise(ethereumClientService.getBlockNumber(undefined))
	const eth_simulateV1 = await ethereumClientService.ethSimulateV1Input(toSimulationStateInputMinimalData(simulationInput), await currentBlockNumberPromise, undefined)

	const interceptorSimulateStack = modifyObject(simulationStack, { operations: simulationStack.operations.map((operation) => {
		switch(operation.type) {
			case 'Message': return modifyObject(operation, { signedMessageTransaction: modifyObject(operation.signedMessageTransaction, { website: { ...operation.signedMessageTransaction.website, icon: undefined, title: undefined } }) })
			case 'TimeManipulation': return operation
			case 'Transaction': return modifyObject(operation, { preSimulationTransaction: modifyObject(operation.preSimulationTransaction, { website: { ...operation.preSimulationTransaction.website, icon: undefined, title: undefined } }) })
			default: return assertNever(operation)
		}
	}) })
	return { method: 'popup_requestInterceptorSimulationInput' as const, ok: true as const, ethSimulateV1InputString:
		JSON.stringify(
			InterceptorSimulationExport.serialize({
				name: 'Interceptor Simulation Export',
				version: '1.0.0',
				eth_simulateV1,
				interceptorSimulateStack,
				safeTransactionStacks,
			})
		, null, '\t')
	}
}

export async function importSimulationStack(ethereum: EthereumClientService, tokenPriceService: TokenPriceService, parsedRequest: ImportSimulationStack, reviewOwner?: string): Promise<ImportSimulationStackReply> {
	if (parsedRequest.data.version !== '1.0.0') return importSimulationStackFailure('Only simulation stack export version 1.0.0 is supported.')
	if (parsedRequest.data.interceptorSimulateStack.operations.length === 0 && (parsedRequest.data.safeTransactionStacks?.length ?? 0) === 0) return importSimulationStackSuccess()
	const admission = await admitImportedSimulationStack(ethereum, parsedRequest.data)
	if (!admission.admitted) return importSimulationStackFailure(admission.rejection)
	const validatedSafeProposals = admission.validatedSafeProposals

	const importedStackBytes = estimateSerializedStateBytes(InterceptorTransactionStack, parsedRequest.data.interceptorSimulateStack)
	console.info(`[simulation-stack import] received ${ parsedRequest.data.interceptorSimulateStack.operations.length } operations (${ formatEstimatedBytes(importedStackBytes) }).`)

	const websiteAccess = await getWebsiteAccess()
	const updateWebsiteDetails = (website: Website) => {
		if (website.embeddedIn !== undefined) return website
		const websiteData = websiteAccess.find((access) => access.website.websiteOrigin === website.websiteOrigin)?.website
		return websiteData ?? website
	}

	let reviewApproval: ReturnType<typeof consumeImportedSafeProposalReview>
	try {
		reviewApproval = consumeImportedSafeProposalReview(parsedRequest.data, parsedRequest.reviewToken, reviewOwner)
	} catch (error) {
		return importSimulationStackFailure(`Cannot confirm SAFE import review: ${ formatCaughtErrorMessage(error) }`)
	}
	const prepareOperations = (operations: InterceptorTransactionStack['operations']) => {
		// Generate fresh identifiers for incoming operations; keep existing stack identifiers stable.
		return { operations: normalizeConsecutiveTimeManipulations(operations.map((operation) => {
			switch(operation.type) {
				case 'Message': return modifyObject(operation, { signedMessageTransaction: modifyObject(operation.signedMessageTransaction, { messageIdentifier: generate256BitRandomBigInt(), website: updateWebsiteDetails(operation.signedMessageTransaction.website) }) })
				case 'TimeManipulation': return operation
				case 'Transaction': return modifyObject(operation, { preSimulationTransaction: modifyObject(operation.preSimulationTransaction, { transactionIdentifier: generate256BitRandomBigInt(), website: updateWebsiteDetails(operation.preSimulationTransaction.website) }) })
				default: return assertNever(operation)
			}
		})) }
	}
	const importedOperations = prepareOperations(admission.operations).operations
	let updatedStack: InterceptorTransactionStack
	if (parsedRequest.data.safeTransactionStacks === undefined) {
		try {
			updatedStack = await updateInterceptorTransactionStack((prevStack) => ({ operations: normalizeConsecutiveTimeManipulations([...prevStack.operations, ...importedOperations]) }))
		} catch (error) {
			return importSimulationStackFailure(`Failed to store the imported simulation stack (${ formatEstimatedBytes(importedStackBytes) }): ${ formatCaughtErrorMessage(error) }`)
		}
	} else {
		type MergeOutcome = ReturnType<typeof mergeImportedSafeProposals> | { readonly kind: 'rejected', readonly message: string }
		let outcome: MergeOutcome
		try {
			outcome = await updateTransactionStateWithResult<MergeOutcome>((previous) => {
				// Draft errors are not storage failures. Return them without committing while holding the same state lock.
				let merged: ReturnType<typeof mergeImportedSafeProposals>
				try {
					merged = mergeImportedSafeProposals(previous, validatedSafeProposals, importedOperations, reviewApproval)
				} catch (error) {
					return { commit: false, result: { kind: 'rejected', message: formatCaughtErrorMessage(error) } }
				}
				if (merged.kind === 'review-required') return { commit: false, result: merged }
				const state = { ...merged.state, interceptorTransactionStack: { operations: normalizeConsecutiveTimeManipulations(merged.state.interceptorTransactionStack.operations) } }
				return { commit: true, state, result: { kind: 'ready', state } }
			})
		} catch (error) {
			return importSimulationStackFailure(`Failed to store the imported simulation stack (${ formatEstimatedBytes(importedStackBytes) }): ${ formatCaughtErrorMessage(error) }`)
		}
		if (outcome.kind === 'rejected') return importSimulationStackFailure(`Cannot merge imported SAFE proposals: ${ outcome.message }`)
		if (outcome.kind === 'review-required') {
			try {
				return { type: 'ImportSimulationStackReply', state: 'review-required', message: 'Review these imported SAFE proposals before adding them to your stack.', review: createImportedSafeProposalReview(parsedRequest.data, outcome.stacks, reviewOwner) }
			} catch (error) {
				return importSimulationStackFailure(`Cannot start SAFE import review: ${ formatCaughtErrorMessage(error) }`)
			}
		}
		updatedStack = outcome.state.interceptorTransactionStack
	}

	const updatedStackBytes = estimateSerializedStateBytes(InterceptorTransactionStack, updatedStack)
	console.info(`[simulation-stack import] persisted transaction stack at ${ formatEstimatedBytes(updatedStackBytes) }.`)

	try {
		await startPopupSimulationRefreshInBackground({ ethereum, tokenPriceService, invalidateOldState: true })
	} catch (error) {
		return importSimulationStackFailure(`Imported stack was stored (${ formatEstimatedBytes(updatedStackBytes) }), but publishing the pending simulation failed: ${ formatCaughtErrorMessage(error) }`)
	}

	return importSimulationStackSuccess()
}

export async function requestCompleteVisualizedSimulation(ethereum: EthereumClientService, tokenPriceService: TokenPriceService) {
	const visualizedSimulatorState = await updatePopupVisualisationIfNeeded(ethereum, tokenPriceService)
	return { method: 'popup_requestCompleteVisualizedSimulation' as const, visualizedSimulatorState }
}

export async function requestSimulationMetadata(ethereumClientService: EthereumClientService) {
	const settings = await requireSettingsWithReadableNetwork()
	const simulationState = settings.simulationMode ? await getUpdatedSimulationState(ethereumClientService, await buildCurrentSimulationInput()) : { kind: 'passthrough' as const }
	if (simulationState.kind === 'passthrough' || simulationState.value.success === false) return {
		method: 'popup_requestSimulationMetadata' as const,
		metadata: {
			namedTokenIds: [], addressBookEntries: [], ens: { ensNameHashes: [], ensLabelHashes: [] }
		}
	}
	const eventsForEachBlockAndTransactionPromise = silenceChromeUnCaughtPromise(Promise.all(
		simulationState.value.simulatedBlocks.map((block) =>
			Promise.all(block.simulatedTransactions.map(
				async (simulatedTransaction) => simulatedTransaction.ethSimulateV1CallResult.status === 'failure' ? [] : await parseEvents(simulatedTransaction.ethSimulateV1CallResult.logs, identifyAddressWith(ethereumClientService, undefined))
			))
		)
	))
	const parsedInputDataForEachBlockAndTransactionPromise = silenceChromeUnCaughtPromise(Promise.all(
		simulationState.value.simulatedBlocks.map((block) => {
			const transactions = getWebsiteCreatedEthereumTransactions(block.simulatedTransactions)
			return Promise.all(transactions.map((transaction) =>
				parseInputData({ to: transaction.transaction.to, input: transaction.transaction.input, value: transaction.transaction.value }, identifyAddressWith(ethereumClientService, undefined))
			))
		})
	))
	const events = (await eventsForEachBlockAndTransactionPromise).flat()
	const inputData = (await parsedInputDataForEachBlockAndTransactionPromise).flat()

	const metadata = await getMetadataForSimulation(simulationState.value, lookUpMetadataOnChain(ethereumClientService, undefined), events, inputData)
	return { method: 'popup_requestSimulationMetadata' as const, metadata }
}

export async function requestIdentifyAddress(ethereumClientService: EthereumClientService, parsedRequest: RequestIdentifyAddress) {
	const requestedChainId = parsedRequest.data.chainId
	const addressBookEntry = requestedChainId === 'AllChains' || requestedChainId !== ethereumClientService.getChainId()
		? undefined
		: await identifyAddress(ethereumClientService, undefined, parsedRequest.data.address)
	return { method: 'popup_requestIdentifyAddress' as const, data: { chainId: requestedChainId, addressBookEntry } }
}
