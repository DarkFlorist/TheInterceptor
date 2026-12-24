import type { ProtectorChainReads } from '../simulation/protectorTypes.js'
import { requireRpcReadySettings } from './rpcReadySettings.js'
import { buildSimulationStateInput } from './simulationInputBuilding.js'
import type { IdentifyAddress, MetadataLookups } from '../types/metadataLookups.js'
import type { Settings } from '../types/interceptor-messages.js'
import type { RpcNetwork } from '../types/rpc.js'
import { isSignerOnlyNetwork } from '../utils/rpcNetworkChange.js'
import { prepareGnosisSafeDelegateStateOverrides, ORIGINAL_GNOSIS_SAFE, GNOSIS_SAFE_DELEGATE_EXECUTE_ABI, validateGnosisSafeDelegateSimulationInput } from '../gnosisSafe/gnosisSafeSimulation.js'
import { assertGnosisSafeTxPreviewAllowed } from '../gnosisSafe/gnosisSafeCore.js'
import { createGnosisSafeExecutionCallFormation, prepareGnosisSafeExecutionSimulationInput } from '../gnosisSafe/gnosisSafeExecutionSimulation.js'
import { getGnosisSafeSignatureRequirement } from '../gnosisSafe/gnosisSafeSignatureRequirement.js'
import type { EthereumClientService } from '../simulation/services/EthereumClientService.js'
import { appendTransactionToInputAndSimulate, createExecutionSimulationState, createSimulationState, getAddressToMakeRich, getBaseFeeAdjustmentBalances, getInputFieldFromDataOrInput, getNonceFixedSimulationStateInput, getSimulatedCode, getTokenBalancesAfterForTransaction, getWebsiteCreatedEthereumTransactions, simulateEstimateGasFromInput, sliceSimulationState } from '../simulation/services/SimulationModeEthereumClientService.js'
import { calculateRealizedEffectiveGasPrice, getSimulatedBlockBaseFeePerGas } from '../simulation/services/simulationBlockParameters.js'
import { mockSignTransaction } from '../simulation/services/simulationTransactionSigning.js'
import type { TokenPriceService } from '../simulation/services/priceEstimator.js'
import { parseEvents, parseInputData } from '../simulation/parsing.js'
import { runProtectorsForTransaction } from '../simulation/protectorRunner.js'
import { createLiveProtectorChainReads, recordProtectorChainReads } from '../simulation/protectorChainReads.js'
import type { EnrichedEthereumEvents, EnrichedEthereumInputData } from '../types/EnrichedEthereumData.js'
import type { FailedTransactionPreview, PendingTransaction } from '../types/accessRequest.js'
import type { AddressBookEntry, Erc20TokenEntry } from '../types/addressBookTypes.js'
import type { SimulateExecutionReplyData } from '../types/interceptor-messages.js'
import { PASSTHROUGH_STATE, type RecordedProtectorChainReads, type RecordedVisualisationLookups, type TokenPriceEstimate, type ExecutionSimulationState, type NonSimulatedAndVisualizedTransaction, type PreSimulationTransaction, type TransactionGasPayment, type SimulationState, type SimulationStateInput, type SimulationStateInputBlock, type VisualizedSimulatorState, type WebsiteCreatedEthereumTransactionOrFailed, toResolvedSimulationInput, toResolvedSimulationState } from '../types/visualizer-types.js'
import { get4Byte, get4ByteString } from '../utils/calldata.js'
import { ETHEREUM_LOGS_LOGGER_ADDRESS, FourByteExplanations } from '../utils/constants.js'
import { type DistributiveOmit, modifyObject } from '../utils/typescript.js'
import { getAddressBookEntriesForTransactionWithoutSimulation, getAddressBookEntriesForVisualiserFromTransactions, recordIdentifiedAddresses, identifyAddress, identifyAddressWith, lookUpMetadataOnChain, nameTokenIds, retrieveEnsNodeAndLabelHashes } from './metadataUtils.js'
import { loadKnownAddressIndexesForChain } from './lookalikeKnownAddresses.js'
import { getFixedAddressRichList, getPreSimulationBlockTimeManipulation, getWethForChainId } from './settings.js'
import { addressString, dataStringWith0xStart, dateToBigintSeconds, stringToUint8Array } from '../utils/bigint.js'
import { simulateCompoundGovernanceExecution } from '../simulation/compoundGovernanceFaking.js'
import { CompoundGovernanceAbi } from '../utils/abi.js'
import type { VisualizedPersonalSignRequestGnosisSafeTx } from '../types/personal-message-definitions.js'
import { getGnosisSafeProxyProxy } from '../utils/ethereumByteCodes.js'
import { getInterceptorTransactionStack, getStoredPopupVisualisationState, getStoredPopupVisualisationStateWithRevision, updateStoredPopupVisualisation } from './storageVariables.js'
import { JsonRpcResponseError, reportUnexpectedError, isExpectedInfrastructureError, getErrorMessage } from '../utils/errors.js'
import { craftPersonalSignPopupMessage } from './windows/personalSign.js'
import { formSimulatedAndVisualizedTransactions, getFromAndToMetadata } from '../components/formVisualizerResults.js'
import { promiseAllMapAbortSafe, silenceChromeUnCaughtPromise } from '../utils/requests.js'
import * as funtypes from 'funtypes'
import { decodeCallDataLoose, encodeFunctionCall } from '../utils/abiRuntime.js'
import type { StateOverrides } from '../types/ethSimulate-types.js'
import type { SimulationSelection } from '../utils/simulationSelection.js'

const getAddressesbeingMadeRich = async (settings: Settings) => {
	if (!settings.simulationMode) return []
	const currentAddressBeingRich = await getAddressToMakeRich(settings)
	const makeRichAddressList = await getFixedAddressRichList()
	return [...makeRichAddressList.filter((x) => x.makingRich).map((x) => x.address), ...currentAddressBeingRich === undefined ? [] : [currentAddressBeingRich]]
}

