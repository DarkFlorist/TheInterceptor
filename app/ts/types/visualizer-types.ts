import { GnosisSafeMessageReview } from './gnosisSafeReview.js'

import * as funtypes from 'funtypes'
import { EthereumAddress, EthereumBytes32, EthereumData, EthereumQuantity, EthereumSendableSignedTransaction, EthereumTimestamp, EthereumUnsignedTransaction } from './wire-types.js'
import type { RenameAddressCallBack } from './user-interface-types.js'
import { EthNewFilter, EthSubscribeParams, JsonRpcErrorResponse, OriginalSendRequestParameters, SendRawTransactionParams, SendTransactionParams } from './JsonRpc-types.js'
import { InterceptedRequest, WebsiteSocket } from '../utils/requests.js'
import { AddressBookEntry, type Erc721Entry, Erc20TokenEntry, IncompleteAddressBookEntry } from './addressBookTypes.js'
import { Website } from './websiteAccessTypes.js'
import { VisualizedPersonalSignRequest } from './personal-message-definitions.js'
import { RpcNetwork } from './rpc.js'
import { SignMessageParams } from './jsonRpc-signing-types.js'
import type { TransactionOrMessageIdentifier } from './interceptor-messages.js'
import { EthSimulateV1BlockHeader, EthSimulateV1CallResult, EthSimulateV1Params, StateOverrides } from './ethSimulate-types.js'
import type { EditEnsNamedHashCallBack } from '../components/subcomponents/ens.js'
import { EnrichedEthereumEventWithMetadata, EnrichedEthereumInputData } from './EnrichedEthereumData.js'
import type { ReadonlySignal } from '@preact/signals'
import { DecodedError, ErrorWithCodeAndOptionalData, TransactionCreationError } from './error.js'
import { GnosisSafeTransactionStacks, GnosisSafeStackTransaction } from './gnosisSafeTypes.js'

export type TokenBalancesAfter = funtypes.Static<typeof TokenBalancesAfter>
export const TokenBalancesAfter = funtypes.ReadonlyArray(funtypes.ReadonlyObject({
	token: EthereumAddress,
	tokenId: funtypes.Union(EthereumQuantity, funtypes.Undefined),
	owner: EthereumAddress,
	balance: funtypes.Union(EthereumQuantity, funtypes.Undefined),
}))

export type TokenPriceEstimate = funtypes.Static<typeof TokenPriceEstimate>
export const TokenPriceEstimate = funtypes.ReadonlyObject({
	token: funtypes.ReadonlyObject({
		address: EthereumAddress,
		decimals: EthereumQuantity
	}),
	quoteToken: funtypes.ReadonlyObject({
		address: EthereumAddress,
		decimals: EthereumQuantity
	}),
	price: EthereumQuantity
})

export type BlockTimeManipulationDeltaUnit = funtypes.Static<typeof BlockTimeManipulationDeltaUnit>
export const BlockTimeManipulationDeltaUnit = funtypes.Union(
	funtypes.Literal('Seconds'),
	funtypes.Literal('Minutes'),
	funtypes.Literal('Hours'),
	funtypes.Literal('Days'),
	funtypes.Literal('Weeks'),
	funtypes.Literal('Months'),
	funtypes.Literal('Years')
)
export type BlockTimeManipulation = funtypes.Static<typeof BlockTimeManipulation>
export const BlockTimeManipulation = funtypes.Union(
	funtypes.ReadonlyObject({
		type: funtypes.Literal('AddToTimestamp'),
		deltaToAdd: EthereumQuantity,
		deltaUnit: BlockTimeManipulationDeltaUnit,
	}),
	funtypes.ReadonlyObject({
		type: funtypes.Literal('SetTimetamp'),
		timeToSet: EthereumQuantity,
	}),
)

export type BlockTimeManipulationWithNoDelay = funtypes.Static<typeof BlockTimeManipulationWithNoDelay>
export const BlockTimeManipulationWithNoDelay = funtypes.Union(
	BlockTimeManipulation,
	funtypes.ReadonlyObject({
		type: funtypes.Literal('No Delay'),
	}),
)

export type TransactionSimulationOptions = funtypes.Static<typeof TransactionSimulationOptions>
// Earlier versions also stored simulateWithZeroBaseFee here, true for Safe proposals. Parsing drops it from a stored or imported stack, so every stacked transaction runs in a block with the real base fee.
export const TransactionSimulationOptions = funtypes.ReadonlyObject({
	requiredChainId: EthereumQuantity,
}).And(funtypes.ReadonlyPartial({
	// The transaction is a Gnosis Safe's own call. The simulator runs it the way the Safe runs it on-chain: an executor account calls the Safe's execTransaction and pays real fees (safe/safeExecutionSimulation.ts).
	executeThroughSafe: funtypes.Literal(true),
}))

