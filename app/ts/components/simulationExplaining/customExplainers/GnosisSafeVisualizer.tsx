import { type ReadonlySignal, useComputed, useSignal } from '@preact/signals'
import { getMissingPopupReplyErrorMessage, requestPopupSimulateGnosisSafeTransaction } from '../../../background/backgroundUtils.js'
import type { SimulateExecutionReply } from '../../../types/interceptor-messages.js'
import type { VisualizedPersonalSignRequestGnosisSafeTx } from '../../../types/personal-message-definitions.js'
import type { GnosisSafeSignatureRequirement } from '../../../types/gnosisSafeTypes.js'
import type { RenameAddressCallBack } from '../../../types/user-interface-types.js'
import { AsyncStatusIcon } from '../../subcomponents/AsyncAction.js'
import { ErrorComponent } from '../../subcomponents/Error.js'
import { SmallAddress } from '../../subcomponents/address.js'
import type { EditEnsNamedHashCallBack } from '../../subcomponents/ens.js'
import { Transaction } from '../Transactions.js'
import { useEffect } from 'preact/hooks'
import type { AsyncStates } from '../../../utils/preact-utilities.js'
import { useExecutionSimulation } from '../../hooks/useExecutionSimulation.js'

// The signer provides at most one signature, and none when it is not an owner.
export const signaturesTheSignerProvides = (requirement: GnosisSafeSignatureRequirement) => requirement.signerIsOwner ? 1n : 0n

// The outcome only happens once the Safe has enough owner signatures, so say how many it needs, and when the signer's own signature is not enough on its own, say so. Signatures other owners already gave are not counted: off-chain ones (for example in the Safe Transaction Service) are not part of the signing request, and on-chain approveHash approvals are intentionally not read here either, so the note must not claim that more owners still have to sign: this signature may be the last one needed. Without a requirement (the Safe did not answer its owner reads) nothing is shown.
export const SIGNATURE_ALONE_NOT_ENOUGH_NOTE = 'This signature alone cannot execute this transaction. The Interceptor cannot see signatures that other owners may have already given.'
export function GnosisSafeSignatureRequirementLabel({ requirement }: { requirement: GnosisSafeSignatureRequirement | undefined }) {
	if (requirement === undefined) return <></>
	return <div class = 'gnosis-safe-outcome-panel__signatures'>
		<p class = 'paragraph'>Needs { requirement.threshold.toString() } of { requirement.ownerCount.toString() } owner signatures</p>
		{ requirement.threshold > signaturesTheSignerProvides(requirement) ? <ErrorComponent warning = { true } text = { SIGNATURE_ALONE_NOT_ENOUGH_NOTE } containerStyle = { { margin: '0px' } }/> : <></> }
	</div>
}

type ShowSuccessOrFailureParams = {
	activeAddress: ReadonlySignal<bigint | undefined>
	simulateExecutionReply: ReadonlySignal<SimulateExecutionReply | undefined>
	gnosisSimulationState: AsyncStates
	requestErrorText: string | undefined
	requestToSimulate: () => void
	renameAddressCallBack: RenameAddressCallBack
	editEnsNamedHashCallBack: EditEnsNamedHashCallBack
}

const GNOSIS_SIMULATION_REPLY_MISSING_ERROR = getMissingPopupReplyErrorMessage('Simulating Gnosis Safe execution')