const readSimulationInput = async (richAddresses: readonly bigint[], selection: SimulationSelection): Promise<SimulationStateInput> => {
	const [preSimulationBlockTimeManipulation, stack] = await Promise.all([getPreSimulationBlockTimeManipulation(), getInterceptorTransactionStack()])
	return buildSimulationStateInput(selection, { richAddresses, preSimulationBlockTimeManipulation }, stack)
}

export const getCurrentSimulationInput = async () => {
	const settings = await requireRpcReadySettings()
	return await readSimulationInput(await getAddressesbeingMadeRich(settings), settings)
}

// What a refresh holds while it waits: the selection and rich addresses, fixed at capture. It has no input because the stack can change during any wait, so nothing can simulate a snapshot without calling buildSimulationInput first. It says nothing about the current selection either, so a refresh confirms with selectionChanged (utils/simulationSelection.ts) that it still applies before acting on it.
export type SimulationSnapshot = SimulationSelection & {
	// The addresses rather than their count, because building the input needs them for its balance overrides.
	readonly richAddresses: readonly bigint[]
}

// The stack as read under a snapshot, and the only thing that can be simulated. Build it where it is used and never keep it across a wait; only the network is kept beside the input, because that decides whether it can be simulated at all.
export type BuiltSimulationInput = Pick<SimulationSelection, 'activeRpcNetwork'> & {
	readonly simulationStateInput: SimulationStateInput
}

export async function captureSimulationSnapshot(): Promise<SimulationSnapshot> {
	const settings = await requireRpcReadySettings()
	const { simulationMode, activeSigningSafeAddress, activeRpcNetwork } = settings
	return { simulationMode, activeSigningSafeAddress, activeRpcNetwork, richAddresses: await getAddressesbeingMadeRich(settings) }
}

// Reads the stack stored now, under the snapshot's selection and rich addresses. An unreadable stack must abort before publishing any fallback.
export async function buildSimulationInput(snapshot: SimulationSnapshot): Promise<BuiltSimulationInput> {
	return { activeRpcNetwork: snapshot.activeRpcNetwork, simulationStateInput: await readSimulationInput(snapshot.richAddresses, snapshot) }
}

// For work that simulates straight away, with no wait for a snapshot to outlive.
export const buildCurrentSimulationInput = async () => await buildSimulationInput(await captureSimulationSnapshot())

export const getSimulationProviderForSnapshot = (ethereum: EthereumClientService, snapshot: Pick<SimulationSelection, 'activeRpcNetwork'>) => (
	isSignerOnlyNetwork(snapshot.activeRpcNetwork) ? undefined : ethereum
)

export async function getUpdatedSimulationState(ethereum: EthereumClientService, builtInput: BuiltSimulationInput) {
	const provider = getSimulationProviderForSnapshot(ethereum, builtInput)
	if (provider === undefined) return PASSTHROUGH_STATE
	try {
		return toResolvedSimulationState(await createSimulationStateWithNonceAndBaseFeeFixing(builtInput.simulationStateInput, provider))
	} catch(error: unknown) {
		if (isExpectedInfrastructureError(error)) return PASSTHROUGH_STATE
		await reportUnexpectedError(error, { code: 'simulation_state_refresh_failed' })
	}
	return PASSTHROUGH_STATE
}

/** Builds the simulation-stack overlay used by simulation mode and Gnosis Safe signing mode. */
export async function getUpdatedSimulationStackSnapshot(ethereum: EthereumClientService, simulationOverlayEnabled: boolean) {
	if (!simulationOverlayEnabled) return { simulationInput: PASSTHROUGH_STATE, simulationState: PASSTHROUGH_STATE }
	const builtInput = await buildCurrentSimulationInput()
	return {
		simulationInput: toResolvedSimulationInput(builtInput.simulationStateInput),
		simulationState: await getUpdatedSimulationState(ethereum, builtInput),
	}
}

export async function getMetadataForSimulation(
	simulationState: SimulationState,
	lookups: MetadataLookups,
	eventsForEachTransaction: readonly EnrichedEthereumEvents[],
	inputData: readonly EnrichedEthereumInputData[],
) {
	const allEvents = eventsForEachTransaction.flat()
	const addressBookEntryPromises = silenceChromeUnCaughtPromise(getAddressBookEntriesForVisualiserFromTransactions(lookups.identifyAddress, allEvents, inputData, simulationState.simulationStateInput))
	const namedTokenIdPromises = silenceChromeUnCaughtPromise(nameTokenIds(lookups, allEvents))
	const addressBookEntries = await addressBookEntryPromises
	const ensPromise = silenceChromeUnCaughtPromise(retrieveEnsNodeAndLabelHashes(lookups.lookUpEnsName, allEvents, addressBookEntries))
	const namedTokenIds = await namedTokenIdPromises
	return {
		namedTokenIds,
		addressBookEntries: addressBookEntries,
		ens: await ensPromise
	}
}

// The failure view (FailedTransactionPreviewDetails) shows the sender, recipient and calldata of the website's eth_sendTransaction request, whether or not it was formed into a transaction. Forming can fill in a different sender, the active address, which the view doesn't show. The view shows a raw transaction only as its signed bytes, so a raw transaction has nothing to name or parse.
const getFailedTransactionFields = (transactionToSimulate: WebsiteCreatedEthereumTransactionOrFailed) => {
	const request = transactionToSimulate.originalRequestParameters
	if (request.method !== 'eth_sendTransaction') return undefined
	const transaction = request.params[0]
	return {
		// Request validation (JsonRpc-types) rejects a transaction whose input and data both exist but differ, so this preview and the dialog's raw input view show the same calldata whichever field they read first.
		call: { to: transaction.to, value: transaction.value ?? 0n, input: getInputFieldFromDataOrInput(transaction) },
		addressFields: transaction,
	}
}

/** The failure view's counterpart of getMetadataForSimulation for a transaction without simulation results: parses its calldata and names its addresses with the address collection and lookups metadataUtils shares with simulated transactions. Like getMetadataForSimulation it lives here because it also parses calldata, and the parser already depends on metadataUtils. */
export async function getFailedTransactionPreview(ethereum: EthereumClientService, requestAbortController: AbortController | undefined, transactionToSimulate: WebsiteCreatedEthereumTransactionOrFailed): Promise<FailedTransactionPreview> {
	return await getFailedTransactionPreviewWithLookups(identifyAddressWith(ethereum, requestAbortController), transactionToSimulate)
}