export type NonSimulatedAndVisualizedTransactionBase = funtypes.Static<typeof NonSimulatedAndVisualizedTransactionBase>
export const NonSimulatedAndVisualizedTransactionBase = funtypes.ReadonlyObject({
	website: Website,
	created: EthereumTimestamp,
	parsedInputData: EnrichedEthereumInputData,
	transactionIdentifier: EthereumQuantity,
	originalRequestParameters: funtypes.Union(SendTransactionParams, SendRawTransactionParams),
	transactionStatus: funtypes.Literal('Failed To Simulate'),
	error: DecodedError
}).And(funtypes.ReadonlyPartial({
	safeTransaction: GnosisSafeStackTransaction,
	simulationOptions: TransactionSimulationOptions,
}))

// The chain state the protectors read for a simulated transaction besides its simulation result: whether an address had code where the transaction ran ('unverified' when that read failed), and the node's gas price. Recorded with the run, so an address-book re-label can run the protectors again without simulating.
export type RecordedProtectorChainReads = funtypes.Static<typeof RecordedProtectorChainReads>
export const RecordedProtectorChainReads = funtypes.ReadonlyObject({
	addressCode: funtypes.ReadonlyArray(funtypes.ReadonlyObject({
		address: EthereumAddress,
		code: funtypes.Union(funtypes.Literal('present'), funtypes.Literal('absent'), funtypes.Literal('unverified')),
	})),
}).And(funtypes.ReadonlyPartial({
	gasPrice: EthereumQuantity,
}))

// What a simulation run recorded of its lookups, kept with the stored run in background storage only: the sender delegations, the protector chain reads of each transaction, by block (none for a failed simulation, which runs no protectors), and every entry its address lookups resolved from the address book, bundled metadata or the chain. An address-book re-label replays it instead of making those lookups (storedRunVisualisation.ts). Popup reads and publications project it out before serialization.
export type RecordedVisualisationLookups = funtypes.Static<typeof RecordedVisualisationLookups>
export const RecordedVisualisationLookups = funtypes.ReadonlyObject({
	protectorChainReads: funtypes.ReadonlyArray(funtypes.ReadonlyArray(RecordedProtectorChainReads)),
	identifiedAddressBookEntries: funtypes.ReadonlyArray(AddressBookEntry),
}).And(funtypes.ReadonlyPartial({
	senderDelegations: funtypes.ReadonlyArray(funtypes.ReadonlyObject({ sender: EthereumAddress, delegationAddress: EthereumAddress })),
}))

export type SimulatedAndVisualizedTransactionBase = funtypes.Static<typeof SimulatedAndVisualizedTransactionBase>
export const SimulatedAndVisualizedTransactionBase = funtypes.Intersect(
	funtypes.ReadonlyObject({
		website: Website,
		created: EthereumTimestamp,
		parsedInputData: EnrichedEthereumInputData,
		transactionIdentifier: EthereumQuantity,
		originalRequestParameters: funtypes.Union(SendTransactionParams, SendRawTransactionParams),
		tokenBalancesAfter: TokenBalancesAfter,
		tokenPriceEstimates: funtypes.ReadonlyArray(TokenPriceEstimate),
		tokenPriceQuoteToken: funtypes.Union(Erc20TokenEntry, funtypes.Undefined),
		gasSpent: EthereumQuantity,
		realizedGasPrice: EthereumQuantity,
		quarantine: funtypes.Boolean,
		quarantineReasons: funtypes.ReadonlyArray(funtypes.String),
		events: funtypes.ReadonlyArray(EnrichedEthereumEventWithMetadata),
	}).And(funtypes.ReadonlyPartial({
		safeTransaction: GnosisSafeStackTransaction,
		simulationOptions: TransactionSimulationOptions,
	})),
	funtypes.Union(
		funtypes.ReadonlyObject({
			transactionStatus: funtypes.Literal('Transaction Succeeded'),
		}),
		funtypes.ReadonlyObject({
			transactionStatus: funtypes.Literal('Transaction Failed'),
			error: DecodedError
		})
	)
)

export type ProtectorResults = funtypes.Static<typeof ProtectorResults>
export const ProtectorResults = funtypes.ReadonlyObject( {
	quarantine: funtypes.Boolean,
	quarantineReasons: funtypes.ReadonlyArray(funtypes.String),
})

