import * as funtypes from 'funtypes'
import { EthereumAddress, EthereumBytes32, EthereumQuantity } from './wire-types.js'

export const SafeExecutionTarget = funtypes.ReadonlyObject({ chainId: EthereumQuantity, safeAddress: EthereumAddress, safeTxHash: EthereumBytes32 })
export type SafeExecutionTarget = funtypes.Static<typeof SafeExecutionTarget>
// A submission must carry the account and connection the user actually saw, not just the tab number.
export const SafeExecutionWalletSelection = funtypes.ReadonlyObject({
	tabId: funtypes.Number,
	address: EthereumAddress,
	connectionName: EthereumQuantity,
	ownerGeneration: funtypes.Number,
	signerProviderGeneration: funtypes.Number,
})
export type SafeExecutionWalletSelection = funtypes.Static<typeof SafeExecutionWalletSelection>
export const SafeExecutionWallet = SafeExecutionWalletSelection.And(funtypes.ReadonlyObject({ website: funtypes.String }))
export const SafeExecutionRequest = funtypes.ReadonlyObject({
	method: funtypes.Literal('popup_safeExecution'),
	data: SafeExecutionTarget,
}).And(funtypes.ReadonlyPartial({ wallet: SafeExecutionWalletSelection, retry: funtypes.Boolean }))

export const SafeExecutionStatus = funtypes.Union(
	funtypes.ReadonlyObject({ state: funtypes.Literal('pending') }),
	funtypes.ReadonlyObject({ state: funtypes.Literal('submitted'), transactionHash: EthereumBytes32 }),
	funtypes.ReadonlyObject({ state: funtypes.Literal('error'), message: funtypes.String }),
)
export const SafeExecutionReply = funtypes.ReadonlyObject({ method: funtypes.Literal('popup_safeExecution') }).And(funtypes.Union(
	SafeExecutionStatus,
	funtypes.ReadonlyObject({ state: funtypes.Literal('ready'), wallets: funtypes.ReadonlyArray(SafeExecutionWallet) }).And(funtypes.ReadonlyPartial({ previousError: funtypes.String })),
))
export type SafeExecutionReply = funtypes.Static<typeof SafeExecutionReply>

export const SafeExecutionCommand = funtypes.ReadonlyObject({
	executionId: funtypes.String,
	safeTxHash: EthereumBytes32,
	signerProviderGeneration: funtypes.Number,
	chainId: EthereumQuantity,
	safeAddress: EthereumAddress,
	executor: EthereumAddress,
	data: funtypes.String,
})
export const SafeExecutionCompletion = funtypes.ReadonlyObject({ executionId: funtypes.String, target: SafeExecutionTarget })