// Parses calldata and names the addresses shown in the failure preview with the supplied lookup.
async function getFailedTransactionPreviewWithLookups(identify: IdentifyAddress, transactionToSimulate: WebsiteCreatedEthereumTransactionOrFailed): Promise<FailedTransactionPreview> {
	const fields = getFailedTransactionFields(transactionToSimulate)
	if (fields === undefined) return { addressBookEntries: [], parsedInputData: { type: 'NonParsed', input: new Uint8Array() } }
	const parsedInputData = await parseInputData(fields.call, identify)
	const addressBookEntries = await getAddressBookEntriesForTransactionWithoutSimulation(identify, fields.addressFields, parsedInputData)
	return { addressBookEntries, parsedInputData }
}

// Missing names or ABIs must not hide why the transaction failed, so an RPC failure or a newer refresh interrupting the lookup leaves the failure as it is. Any other error is a defect and propagates to withFailedTransactionPreviewUnlessCancelled.
async function tryGetFailedTransactionPreview(ethereum: EthereumClientService, requestAbortController: AbortController | undefined, transactionToSimulate: WebsiteCreatedEthereumTransactionOrFailed): Promise<FailedTransactionPreview | undefined> {
	try {
		return await getFailedTransactionPreview(ethereum, requestAbortController, transactionToSimulate)
	} catch (error: unknown) {
		if (isExpectedInfrastructureError(error)) return undefined
		throw error
	}
}

/**
 * Attaches a freshly resolved failure preview to a confirmation that shows a transaction failure. Both the confirmation simulation and the confirmation metadata refresh attach previews only through this, so they share one error policy.
 * Undefined when a newer refresh aborted this one, so the caller drops this outdated failure like any cancelled refresh instead of letting it replace the newer refresh's stored result. The signal is checked rather than the lookup error because the lookup can also finish from cached metadata without noticing the abort.
 * An address-book change does not abort a running simulation, so a simulation that resolved names before the change can still store them after the change's metadata refresh. Successful simulations store their names the same way. Catching a stored run up with address-book changes made while it ran is a concern of every confirmation run, not of this preview.
 */
export async function withFailedTransactionPreviewUnlessCancelled<Failure extends { readonly data: object }>(ethereum: EthereumClientService, requestAbortController: AbortController | undefined, transactionToSimulate: WebsiteCreatedEthereumTransactionOrFailed, failure: Failure): Promise<Failure | undefined> {
	try {
		const failedTransactionPreview = await tryGetFailedTransactionPreview(ethereum, requestAbortController, transactionToSimulate)
		if (requestAbortController?.signal.aborted) return undefined
		return failedTransactionPreview === undefined ? failure : { ...failure, data: { ...failure.data, failedTransactionPreview } }
	} catch (error: unknown) {
		// Callers store the failure returned here, and the dialog opener turns any thrown error into a rejection of the website's request, so a defective preview is reported at this boundary, as refreshConfirmTransactionSimulation reports unexpected simulation errors, and the transaction's own failure is kept.
		await reportUnexpectedError(error, { code: 'failed_transaction_preview_failed' })
		return requestAbortController?.signal.aborted ? undefined : failure
	}
}

async function getDelegationAddressesForSimulation(
	simulationStateInput: SimulationStateInput,
	ethereum: EthereumClientService,
	requestAbortController: AbortController | undefined,
	identify: IdentifyAddress,
): Promise<ReadonlyMap<string, AddressBookEntry>> {
	const uniqueSenders = Array.from(new Set(simulationStateInput.flatMap((block) => block.transactions.map((transaction) => transaction.signedTransaction.from))))
	const resolvedDelegations = await promiseAllMapAbortSafe(uniqueSenders, async (senderAddress) => {
		try {
			const delegationAddress = await ethereum.getDelegation(senderAddress, 'latest', requestAbortController)
			if (delegationAddress === undefined) return undefined
			return {
				senderAddress,
				delegationEntry: await identify(delegationAddress),
			}
		} catch(error: unknown) {
			if (isExpectedInfrastructureError(error)) throw error
			const senderAddressString = addressString(senderAddress)
			const errorMessage = getErrorMessage(error) ?? 'Unknown error'
			await reportUnexpectedError(error, {
				displayMessage: `Failed to retrieve EIP-7702 delegation for ${ senderAddressString }: ${ errorMessage }`,
				code: 'delegation_lookup_failed',
				details: { senderAddress: senderAddressString },
				suppressExpectedHandledErrors: false,
			})
			return undefined
		}
	})
	return new Map(resolvedDelegations
		.filter((entry): entry is { senderAddress: bigint, delegationEntry: AddressBookEntry } => entry !== undefined)
		.map((entry) => [addressString(entry.senderAddress), entry.delegationEntry] as const))
}

export const getGovernanceExecutionSimulationInput = (
	simulationInput: SimulationStateInput,
	executionTransaction: PreSimulationTransaction,
	executionTimestamp: Date,
	executionStateOverrides: StateOverrides,
): SimulationStateInput => {
	return [
		...simulationInput,
		{
			stateOverrides: executionStateOverrides,
			transactions: [executionTransaction],
			signedMessages: [],
			blockTimeManipulation: { type: 'SetTimetamp', timeToSet: dateToBigintSeconds(executionTimestamp) },
			simulateWithZeroBaseFee: false,
		},
	]
}

export const getGovernanceExecutionTokenBalancesAfter = async (
	ethereum: EthereumClientService,
	simulationInput: SimulationStateInput,
	baseBlockNumber: bigint,
	executionTransaction: PreSimulationTransaction,
	executionTimestamp: Date,
	executionStateOverrides: StateOverrides,
	callResult: Parameters<typeof getTokenBalancesAfterForTransaction>[4],
) => {
	const simulationInputAfterExecution = getGovernanceExecutionSimulationInput(
		simulationInput,
		executionTransaction,
		executionTimestamp,
		executionStateOverrides,
	)
	return await getTokenBalancesAfterForTransaction(
		ethereum,
		undefined,
		simulationInputAfterExecution,
		baseBlockNumber,
		callResult,
		executionTransaction.signedTransaction
	)
}