export type PreSimulationTransaction = funtypes.Static<typeof PreSimulationTransaction>
export const PreSimulationTransaction = funtypes.ReadonlyObject({
	signedTransaction: EthereumSendableSignedTransaction,
	website: Website,
	created: EthereumTimestamp,
	originalRequestParameters: funtypes.Union(SendTransactionParams, SendRawTransactionParams),
	transactionIdentifier: EthereumQuantity,
}).And(funtypes.ReadonlyPartial({
	safeTransaction: GnosisSafeStackTransaction,
	simulationOptions: TransactionSimulationOptions,
}))

/**
 * A transaction of a simulation input, which prepareSimulationInputForRpc may give the call the node runs in place of signedTransaction: for a Gnosis Safe execution, the executor's execTransaction call (prepareSafeExecutionSimulationInput). signedTransaction stays the Safe's own call, which the dialog shows and the protectors check.
 * Only the preparation sets executedTransaction. The simulation stack, its imports and pending transactions hold PreSimulationTransaction, whose parser drops the field, so no stored or imported transaction can run a call other than the one it shows.
 */
export type SimulationInputTransaction = funtypes.Static<typeof SimulationInputTransaction>
export const SimulationInputTransaction = PreSimulationTransaction.And(funtypes.ReadonlyPartial({
	executedTransaction: EthereumSendableSignedTransaction,
}))

// Whether the node runs a transaction as an executedTransaction in place of its signedTransaction. It is the domain decision, read from the stored transaction; the RPC client sees it only as the executedCallAuthorized marker that toSimulationStateInputMinimalTransaction projects from it, and EthereumClientService.prepareEthSimulateV1Input requires an executedTransaction exactly when that marker is set. Only Gnosis Safe executions do: a Safe proposal (safeTransaction), which runs the SafeTx it holds, and a Safe's own call marked executeThroughSafe.
export const authorizesExecutedCall = (transaction: Pick<PreSimulationTransaction, 'safeTransaction' | 'simulationOptions'>) => transaction.safeTransaction !== undefined || transaction.simulationOptions?.executeThroughSafe === true

export type SimulatedTransaction = funtypes.Static<typeof SimulatedTransaction>
export const SimulatedTransaction = funtypes.ReadonlyObject({
	realizedGasPrice: EthereumQuantity,
	preSimulationTransaction: PreSimulationTransaction,
	ethSimulateV1CallResult: EthSimulateV1CallResult,
	tokenBalancesAfter: TokenBalancesAfter,
})

export type WebsiteCreatedEthereumTransaction = funtypes.Static<typeof WebsiteCreatedEthereumTransaction>
export const WebsiteCreatedEthereumTransaction = funtypes.ReadonlyObject({
	website: Website,
	created: EthereumTimestamp,
	originalRequestParameters: OriginalSendRequestParameters,
	transactionIdentifier: EthereumQuantity,
	success: funtypes.Literal(true),
	transaction: EthereumUnsignedTransaction,
}).And(funtypes.ReadonlyPartial({
	signedTransaction: EthereumSendableSignedTransaction,
	// Carried into the pre-simulation transaction, both for the confirmation simulation and on the simulation stack.
	simulationOptions: TransactionSimulationOptions,
}))

/**
 * Who pays a transaction's fees, which decides how formEthSendTransaction forms it:
 * - 'transaction-sender': the sender, whose balance limits the fees.
 * - 'external-executor': an executor outside the simulation, for a direct Gnosis Safe execution in signing mode. The transaction is formed without fees.
 * - 'simulated-safe-executor': the executor the simulation runs a Gnosis Safe's own call through (safe/safeExecutionSimulation.ts), for a Safe proposal or a Safe's transaction in simulation mode. The Safe's call is formed without fees, its gas is estimated as the executor's execTransaction call, and it is marked to run through the Safe.
 */
export type TransactionGasPayment = 'transaction-sender' | 'external-executor' | 'simulated-safe-executor'

export type FailedToCreateWebsiteCreatedEthereumTransaction = funtypes.Static<typeof FailedToCreateWebsiteCreatedEthereumTransaction>
export const FailedToCreateWebsiteCreatedEthereumTransaction = funtypes.ReadonlyObject({
	website: Website,
	created: EthereumTimestamp,
	originalRequestParameters: OriginalSendRequestParameters,
	transactionIdentifier: EthereumQuantity,
	success: funtypes.Literal(false),
	error: TransactionCreationError
})

export type WebsiteCreatedEthereumTransactionOrFailed = funtypes.Static<typeof WebsiteCreatedEthereumTransactionOrFailed>
export const WebsiteCreatedEthereumTransactionOrFailed = funtypes.Union(WebsiteCreatedEthereumTransaction, FailedToCreateWebsiteCreatedEthereumTransaction)