const ShowSuccessOrFailure = ({ simulateExecutionReply, activeAddress, renameAddressCallBack, editEnsNamedHashCallBack, gnosisSimulationState, requestErrorText, requestToSimulate }: ShowSuccessOrFailureParams) => {
	const errorText = useComputed(() => simulateExecutionReply.value?.data.success === false ? simulateExecutionReply.value.data.errorMessage : undefined)
	const rpcErrorText = useComputed(() => simulateExecutionReply.value?.data.success === true && simulateExecutionReply.value.data.result.visualizedSimulationState.success === false ? JSON.stringify(simulateExecutionReply.value.data.result.visualizedSimulationState.jsonRpcError, undefined, 4) : undefined)
	const simTx = useComputed(() => {
		if (simulateExecutionReply.value?.data.success !== true) return undefined
		const visualizedBlocks = simulateExecutionReply.value.data.result.visualizedSimulationState.visualizedBlocks
		const lastBlock = visualizedBlocks[visualizedBlocks.length - 1]
		if (lastBlock === undefined) return undefined
		return lastBlock.simulatedAndVisualizedTransactions[lastBlock.simulatedAndVisualizedTransactions.length - 1]
	})
	const addressMetaData = useComputed(() => {
		if (simulateExecutionReply.value === undefined || simulateExecutionReply.value.data.success === false) return []
		return simulateExecutionReply.value.data.result.addressBookEntries
	})
	const results = useComputed(() => {
		if (simulateExecutionReply.value === undefined || simulateExecutionReply.value.data.success === false || activeAddress.value === undefined) return undefined
		return {
			blockNumber: simulateExecutionReply.value.data.result.simulationState.blockNumber,
			blockTimestamp: simulateExecutionReply.value.data.result.simulationState.blockTimestamp,
			simulationConductedTimestamp: simulateExecutionReply.value.data.result.simulationState.simulationConductedTimestamp,
			simulationStateInput: simulateExecutionReply.value.data.result.simulationState.simulationStateInput,
			addressBookEntries: simulateExecutionReply.value.data.result.addressBookEntries,
			rpcNetwork: simulateExecutionReply.value.data.result.simulationState.rpcNetwork,
			tokenPriceEstimates: simulateExecutionReply.value.data.result.tokenPriceEstimates,
			activeAddress: activeAddress.value,
			visualizedSimulationState: simulateExecutionReply.value.data.result.visualizedSimulationState,
			namedTokenIds: simulateExecutionReply.value.data.result.namedTokenIds,
		}
	})

	if (gnosisSimulationState === 'pending' && simulateExecutionReply.value === undefined) {
		return <div class = 'gnosis-safe-outcome-panel__loading' role = 'status' aria-label = 'Simulating Gnosis Safe transaction'>
			<AsyncStatusIcon state = 'pending' size = '2.5rem'/>
			<span>Simulating Gnosis Safe transaction…</span>
		</div>
	}

	if (simulateExecutionReply.value === undefined) {
		return <div class = 'gnosis-safe-outcome-panel__result'>
			{ requestErrorText === undefined ? <></> : <ErrorComponent text = { requestErrorText }/> }
			<div class = 'gnosis-safe-outcome-panel__empty'>
				<button class = 'btn btn--primary' type = 'button' onClick = { requestToSimulate }>
					Simulate outcome
				</button>
			</div>
		</div>
	}

	if (simulateExecutionReply.value.data.success === false) {
		return <div class = 'gnosis-safe-outcome-panel__result'>
			{ requestErrorText === undefined ? <></> : <ErrorComponent text = { requestErrorText }/> }
			<ErrorComponent text = { errorText }/>
		</div>
	}
	if (simulateExecutionReply.value.data.result.visualizedSimulationState.success === false) {
		return <div class = 'gnosis-safe-outcome-panel__result'>
			{ requestErrorText === undefined ? <></> : <ErrorComponent text = { requestErrorText }/> }
			<ErrorComponent text = { rpcErrorText }/>
		</div>
	}
	if (simTx.value === undefined || activeAddress.value === undefined || results.value === undefined) return <></>

	return <div class = 'gnosis-safe-outcome-panel__result'>
		{ requestErrorText === undefined ? <></> : <ErrorComponent text = { requestErrorText }/> }
		<GnosisSafeSignatureRequirementLabel requirement = { simulateExecutionReply.value.data.result.gnosisSafeSignatureRequirement }/>
		<Transaction
			simTx = { simTx.value }
			simulationAndVisualisationResults = { results.value }
			removeTransactionOrSignedMessage = { undefined }
			activeAddress = { activeAddress }
			renameAddressCallBack = { renameAddressCallBack }
			editEnsNamedHashCallBack = { editEnsNamedHashCallBack }
			addressMetaData = { addressMetaData }
		/>
	</div>
}

type GnosisSafeVisualizerParams = {
	gnosisSafeMessage: VisualizedPersonalSignRequestGnosisSafeTx
	activeAddress: bigint
	renameAddressCallBack: RenameAddressCallBack
	editEnsNamedHashCallBack: EditEnsNamedHashCallBack
}

export function GnosisSafeVisualizer(param: GnosisSafeVisualizerParams) {
	const activeAddress = useSignal<bigint | undefined>(undefined)
	const { reply: simulateExecutionReply, state: simulationState, errorText: requestErrorText, simulate: requestToSimulate, reset } = useExecutionSimulation(
		param.gnosisSafeMessage.messageIdentifier,
		() => requestPopupSimulateGnosisSafeTransaction({ gnosisSafeMessage: param.gnosisSafeMessage }),
		GNOSIS_SIMULATION_REPLY_MISSING_ERROR,
	)
	const outcomeTitleId = `gnosis-safe-outcome-title-${ param.gnosisSafeMessage.messageIdentifier.toString() }`

	useEffect(() => {
		activeAddress.value = param.activeAddress
		reset()
		requestToSimulate()
	}, [param.activeAddress, param.gnosisSafeMessage.messageIdentifier])

	const simulationPending = simulationState.value === 'pending'

	if (activeAddress.value === undefined) return <></>
	return <>
		<div class = 'notification transaction-importance-box'>
			<span class = 'log-table' style = 'justify-content: center; grid-template-columns: auto auto auto'>
				<div class = 'log-cell'> <p class = 'paragraph'>Approves Gnosis Safe</p> </div>
				<div class = 'log-cell'> <SmallAddress addressBookEntry = { param.gnosisSafeMessage.verifyingContract } renameAddressCallBack = { param.renameAddressCallBack } /> </div>
				<div class = 'log-cell'> <p class = 'paragraph'>message</p> </div>
			</span>
		</div>
		<section class = 'gnosis-safe-outcome-panel' aria-labelledby = { outcomeTitleId }>
			<header class = 'gnosis-safe-outcome-panel__header'>
				<h3 class = 'gnosis-safe-outcome-panel__title' id = { outcomeTitleId }>Outcome if approved</h3>
				{ simulateExecutionReply.value === undefined || simulationPending
					? <></>
					: <button class = 'btn btn--outline gnosis-safe-outcome-panel__refresh' type = 'button' onClick = { requestToSimulate }>Refresh simulation</button>
				}
			</header>
			<div class = 'gnosis-safe-outcome-panel__content' aria-live = 'polite' aria-busy = { simulationPending }>
				<ShowSuccessOrFailure
					simulateExecutionReply = { simulateExecutionReply }
					gnosisSimulationState = { simulationState.value }
					requestErrorText = { requestErrorText.value }
					requestToSimulate = { requestToSimulate }
					renameAddressCallBack = { param.renameAddressCallBack }
					editEnsNamedHashCallBack = { param.editEnsNamedHashCallBack }
					activeAddress = { activeAddress }
				/>
			</div>
		</section>
	</>
}