export const simulateGovernanceContractExecution = async (pendingTransaction: PendingTransaction, ethereum: EthereumClientService, tokenPriceService: TokenPriceService): Promise<DistributiveOmit<SimulateExecutionReplyData, 'transactionOrMessageIdentifier'>> => {
	const returnError = (errorMessage: string) => ({ success: false as const, errorType: 'Other' as const, errorMessage })
	try {
		// identifies compound governane call and performs simulation if the vote passes
		if (pendingTransaction.transactionOrMessageCreationStatus !== 'Simulated') return returnError('Still simulating the voting transaction')
		const fourByte = get4Byte(pendingTransaction.transactionToSimulate.transaction.input)
		const fourByteString = get4ByteString(pendingTransaction.transactionToSimulate.transaction.input)
		if (fourByte === undefined || fourByteString === undefined) return returnError('Could not identify the 4byte signature')
		const explanation = FourByteExplanations[fourByte]
		if ((explanation !== 'Cast Vote'
			&& explanation !== 'Submit Vote'
			&& explanation !== 'Cast Vote by Signature'
			&& explanation !== 'Cast Vote with Reason'
			&& explanation !== 'Cast Vote with Reason and Additional Info'
			&& explanation !== 'Cast Vote with Reason And Additional Info by Signature')
		) return returnError('Could not identify the transaction as a vote')

		if (pendingTransaction.transactionToSimulate.transaction.to === null) return returnError('The transaction creates a contract instead of casting a vote')
		const params = decodeCallDataLoose(CompoundGovernanceAbi, dataStringWith0xStart(pendingTransaction.transactionToSimulate.transaction.input))
		if (params === undefined) return returnError('Could not find the voting function')
		const { proposalId: rawProposalId } = params.namedArgs
		const proposalId = funtypes.BigInt.parse(rawProposalId)
		const addr = await identifyAddress(ethereum, undefined, pendingTransaction.transactionToSimulate.transaction.to)
		if (!('abi' in addr) || addr.abi === undefined) return { success: false as const, errorType: 'MissingAbi' as const, errorMessage: 'ABi for the governance contract is missing', errorAddressBookEntry: addr }
		const contractExecutionResult = await simulateCompoundGovernanceExecution(ethereum, addr, proposalId)
		if (contractExecutionResult === undefined) return returnError('Failed to simulate governance execution')
		const parentBlock = await ethereum.getBlock(undefined)
		if (parentBlock === null) throw new Error('The latest block is null')
		if (parentBlock.baseFeePerGas === undefined) return returnError('cannot build simulation from legacy block')
		const simulationInput = await prepareGnosisSafeExecutionsForRpc(await getCurrentSimulationInput(), ethereum)
		const signedExecutionTransaction = mockSignTransaction({ ...contractExecutionResult.executingTransaction, gas: contractExecutionResult.ethSimulateV1CallResult.gasUsed })
		const executionTransaction: PreSimulationTransaction = {
			signedTransaction: signedExecutionTransaction,
			website: pendingTransaction.transactionToSimulate.website,
			created: new Date(),
			originalRequestParameters: pendingTransaction.originalRequestParameters,
			transactionIdentifier: pendingTransaction.transactionIdentifier,
		}
		const governanceExecutionSimulationInput = getGovernanceExecutionSimulationInput(
			simulationInput,
			executionTransaction,
			contractExecutionResult.executionTimestamp,
			contractExecutionResult.executionStateOverrides,
		)
		const tokenBalancesAfter = await getGovernanceExecutionTokenBalancesAfter(
			ethereum,
			simulationInput,
			parentBlock.number,
			executionTransaction,
			contractExecutionResult.executionTimestamp,
			contractExecutionResult.executionStateOverrides,
			contractExecutionResult.ethSimulateV1CallResult,
		)

		const governanceContractSimulationState: SimulationState = {
			success: true,
			simulationStateInput: governanceExecutionSimulationInput.slice(-1),
			simulatedBlocks: [{
				signedMessages: [],
				stateOverrides: contractExecutionResult.executionStateOverrides,
				blockTimestamp: contractExecutionResult.executionTimestamp,
				blockTimeManipulation: { type: 'SetTimetamp', timeToSet: dateToBigintSeconds(contractExecutionResult.executionTimestamp) },
				simulatedTransactions: [{
					preSimulationTransaction: executionTransaction,
					realizedGasPrice: calculateRealizedEffectiveGasPrice(signedExecutionTransaction, parentBlock.baseFeePerGas),
					ethSimulateV1CallResult: contractExecutionResult.ethSimulateV1CallResult,
					tokenBalancesAfter,
				}],
				blockBaseFeePerGas: parentBlock.baseFeePerGas,
			}],
			blockNumber: parentBlock.number,
			blockTimestamp: parentBlock.timestamp,
			baseFeePerGas: parentBlock.baseFeePerGas,
			rpcNetwork: ethereum.getRpcEntry(),
			simulationConductedTimestamp: new Date(),
		}
		return { success: true as const, result: await visualizeSimulatorState(governanceContractSimulationState, ethereum, tokenPriceService, undefined) }
	} catch(error) {
		console.warn(error)
		if (error instanceof Error) return returnError(error.message)
		return returnError('Unknown error occured')
	}
}