export type SignedMessageTransaction = funtypes.Static<typeof SignedMessageTransaction>
export const SignedMessageTransaction = funtypes.ReadonlyObject({
	website: Website,
	created: EthereumTimestamp,
	fakeSignedFor: EthereumAddress,
	originalRequestParameters: SignMessageParams,
	request: InterceptedRequest,
	simulationMode: funtypes.Boolean,
	messageIdentifier: EthereumQuantity,
}).And(funtypes.ReadonlyPartial({
	// Safe message review is normalized at admission and persisted independently of the transport envelope.
	safeMessageReview: GnosisSafeMessageReview,
	// Older persisted stacks predate the distinction between the active Safe and its simulation signer.
	activeAddress: EthereumAddress,
	// Full origin (`scheme://host[:port]`) of the requesting frame at request time, derived by getFrameOrigins together with `website.websiteOrigin`; it is not on `Website` because `websiteOrigin` is the scheme-less key that website access settings are persisted under. It is missing from records stored before it was recorded, from imported simulation stacks (importSimulationStack drops it because the extension never saw that frame) and when the frame had already disconnected, and getSiweQuarantineReasons then flags a sign-in message instead of comparing hosts alone.
	requestOrigin: funtypes.String,
}))

export type SimulationStateInputBlock = funtypes.Static<typeof SimulationStateInputBlock>
export const SimulationStateInputBlock = funtypes.ReadonlyObject({
	stateOverrides: StateOverrides,
	transactions: funtypes.ReadonlyArray(SimulationInputTransaction),
	signedMessages: funtypes.ReadonlyArray(SignedMessageTransaction),
	blockTimeManipulation: BlockTimeManipulation,
	simulateWithZeroBaseFee: funtypes.Boolean,
})

export type SimulationStateInput = funtypes.Static<typeof SimulationStateInput>
export const SimulationStateInput = funtypes.ReadonlyArray(SimulationStateInputBlock)

export type SimulationStateInputMinimalDataBlock = funtypes.Static<typeof SimulationStateInputMinimalDataBlock>
export const SimulationStateInputMinimalDataBlock = funtypes.ReadonlyObject({
	stateOverrides: StateOverrides,
	transactions: funtypes.ReadonlyArray(funtypes.ReadonlyObject({
		signedTransaction: EthereumSendableSignedTransaction,
		// The RPC client only needs whether the executed call is authorized; the Safe layer decides it from both markers (authorizesExecutedCall) when projecting into this input (toSimulationStateInputMinimalTransaction).
		executedCallAuthorized: funtypes.Boolean,
	}).And(funtypes.ReadonlyPartial({ executedTransaction: EthereumSendableSignedTransaction }))),
	signedMessages: funtypes.ReadonlyArray(SignedMessageTransaction),
	blockTimeManipulation: BlockTimeManipulation,
	simulateWithZeroBaseFee: funtypes.Boolean,
})

export type SimulationStateInputMinimalData = funtypes.Static<typeof SimulationStateInputMinimalData>
export const SimulationStateInputMinimalData = funtypes.ReadonlyArray(SimulationStateInputMinimalDataBlock)

// Projects a simulation input transaction into the minimal transaction the RPC client simulates: the calls it sends and the domain decision whether its executed call is authorized, without any Gnosis Safe data.
export const toSimulationStateInputMinimalTransaction = (transaction: SimulationInputTransaction): SimulationStateInputMinimalDataBlock['transactions'][number] => ({
	signedTransaction: transaction.signedTransaction,
	...(transaction.executedTransaction === undefined ? {} : { executedTransaction: transaction.executedTransaction }),
	executedCallAuthorized: authorizesExecutedCall(transaction),
})

export const toSimulationStateInputMinimalData = (simulationStateInput: SimulationStateInput): SimulationStateInputMinimalData => simulationStateInput.map((block) => ({
	stateOverrides: block.stateOverrides,
	transactions: block.transactions.map(toSimulationStateInputMinimalTransaction),
	signedMessages: block.signedMessages,
	blockTimeManipulation: block.blockTimeManipulation,
	simulateWithZeroBaseFee: block.simulateWithZeroBaseFee,
}))

export type SimulationStateBlock = funtypes.Static<typeof SimulationStateBlock>
export const SimulationStateBlock = funtypes.Intersect(
	funtypes.ReadonlyObject({
		stateOverrides: StateOverrides,
		simulatedTransactions: funtypes.ReadonlyArray(SimulatedTransaction),
		signedMessages: funtypes.ReadonlyArray(SignedMessageTransaction),
		blockTimestamp: EthereumTimestamp,
		blockTimeManipulation: BlockTimeManipulation,
		blockBaseFeePerGas: EthereumQuantity,
	}),
	funtypes.ReadonlyPartial({
		blockHeader: EthSimulateV1BlockHeader,
	}),
)