export const simulateGnosisSafeMetaTransaction = async (gnosisSafeMessage: VisualizedPersonalSignRequestGnosisSafeTx, stackSimulationInput: SimulationStateInput, ethereumClientService: EthereumClientService, tokenPriceService: TokenPriceService): Promise<DistributiveOmit<SimulateExecutionReplyData, 'transactionOrMessageIdentifier'>> => {
	const returnError = (errorMessage: string) => ({ success: false as const, errorType: 'Other' as const, errorMessage })
	try {
		const simulationInput = await prepareGnosisSafeExecutionsForRpc(stackSimulationInput, ethereumClientService)
		await assertGnosisSafeTxPreviewAllowed(ethereumClientService, gnosisSafeMessage.verifyingContract.address, gnosisSafeMessage.activeAddress.address, gnosisSafeMessage.message.domain.chainId)
		// Call: 0x0, DelegateCall: 0x1
		// https://github.com/safe-global/safe-smart-account/blob/main/contracts/libraries/Enum.sol
		const isDelegateCall = gnosisSafeMessage.message.message.operation === 0x1n
		/*
		If we are doing a normal call, we send a transaction from gnosis safe to the callable address
		If we are doing a delegate call, we do a following operation:
			1) move safe (gnosisSafeMessage.verifyingContract.address) -> ORIGINAL_GNOSIS_SAFE
			2) replace safe with GnosisSafeProxyProxy (a contract that delegates everything to ORIGINAL_GNOSIS_SAFE, except calls to `delegateCallExecute`)
			3) call safe (which is our proxyproxy) with `delegateCallExecute(address target, bytes memory callData)`
		*/

		const transactionBase = {
			value: gnosisSafeMessage.message.message.value,
			maxPriorityFeePerGas: 0n,
			maxFeePerGas: 0n,
			type: '1559' as const,
			from: gnosisSafeMessage.verifyingContract.address,
			nonce: 0n,
			chainId: ethereumClientService.getChainId(),
		}

		const transactionWithoutGas = { ...transactionBase, ...isDelegateCall ? {
			to: gnosisSafeMessage.verifyingContract.address,
			input: stringToUint8Array(encodeFunctionCall(GNOSIS_SAFE_DELEGATE_EXECUTE_ABI, 'delegateCallExecute', [addressString(gnosisSafeMessage.to.address), dataStringWith0xStart(gnosisSafeMessage.parsedMessageData.input)]))
		} : {
			to: gnosisSafeMessage.to.address,
			input: gnosisSafeMessage.parsedMessageData.input
		} }
		const simulationState = await getUpdatedSimulationState(ethereumClientService, await buildCurrentSimulationInput())
		if (simulationState.kind === 'passthrough') throw new Error('Failed to fetch simulation state for Gnosis Safe transaction.')
		if (simulationState.value.success === false) throw new JsonRpcResponseError(simulationState.value.jsonRpcError)
		const resolvedSimulationState = simulationState.value
		const getTemporaryAccountOverrides = async () => {
			if (!isDelegateCall) return {}
			let gnosisSafeCode = await getSimulatedCode(ethereumClientService, undefined, { kind: 'simulated', value: resolvedSimulationState }, gnosisSafeMessage.verifyingContract.address)
			if (gnosisSafeCode?.getCodeReturn !== undefined && dataStringWith0xStart(gnosisSafeCode.getCodeReturn) === dataStringWith0xStart(getGnosisSafeProxyProxy())) gnosisSafeCode = await getSimulatedCode(ethereumClientService, undefined, { kind: 'simulated', value: resolvedSimulationState }, ORIGINAL_GNOSIS_SAFE)
			if (gnosisSafeCode?.getCodeReturn === undefined) throw new Error('Failed to simulate gnosis safe transaction. Could not retrieve gnosis safe code.')
			return prepareGnosisSafeDelegateStateOverrides(gnosisSafeMessage.verifyingContract.address, gnosisSafeCode.getCodeReturn)
		}
		const temporaryAccountOverrides = await getTemporaryAccountOverrides()
		const gasLimit = gnosisSafeMessage.message.message.baseGas !== 0n ? {
			gas: gnosisSafeMessage.message.message.baseGas
		} : await (async () => {
			const estimateGas = await simulateEstimateGasFromInput(ethereumClientService, undefined, toResolvedSimulationInput(simulationInput), transactionWithoutGas, undefined, temporaryAccountOverrides)
			if ('error' in estimateGas) throw new Error(estimateGas.error.message)
			return { gas: estimateGas.gas }
		})()
		const transaction = { ...transactionWithoutGas, gas: gasLimit.gas }
		const metaTransaction: PreSimulationTransaction = {
			signedTransaction: mockSignTransaction(transaction),
			website: gnosisSafeMessage.website,
			created: new Date(),
			originalRequestParameters: { method: 'eth_sendTransaction', params: [transaction] },
			transactionIdentifier: gnosisSafeMessage.messageIdentifier,
		}
		const [simulationStateAfterGnosisSafeMetaTransaction, gnosisSafeSignatureRequirement] = await Promise.all([
			appendTransactionToInputAndSimulate(ethereumClientService, undefined, simulationInput, [metaTransaction], undefined, temporaryAccountOverrides),
			getGnosisSafeSignatureRequirement(ethereumClientService, simulationInput, gnosisSafeMessage.verifyingContract.address, gnosisSafeMessage.activeAddress.address),
		])
		const visualization = await visualizeSimulatorState(simulationStateAfterGnosisSafeMetaTransaction, ethereumClientService, tokenPriceService, undefined)
		return { success: true as const, result: gnosisSafeSignatureRequirement === undefined ? visualization : { ...visualization, gnosisSafeSignatureRequirement } }
	} catch(error) {
		console.warn(error)
		if (error instanceof Error) return returnError(error.message)
		return returnError('Unknown error occured')
	}
}

type SimulationMetadataDependencies = {
	readonly getMetadata?: typeof getMetadataForSimulation
}

export const updateSimulationMetadata = async (ethereum: EthereumClientService, requestAbortController: AbortController | undefined, dependencies: SimulationMetadataDependencies = {}) => {
	const { visualisation: prevState, revision: capturedRevision } = await getStoredPopupVisualisationStateWithRevision()
	if (prevState.simulationState.kind === 'passthrough' || prevState.simulationState.value.success === false) return prevState
	// Metadata can require remote reads; leave the storage lock available for local invalidation.
	let metadata: Awaited<ReturnType<typeof getMetadataForSimulation>>
	try {
		const eventsForEachBlockAndTransactionPromise = silenceChromeUnCaughtPromise(promiseAllMapAbortSafe(
			prevState.simulationState.value.simulatedBlocks, async (block) =>
				promiseAllMapAbortSafe(block.simulatedTransactions,
					async (simulatedTransaction) => simulatedTransaction.ethSimulateV1CallResult.status === 'failure' ? [] : await parseEvents(simulatedTransaction.ethSimulateV1CallResult.logs, identifyAddressWith(ethereum, requestAbortController))
				)
			)
		)
		const parsedInputDataForEachBlockAndTransactionPromise = silenceChromeUnCaughtPromise(promiseAllMapAbortSafe(
			prevState.simulationState.value.simulatedBlocks, async (block) => {
				const transactions = getWebsiteCreatedEthereumTransactions(block.simulatedTransactions)
				return promiseAllMapAbortSafe(transactions, (transaction) =>
					parseInputData({ to: transaction.transaction.to, input: transaction.transaction.input, value: transaction.transaction.value }, identifyAddressWith(ethereum, requestAbortController))
				)
			}
		))
		const events = (await eventsForEachBlockAndTransactionPromise).flat()
		const inputData = (await parsedInputDataForEachBlockAndTransactionPromise).flat()

		metadata = await (dependencies.getMetadata ?? getMetadataForSimulation)(prevState.simulationState.value, lookUpMetadataOnChain(ethereum, requestAbortController), events, inputData)
	} catch (error) {
		if (!isExpectedInfrastructureError(error)) await reportUnexpectedError(error)
		return await getStoredPopupVisualisationState()
	}
	// Any write since the read advances the revision, including progress and results stored under the same simulation ID.
	return await updateStoredPopupVisualisation(async (current, currentRevision) => currentRevision === capturedRevision ? { ...current, ...metadata } : undefined)
}

// Gives every Gnosis Safe execution of the input the executor's call the node runs it as (prepareSafeExecutionSimulationInput). Everything that sends the simulation stack to the node prepares it with this: every simulation through prepareSimulationInputForRpc, the stack export, the Safe transaction preview and the governance execution preview on top of the stack. EthereumClientService.prepareEthSimulateV1Input rejects a Safe execution that wasn't prepared.
export const prepareGnosisSafeExecutionsForRpc = async (simulationInput: SimulationStateInput, ethereum: EthereumClientService) => {
	if (simulationInput.every((block) => block.transactions.length === 0)) return simulationInput
	const parentBlock = await ethereum.getBlock(undefined)
	if (parentBlock === null) throw new Error('The latest block is null')
	// The simulation reads the latest block again. If a newer block arrives in between, the executor's maximum fee of twice the base fee leaves room for the base fee to rise, as EIP-1559 wallets do.
	return await prepareGnosisSafeExecutionSimulationInput(simulationInput, ethereum, parentBlock.number, getSimulatedBlockBaseFeePerGas(parentBlock))
}

// The formation of a transaction with this gas payment that the simulation runs as an executor's call, or undefined for one it runs as itself. The Safe layer owns it (createSafeExecutionCallFormation); confirmTransaction.ts reaches it through this orchestration module, as it does the rest of the Safe execution simulation.
export const getExecutedCallFormation = (ethereum: EthereumClientService, gasPayment: TransactionGasPayment) => gasPayment === 'simulated-safe-executor' ? createGnosisSafeExecutionCallFormation(ethereum) : undefined

export const prepareSimulationInputForRpc = async (simulationInput: SimulationStateInput, ethereum: EthereumClientService) => {
	if (simulationInput.some((block) => block.transactions.some((transaction) => transaction.safeTransaction?.safeTx.message.operation === 1n))) await validateGnosisSafeDelegateSimulationInput(simulationInput, ethereum, await ethereum.getBlockNumber(undefined))
	// Base-fee and nonce repair only rewrite transactions. Signed-message and state-override blocks must still reach the RPC handler, but inspecting them here would run an extra eth_simulateV1 request without any transaction nonce to repair.
	if (simulationInput.every((block) => block.transactions.length === 0)) return simulationInput
	// Before the base-fee repair, whose balance lookups simulate the input up to each transaction, so those lookups run the Safe executions as the executor's calls too.
	simulationInput = await prepareGnosisSafeExecutionsForRpc(simulationInput, ethereum)
	const parentBlock = await ethereum.getBlock(undefined)
	const getBaseFeeFixedInputStateBlocks = async () => {
		if (parentBlock === undefined) return simulationInput
		const baseFeeFixedInputStateBlocks: SimulationStateInputBlock[] = []
		for (const block of simulationInput) {
			const { transactions } = await getBaseFeeAdjustmentBalances(ethereum, undefined, parentBlock, baseFeeFixedInputStateBlocks, block)
			baseFeeFixedInputStateBlocks.push(modifyObject(block, { transactions }))
		}
		return baseFeeFixedInputStateBlocks
	}
	const baseFeeFixedInputStateBlocks = await getBaseFeeFixedInputStateBlocks()
	const nonceFixed = await getNonceFixedSimulationStateInput(ethereum, undefined, baseFeeFixedInputStateBlocks)
	return nonceFixed.nonceFixed ? nonceFixed.simulationStateInput : baseFeeFixedInputStateBlocks
}

export const buildSimulationStateFromPreparedInput = async (preparedSimulationInput: SimulationStateInput, ethereum: EthereumClientService) => {
	return await createSimulationState(ethereum, undefined, preparedSimulationInput)
}

export const buildExecutionSimulationStateFromPreparedInput = async (preparedSimulationInput: SimulationStateInput, ethereum: EthereumClientService): Promise<ExecutionSimulationState> => {
	return await createExecutionSimulationState(ethereum, undefined, preparedSimulationInput)
}

export const createSimulationStateWithNonceAndBaseFeeFixing = async (simulationInput: SimulationStateInput, ethereum: EthereumClientService) => {
	return await buildSimulationStateFromPreparedInput(await prepareSimulationInputForRpc(simulationInput, ethereum), ethereum)
}

type GetProtectorChainReads<Record> = (slicedSimulationState: SimulationState, blockIndex: number, transactionIndex: number) => {
	readonly chainReads: ProtectorChainReads
	readonly getRecord: () => Record
}

export type VisualisationLookups<Record> = MetadataLookups & {
	readonly getDelegationAddressBySender: (simulationStateInput: SimulationStateInput) => Promise<ReadonlyMap<string, AddressBookEntry>>
	readonly estimateTokenPrices: (quoteToken: Erc20TokenEntry, tokens: { address: bigint, decimals: bigint }[]) => Promise<readonly TokenPriceEstimate[]>
	readonly getProtectorChainReads: GetProtectorChainReads<Record>
}