type SimulationStateSuccess = funtypes.Static<typeof SimulationStateSuccess>
const SimulationStateSuccess = funtypes.ReadonlyObject({
	success: funtypes.Literal(true),
	simulationStateInput: SimulationStateInput,
	simulatedBlocks: funtypes.ReadonlyArray(SimulationStateBlock),
	blockNumber: EthereumQuantity,
	blockTimestamp: EthereumTimestamp,
	baseFeePerGas: EthereumQuantity,
	simulationConductedTimestamp: EthereumTimestamp,
	rpcNetwork: RpcNetwork,
})

export type SimulationState = funtypes.Static<typeof SimulationState>
export const SimulationState = funtypes.Union(
	SimulationStateSuccess,
	funtypes.ReadonlyObject({
		success: funtypes.Literal(false),
		simulationStateInput: SimulationStateInput,
		jsonRpcError: funtypes.ReadonlyObject({
			jsonrpc: funtypes.Literal('2.0'),
			id: funtypes.Union(funtypes.String, funtypes.Number),
			error: ErrorWithCodeAndOptionalData
		}),
		blockNumber: EthereumQuantity,
		blockTimestamp: EthereumTimestamp,
		baseFeePerGas: EthereumQuantity,
		simulationConductedTimestamp: EthereumTimestamp,
		rpcNetwork: RpcNetwork,
	})
)

export type PassthroughState = funtypes.Static<typeof PassthroughState>
export const PassthroughState = funtypes.ReadonlyObject({
	kind: funtypes.Literal('passthrough'),
})

export const PASSTHROUGH_STATE: PassthroughState = { kind: 'passthrough' }

export type ResolvedSimulationState = funtypes.Static<typeof ResolvedSimulationState>
export const ResolvedSimulationState = funtypes.Union(
	PassthroughState,
	funtypes.ReadonlyObject({
		kind: funtypes.Literal('simulated'),
		value: SimulationState,
	})
)

export type ResolvedSimulationInput = funtypes.Static<typeof ResolvedSimulationInput>
export const ResolvedSimulationInput = funtypes.Union(
	PassthroughState,
	funtypes.ReadonlyObject({
		kind: funtypes.Literal('simulated'),
		value: SimulationStateInput,
	})
)

export const toResolvedSimulationState = (value: SimulationState): ResolvedSimulationState => ({ kind: 'simulated', value })
export const toResolvedSimulationInput = (value: SimulationStateInput): ResolvedSimulationInput => ({ kind: 'simulated', value })

type SuccessfulSimulationState = Extract<SimulationState, { success: true }>
export type ExecutionSimulatedTransaction = Omit<SimulatedTransaction, 'tokenBalancesAfter'>
export type ExecutionSimulationStateBlock = Omit<SimulationStateBlock, 'simulatedTransactions'> & {
	simulatedTransactions: readonly ExecutionSimulatedTransaction[]
}
type SuccessfulExecutionSimulationState = Omit<SuccessfulSimulationState, 'simulatedBlocks'> & {
	simulatedBlocks: readonly ExecutionSimulationStateBlock[]
}
export type ExecutionSimulationState = Extract<SimulationState, { success: false }> | SuccessfulExecutionSimulationState
export type ResolvedExecutionSimulationState = PassthroughState | { kind: 'simulated', value: ExecutionSimulationState }
export const toResolvedExecutionSimulationState = (value: ExecutionSimulationState): ResolvedExecutionSimulationState => ({ kind: 'simulated', value })

export type TransactionWithAddressBookEntries = funtypes.Static<typeof TransactionWithAddressBookEntries>
export const TransactionWithAddressBookEntries = funtypes.Intersect(
	funtypes.ReadonlyObject({
		from: AddressBookEntry,
		to: funtypes.Union(AddressBookEntry, funtypes.Undefined),
		value: EthereumQuantity,
		input: EthereumData,
		rpcNetwork: RpcNetwork,
		hash: EthereumQuantity,
		gas: EthereumQuantity,
		nonce: EthereumQuantity,
	}).And(funtypes.Partial({
		delegationAddress: AddressBookEntry,
	})),
	funtypes.Union(
		funtypes.ReadonlyObject({
			type: funtypes.Literal('1559'),
			maxFeePerGas: EthereumQuantity,
			maxPriorityFeePerGas: EthereumQuantity,
		}),
		funtypes.ReadonlyObject({
			type: funtypes.Literal('7702'),
			maxFeePerGas: EthereumQuantity,
			maxPriorityFeePerGas: EthereumQuantity,
			authorizationList: funtypes.ReadonlyArray(funtypes.ReadonlyObject({
				chainId: EthereumQuantity,
				address: EthereumAddress,
				nonce: EthereumQuantity,
				r: EthereumQuantity,
				s: EthereumQuantity,
				yParity: funtypes.Union(funtypes.Literal('even'), funtypes.Literal('odd')),
			}).And(funtypes.ReadonlyPartial({
				authority: EthereumAddress,
			}))),
		}),
		funtypes.ReadonlyObject({
			type: funtypes.Literal('4844'),
			maxFeePerGas: EthereumQuantity,
			maxPriorityFeePerGas: EthereumQuantity,
			maxFeePerBlobGas: EthereumQuantity,
			blobVersionedHashes: funtypes.ReadonlyArray(EthereumBytes32),
		}),
		funtypes.ReadonlyObject({ type: funtypes.Union(funtypes.Literal('legacy'), funtypes.Literal('2930')) })
	)
)