function lookUpVisualisationOnNode<Record>(ethereum: EthereumClientService, tokenPriceService: TokenPriceService, requestAbortController: AbortController | undefined, metadata: MetadataLookups, getProtectorChainReads: GetProtectorChainReads<Record>): VisualisationLookups<Record> {
	return {
		...metadata,
		getDelegationAddressBySender: async (simulationStateInput) => await getDelegationAddressesForSimulation(simulationStateInput, ethereum, requestAbortController, metadata.identifyAddress),
		estimateTokenPrices: async (quoteToken, tokens) => await tokenPriceService.estimateEthereumPricesForTokens(requestAbortController, quoteToken, tokens),
		getProtectorChainReads,
	}
}

export async function visualizeSimulatorStateAndRecordLookups(simulationState: SimulationState, ethereum: EthereumClientService, tokenPriceService: TokenPriceService, requestAbortController: AbortController | undefined): Promise<VisualizedSimulatorState & { readonly recordedVisualisationLookups: RecordedVisualisationLookups }> {
	const onChainLookups = lookUpMetadataOnChain(ethereum, requestAbortController)
	const identification = recordIdentifiedAddresses(onChainLookups.identifyAddress)
	const lookups = lookUpVisualisationOnNode<RecordedProtectorChainReads>(ethereum, tokenPriceService, requestAbortController, { ...onChainLookups, identifyAddress: identification.identifyAddress }, (state) => recordProtectorChainReads(createLiveProtectorChainReads(ethereum, requestAbortController, state)))
	const { visualisation, protectorChainReads, delegationAddressBySender } = await visualizeSimulatorStateWithLookups(simulationState, ethereum.getRpcEntry(), lookups)
	const senderDelegations = Array.from(delegationAddressBySender, ([sender, entry]) => ({ sender: BigInt(sender), delegationAddress: entry.address }))
	return { ...visualisation, recordedVisualisationLookups: { protectorChainReads, identifiedAddressBookEntries: identification.getIdentifiedEntries(), senderDelegations } }
}

export async function visualizeSimulatorState(simulationState: SimulationState, ethereum: EthereumClientService, tokenPriceService: TokenPriceService, requestAbortController: AbortController | undefined): Promise<VisualizedSimulatorState> {
	const lookups = lookUpVisualisationOnNode(ethereum, tokenPriceService, requestAbortController, lookUpMetadataOnChain(ethereum, requestAbortController), (state) => ({
		chainReads: createLiveProtectorChainReads(ethereum, requestAbortController, state),
		getRecord: () => undefined,
	}))
	const { visualisation } = await visualizeSimulatorStateWithLookups(simulationState, ethereum.getRpcEntry(), lookups)
	return visualisation
}