export type SimulatedAndVisualizedTransaction = funtypes.Static<typeof SimulatedAndVisualizedTransaction>
export const SimulatedAndVisualizedTransaction = funtypes.Intersect(
	SimulatedAndVisualizedTransactionBase,
	funtypes.ReadonlyObject({ transaction: TransactionWithAddressBookEntries })
)

export type NonSimulatedAndVisualizedTransaction = funtypes.Static<typeof NonSimulatedAndVisualizedTransaction>
export const NonSimulatedAndVisualizedTransaction = funtypes.Intersect(
	NonSimulatedAndVisualizedTransactionBase,
	funtypes.ReadonlyObject({ transaction: TransactionWithAddressBookEntries })
)

export type SimulationAndVisualisationResults = {
	blockNumber: bigint,
	blockTimestamp: Date,
	simulationConductedTimestamp: Date,
	simulationStateInput: SimulationStateInput,
	addressBookEntries: readonly AddressBookEntry[],
	visualizedSimulationState: VisualizedSimulationState,
	rpcNetwork: RpcNetwork,
	tokenPriceEstimates: readonly TokenPriceEstimate[],
	namedTokenIds: readonly NamedTokenId[],
}

export type ResolvedSimulationResults = PassthroughState | { kind: 'simulated', value: SimulationAndVisualisationResults }
export const toResolvedSimulationResults = (value: SimulationAndVisualisationResults): ResolvedSimulationResults => ({ kind: 'simulated', value })

export type TransactionVisualizationParameters = {
	simTx: MaybeSimulatedTransaction
	simulationAndVisualisationResults: SimulationAndVisualisationResults
	removeTransactionOrSignedMessage: ((transactionOrMessageIdentifier: TransactionOrMessageIdentifier) => void) | undefined
	activeAddress: ReadonlySignal<bigint | undefined>
	renameAddressCallBack: RenameAddressCallBack
	addressMetaData: ReadonlySignal<readonly AddressBookEntry[]>
	editEnsNamedHashCallBack: EditEnsNamedHashCallBack
}

export type Erc20TokenBalanceChange = Erc20TokenEntry & {
	changeAmount: bigint
	tokenPriceEstimateQuoteToken: Erc20TokenEntry | undefined
	tokenPriceEstimate: TokenPriceEstimate | undefined
}

export type ERC20TokenApprovalChange = Erc20TokenEntry & {
	approvals: (AddressBookEntry & { change: bigint })[]
}

export type Erc721TokenApprovalChange = {
	tokenId: bigint
	tokenEntry: Erc721Entry
	approvedEntry: AddressBookEntry
}

export type SimulationUpdatingState = funtypes.Static<typeof SimulationUpdatingState>
export const SimulationUpdatingState = funtypes.Union(funtypes.Literal('updating'), funtypes.Literal('done'), funtypes.Literal('failed'))

export type SimulationResultState = funtypes.Static<typeof SimulationResultState>
export const SimulationResultState = funtypes.Union(funtypes.Literal('done'), funtypes.Literal('invalid'), funtypes.Literal('corrupted'))

export type NamedTokenId = funtypes.Static<typeof NamedTokenId>
export const NamedTokenId = funtypes.ReadonlyObject({
	tokenAddress: EthereumAddress,
	tokenId: EthereumQuantity,
	tokenIdName: funtypes.String
})

export type MaybeSimulatedTransaction = funtypes.Static<typeof MaybeSimulatedTransaction>
export const MaybeSimulatedTransaction = funtypes.Union(NonSimulatedAndVisualizedTransaction, SimulatedAndVisualizedTransaction)

export type VisualizedSimulationState = funtypes.Static<typeof VisualizedSimulationState>
export const VisualizedSimulationState = funtypes.Union(
	funtypes.ReadonlyObject({
		success: funtypes.Literal(true),
		visualizedBlocks: funtypes.ReadonlyArray(funtypes.ReadonlyObject({
			simulatedAndVisualizedTransactions: funtypes.ReadonlyArray(SimulatedAndVisualizedTransaction),
			visualizedPersonalSignRequests: funtypes.ReadonlyArray(VisualizedPersonalSignRequest),
			blockTimeManipulation: BlockTimeManipulation
		}))
	}),
	funtypes.ReadonlyObject({
		success: funtypes.Literal(false),
		jsonRpcError: JsonRpcErrorResponse,
		visualizedBlocks: funtypes.ReadonlyArray(funtypes.ReadonlyObject({
			simulatedAndVisualizedTransactions: funtypes.ReadonlyArray(NonSimulatedAndVisualizedTransaction),
			visualizedPersonalSignRequests: funtypes.ReadonlyArray(VisualizedPersonalSignRequest),
			blockTimeManipulation: BlockTimeManipulation
		}))
	})
)

const hasVisualizedSimulationOperations = (visualizedSimulationState: VisualizedSimulationState) => (
	visualizedSimulationState.visualizedBlocks.some((block) =>
		block.simulatedAndVisualizedTransactions.length > 0 || block.visualizedPersonalSignRequests.length > 0
	)
)

const isEmptyVisualizedSimulationState = (visualizedSimulationState: VisualizedSimulationState) => (
	visualizedSimulationState.success === true && !hasVisualizedSimulationOperations(visualizedSimulationState)
)

export const isEmptySimulationAndVisualisationResults = (simulationAndVisualisationResults: SimulationAndVisualisationResults) => (
	isEmptyVisualizedSimulationState(simulationAndVisualisationResults.visualizedSimulationState)
)

const CompleteVisualizedSimulationFields = funtypes.ReadonlyObject({
	addressBookEntries: funtypes.ReadonlyArray(AddressBookEntry),
	tokenPriceEstimates: funtypes.ReadonlyArray(TokenPriceEstimate),
	tokenPriceQuoteToken: funtypes.Union(funtypes.Undefined, Erc20TokenEntry),
	namedTokenIds: funtypes.ReadonlyArray(NamedTokenId),
	simulationState: ResolvedSimulationState,
	simulationUpdatingState: SimulationUpdatingState,
	simulationResultState: SimulationResultState,
	simulationId: funtypes.Number,
	visualizedSimulationState: VisualizedSimulationState,
	numberOfAddressesMadeRich: funtypes.Number,
}).And(funtypes.ReadonlyPartial({
	// How many address-book re-labels replaced this simulation id's metadata; absent, meaning 0, on a simulation's own result. A re-label keeps the simulation id, so this orders same-id results (predatesVisualisation).
	metadataRevision: funtypes.Number,
}))

// Popup codecs reject replay records even if passed through an intermediate object.
export type CompleteVisualizedSimulation = funtypes.Static<typeof CompleteVisualizedSimulation>
export const CompleteVisualizedSimulation = CompleteVisualizedSimulationFields.And(funtypes.ReadonlyPartial({
	recordedVisualisationLookups: funtypes.Never,
}))

// Stored writes must explicitly supply the lookups or specify that there are none. Display projections cannot satisfy this type.
export type StoredCompleteVisualizedSimulation = funtypes.Static<typeof CompleteVisualizedSimulationFields> & {
	readonly recordedVisualisationLookups: RecordedVisualisationLookups | undefined
}

// Older runs and passthrough states omit the lookups on disk.
export const StoredCompleteVisualizedSimulationCodec = CompleteVisualizedSimulationFields.And(funtypes.ReadonlyPartial({
	recordedVisualisationLookups: RecordedVisualisationLookups,
}))

export function toPopupVisualisation({ recordedVisualisationLookups: _recordedLookups, ...visualisation }: funtypes.Static<typeof StoredCompleteVisualizedSimulationCodec>): CompleteVisualizedSimulation {
	return visualisation
}

export const createPassthroughCompleteVisualizedSimulation = (
	simulationId = 0,
	simulationResultState: SimulationResultState = 'corrupted',
	numberOfAddressesMadeRich = 0,
): CompleteVisualizedSimulation & { readonly simulationState: PassthroughState } => ({
	simulationUpdatingState: 'done',
	simulationResultState,
	simulationId,
	simulationState: PASSTHROUGH_STATE,
	addressBookEntries: [],
	tokenPriceEstimates: [],
	tokenPriceQuoteToken: undefined,
	namedTokenIds: [],
	visualizedSimulationState: { success: true, visualizedBlocks: [] },
	numberOfAddressesMadeRich,
})