// All chain-dependent lookups come from the caller, so the same visualization can replay a stored run.
export async function visualizeSimulatorStateWithLookups<Record>(simulationState: SimulationState, rpcNetwork: RpcNetwork, lookups: VisualisationLookups<Record>): Promise<{ readonly visualisation: VisualizedSimulatorState, readonly protectorChainReads: readonly (readonly Record[])[], readonly delegationAddressBySender: ReadonlyMap<string, AddressBookEntry> }> {
	const getWeth = async (): Promise<Erc20TokenEntry | undefined> => {
		const wethAddr = getWethForChainId(rpcNetwork.chainId)
		if (wethAddr === undefined) return undefined
		const entry = await lookups.identifyAddress(wethAddr)
		if (entry.type !== 'ERC20') return undefined
		return entry
	}
	const weth = await getWeth()
	const delegationAddressBySender = await lookups.getDelegationAddressBySender(simulationState.simulationStateInput)

	const parsedInputDataForEachBlockAndTransactionPromise = promiseAllMapAbortSafe(
		simulationState.simulationStateInput, async (block) => {
			return await promiseAllMapAbortSafe(block.transactions, async (transaction) =>
				await parseInputData({ to: transaction.signedTransaction.to, input: transaction.signedTransaction.input, value: transaction.signedTransaction.value }, lookups.identifyAddress)
			)
		}
	)

	if (simulationState.success === false) {
		const parsedInputDataForEachBlockAndTransaction = await parsedInputDataForEachBlockAndTransactionPromise
		const updatedMetadata = await getMetadataForSimulation(simulationState, lookups, [], parsedInputDataForEachBlockAndTransaction.flat())
		const refreshedSimulationState = modifyObject(simulationState, { simulationConductedTimestamp: new Date() })

		const visualizedBlocks = await promiseAllMapAbortSafe(simulationState.simulationStateInput, async (block, blockIndex) => {
			const parsedInputDataForBlock = parsedInputDataForEachBlockAndTransaction[blockIndex]
			if (parsedInputDataForBlock === undefined) throw new Error('Block index overflow')

			return {
				visualizedPersonalSignRequests: await promiseAllMapAbortSafe(block.signedMessages, (signedMessage) => silenceChromeUnCaughtPromise(craftPersonalSignPopupMessage(lookups.identifyAddress, signedMessage, simulationState.rpcNetwork))),
				simulatedAndVisualizedTransactions: block.transactions.map((transaction, index): NonSimulatedAndVisualizedTransaction => {
					const removeFromAndToFromSignedTransaction = () => {
						const { from, to, ...otherFields } = transaction.signedTransaction
						return otherFields
					}
					const otherFields = removeFromAndToFromSignedTransaction()
					const parsedInputData = parsedInputDataForBlock[index]
					if (parsedInputData === undefined) throw new Error('Transaction index overflow')
					return {
						...transaction,
						transactionStatus: 'Failed To Simulate',
						error: { code: -1000000, message: 'Could not simulate transaction', decodedErrorMessage: 'Could not simulate transaction' },
						parsedInputData,
						transaction: {
							...getFromAndToMetadata(transaction.signedTransaction, updatedMetadata.addressBookEntries),
							...(delegationAddressBySender.get(addressString(transaction.signedTransaction.from)) !== undefined ? { delegationAddress: delegationAddressBySender.get(addressString(transaction.signedTransaction.from)) } : {}),
							rpcNetwork: simulationState.rpcNetwork,
							...otherFields,
						},
					}
				}),
				blockTimeManipulation: block.blockTimeManipulation,
			}
		})

		return {
			visualisation: {
				addressBookEntries: updatedMetadata.addressBookEntries,
				tokenPriceEstimates: [],
				tokenPriceQuoteToken: weth,
				namedTokenIds: updatedMetadata.namedTokenIds,
				simulationState: refreshedSimulationState,
				visualizedSimulationState: { success: false, jsonRpcError: simulationState.jsonRpcError, visualizedBlocks },
			},
			protectorChainReads: [],
			delegationAddressBySender,
		}
	}

	const metadataRestructure = (metadata: AddressBookEntry & { type: 'ERC20', decimals: bigint }) => ({ address: metadata.address, decimals: metadata.decimals })
	function onlyTokensAndTokensWithKnownDecimals(metadata: AddressBookEntry): metadata is AddressBookEntry & { type: 'ERC20', decimals: `0x${ string }` } {
		return metadata.type === 'ERC20' && metadata.decimals !== undefined && metadata.address !== ETHEREUM_LOGS_LOGGER_ADDRESS
	}

	const eventsForEachBlockAndTransactionPromise = promiseAllMapAbortSafe(simulationState.simulatedBlocks, async (block) =>
		await promiseAllMapAbortSafe(block.simulatedTransactions,
			async (simulatedTransaction) => simulatedTransaction.ethSimulateV1CallResult.status === 'failure' ? [] : await parseEvents(simulatedTransaction.ethSimulateV1CallResult.logs, lookups.identifyAddress)
		)
	)
	// Reads only the address book and bundled metadata, never the node, so a re-label compares destinations with the address book as it is now.
	const loadKnownAddressIndexes = async () => await loadKnownAddressIndexesForChain(rpcNetwork.chainId)
	const protectorsForEachBlockAndTransactionPromise = promiseAllMapAbortSafe(
		simulationState.simulatedBlocks, async (block, blockIndex) => {
			const transactions = getWebsiteCreatedEthereumTransactions(block.simulatedTransactions)
			return await promiseAllMapAbortSafe(transactions, async (transaction, transactionIndex) => {
				const slicedSimulationState = sliceSimulationState(simulationState, blockIndex, transactionIndex)
				const eventsForTransactionPromise = eventsForEachBlockAndTransactionPromise.then((eventsForEachBlock) => {
					const eventsForBlock = eventsForEachBlock[blockIndex]
					const eventsForTransaction = eventsForBlock?.[transactionIndex]
					if (eventsForTransaction === undefined) throw new Error('Transaction event index overflow')
					return eventsForTransaction
				})
				const { chainReads, getRecord } = lookups.getProtectorChainReads(slicedSimulationState, blockIndex, transactionIndex)
				const protectorResults = await runProtectorsForTransaction(transaction.transaction, { chainReads, connectedChainId: rpcNetwork.chainId, identify: lookups.identifyAddress, loadKnownAddressIndexes, eventsPromise: eventsForTransactionPromise })
				return { ...protectorResults, protectorChainReads: getRecord() }
			})
		}
	)

	const eventsForEachBlockAndTransaction = await eventsForEachBlockAndTransactionPromise
	const parsedInputDataForEachBlockAndTransaction = await parsedInputDataForEachBlockAndTransactionPromise
	const updatedMetadata = await getMetadataForSimulation(simulationState, lookups, eventsForEachBlockAndTransaction.flat(), parsedInputDataForEachBlockAndTransaction.flat())

	const tokenPriceEstimatesPromise = weth === undefined ? [] : silenceChromeUnCaughtPromise(lookups.estimateTokenPrices(weth, updatedMetadata.addressBookEntries.filter(onlyTokensAndTokensWithKnownDecimals).map(metadataRestructure)))

	const protectorsForEachBlockAndTransaction = await protectorsForEachBlockAndTransactionPromise

	const tokenPriceEstimates = await tokenPriceEstimatesPromise
	const refreshedSimulationState = modifyObject(simulationState, { simulationConductedTimestamp: new Date() })

	const visualizedBlocks = await promiseAllMapAbortSafe(simulationState.simulatedBlocks, async (block, blockIndex) => {
		const eventsForEachTransaction = eventsForEachBlockAndTransaction[blockIndex]
		const parsedInputDataForBlock = parsedInputDataForEachBlockAndTransaction[blockIndex]
		const protectorsForBlock = protectorsForEachBlockAndTransaction[blockIndex]
		if (eventsForEachTransaction === undefined || parsedInputDataForBlock === undefined || protectorsForBlock === undefined) throw new Error('Block index overflow')
		return {
			visualizedPersonalSignRequests: await promiseAllMapAbortSafe(block.signedMessages, (signedMessage) => silenceChromeUnCaughtPromise(craftPersonalSignPopupMessage(lookups.identifyAddress, signedMessage, simulationState.rpcNetwork))),
			simulatedAndVisualizedTransactions: formSimulatedAndVisualizedTransactions(block.simulatedTransactions, eventsForEachTransaction, simulationState.rpcNetwork, parsedInputDataForBlock, protectorsForBlock, updatedMetadata.addressBookEntries, updatedMetadata.namedTokenIds, updatedMetadata.ens, tokenPriceEstimates, weth, delegationAddressBySender),
			blockTimeManipulation: block.blockTimeManipulation,
		}
	})

	return {
		visualisation: {
			namedTokenIds: updatedMetadata.namedTokenIds,
			addressBookEntries: updatedMetadata.addressBookEntries,
			tokenPriceEstimates,
			tokenPriceQuoteToken: weth,
			simulationState: refreshedSimulationState,
			visualizedSimulationState: { success: true, visualizedBlocks },
		},
		delegationAddressBySender,
		protectorChainReads: protectorsForEachBlockAndTransaction.map((protectorsForBlock) => protectorsForBlock.map(({ protectorChainReads }) => protectorChainReads)),
	}
}