// Every stored eth_subscribe record shares this shape; only the `type` literal differs, which keeps the persisted union discriminated for exhaustive switches.
const createStoredEthSubscriptionRuntype = <SubscriptionType extends EthSubscribeParams['params'][0]>(type: SubscriptionType) => funtypes.ReadonlyObject({
	type: funtypes.Literal(type),
	subscriptionOrFilterId: funtypes.String,
	params: EthSubscribeParams,
	subscriptionCreatorSocket: WebsiteSocket,
})
const NewHeadsSubscription = createStoredEthSubscriptionRuntype('newHeads')
const SyncingSubscription = createStoredEthSubscriptionRuntype('syncing')

type NewEthfilter = funtypes.Static<typeof NewEthfilter>
const NewEthfilter = funtypes.ReadonlyObject({
	type: funtypes.Literal('eth_newFilter'),
	subscriptionOrFilterId: funtypes.String,
	params: EthNewFilter,
	subscriptionCreatorSocket: WebsiteSocket,
	calledInlastBlock: EthereumQuantity,
})

export type EthereumSubscriptionsAndFilters = funtypes.Static<typeof EthereumSubscriptionsAndFilters>
export const EthereumSubscriptionsAndFilters = funtypes.ReadonlyArray(funtypes.Union(NewEthfilter, NewHeadsSubscription, SyncingSubscription))

export type VisualizedSimulatorState = funtypes.Static<typeof VisualizedSimulatorState>
export const VisualizedSimulatorState = funtypes.ReadonlyObject({
	addressBookEntries: funtypes.ReadonlyArray(AddressBookEntry),
	tokenPriceEstimates: funtypes.ReadonlyArray(TokenPriceEstimate),
	tokenPriceQuoteToken: funtypes.Union(Erc20TokenEntry, funtypes.Undefined),
	namedTokenIds: funtypes.ReadonlyArray(NamedTokenId),
	simulationState: funtypes.Union(SimulationState),
	visualizedSimulationState: VisualizedSimulationState,
})

type ModifyAddressWindowStateError = funtypes.Static<typeof ModifyAddressWindowStateError>
const ModifyAddressWindowStateError = funtypes.Union(funtypes.ReadonlyObject({ message: funtypes.String, blockEditing: funtypes.Boolean }), funtypes.Undefined)

export type ModifyAddressWindowState = funtypes.Static<typeof ModifyAddressWindowState>
export const ModifyAddressWindowState = funtypes.ReadonlyObject({
	windowStateId: funtypes.String,
	incompleteAddressBookEntry: IncompleteAddressBookEntry,
	errorState: ModifyAddressWindowStateError,
})

export type EditEnsNamedHashWindowState = funtypes.Static<typeof EditEnsNamedHashWindowState>
export const EditEnsNamedHashWindowState = funtypes.ReadonlyObject({
	type: funtypes.Union(funtypes.Literal('nameHash'), funtypes.Literal('labelHash')),
	nameHash: EthereumBytes32,
	name: funtypes.Union(funtypes.Undefined, funtypes.String)
})

export type InterceptorStackOperation = funtypes.Static<typeof InterceptorStackOperation>
export const InterceptorStackOperation = funtypes.Union(
	funtypes.ReadonlyObject({
		type: funtypes.Literal('Transaction'),
		preSimulationTransaction: PreSimulationTransaction
	}),
	funtypes.ReadonlyObject({
		type: funtypes.Literal('Message'),
		signedMessageTransaction: SignedMessageTransaction
	}),
	funtypes.ReadonlyObject({
		type: funtypes.Literal('TimeManipulation'),
		blockTimeManipulation: BlockTimeManipulation
	})
)

export type InterceptorTransactionStack = funtypes.Static<typeof InterceptorTransactionStack>
export const InterceptorTransactionStack = funtypes.ReadonlyObject({
	operations: funtypes.ReadonlyArray(InterceptorStackOperation),
})

// How resolving a pending request changed the simulation stack, which decides the view work done once the website has its answer.
export type SimulationStackChange = 'changed' | 'unchanged' | 'safeProposalStored'

export type InterceptorSimulationExport = funtypes.Static<typeof InterceptorSimulationExport>
export const InterceptorSimulationExport = funtypes.ReadonlyObject({
	name: funtypes.Literal('Interceptor Simulation Export'),
	version: funtypes.Literal('1.0.0'),
	eth_simulateV1: EthSimulateV1Params,
	interceptorSimulateStack: InterceptorTransactionStack,
}).And(funtypes.ReadonlyPartial({
	safeTransactionStacks: GnosisSafeTransactionStacks,
}))
