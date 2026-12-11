import { getErrorMessage } from '../utils/errors.js'
import type { EthereumClientService } from '../simulation/services/EthereumClientService.js'
import type { InterceptorSimulationExport } from '../types/visualizer-types.js'
import { validateImportedSafeProposals } from './importedSafeProposals.js'
import type { InterceptorStackOperation } from '../types/visualizer-types.js'
import { modifyObject } from '../utils/typescript.js'

export type ImportedSimulationStackAdmission =
	| { readonly admitted: true, readonly operations: readonly InterceptorStackOperation[] }
	| { readonly admitted: false, readonly rejection: string }

// Running a transaction through a Gnosis Safe assumes the Safe's owners approved it, which only a confirmation decides (isSimulationModeSafeExecution), so every imported transaction's executeThroughSafe is dropped: a file can never make Interceptor assume an owner approval. A simulation-mode Gnosis Safe stack therefore re-imports as ordinary transactions from the Safe, keeping their recorded hashes like any re-imported transaction (shared-hash cases are tracked in #1713).
const withoutImportedGnosisSafeExecutions = (operations: readonly InterceptorStackOperation[]): readonly InterceptorStackOperation[] => operations.map((operation) => {
	if (operation.type !== 'Transaction') return operation
	const transaction = operation.preSimulationTransaction
	// Works on the executeThroughSafe field itself rather than authorizesExecutedCall: it removes the field, so no imported value of it, whatever authorizesExecutedCall makes of it, survives.
	if (transaction.simulationOptions?.executeThroughSafe === undefined) return operation
	const { executeThroughSafe: _importedExecuteThroughSafe, ...ordinarySimulationOptions } = transaction.simulationOptions
	return modifyObject(operation, { preSimulationTransaction: modifyObject(transaction, { simulationOptions: ordinarySimulationOptions }) })
})

// The extension never saw the frame that requested an imported message, so the request origin claimed by the export file is dropped; getSiweQuarantineReasons then flags an imported sign-in message as having no recorded origin instead of trusting the file. Messages already in the stack keep the origin recorded when they were requested.
const withoutImportedMessageRequestOrigins = (operations: readonly InterceptorStackOperation[]): readonly InterceptorStackOperation[] => operations.map((operation) => {
	if (operation.type !== 'Message') return operation
	const { requestOrigin: _unobservedRequestOrigin, ...signedMessageTransaction } = operation.signedMessageTransaction
	return modifyObject(operation, { signedMessageTransaction })
})

// File admission validates content only. New SAFE proposals are committed separately only after explicit consent from the packaged extension stack page; provider/content-script callers cannot use that privileged channel.
function admitImportedSimulationStackOperations(operations: readonly InterceptorStackOperation[], validatedHashes: ReadonlySet<bigint>): ImportedSimulationStackAdmission {
	// SAFE proposals require a validated companion stack so their signatures and operation metadata stay synchronized.
	if (operations.some((operation) => operation.type === 'Transaction' && operation.preSimulationTransaction.safeTransaction !== undefined && !validatedHashes.has(operation.preSimulationTransaction.safeTransaction.safeTxHash))) {
		return { admitted: false, rejection: 'SAFE proposals require validated companion stacks. Paste the full simulation stack export using Import; use Merge signatures only for proposals already created locally.' }
	}
	return { admitted: true, operations: withoutImportedMessageRequestOrigins(withoutImportedGnosisSafeExecutions(operations)) }
}


// The public import boundary owns validation and admission together; callers cannot accidentally skip companion validation or silently pass an empty default.
export async function admitImportedSimulationStack(ethereum: EthereumClientService, data: InterceptorSimulationExport) {
	let validatedSafeProposals: Awaited<ReturnType<typeof validateImportedSafeProposals>>
	try {
		validatedSafeProposals = data.safeTransactionStacks === undefined ? [] : await validateImportedSafeProposals(ethereum, data.safeTransactionStacks, data.interceptorSimulateStack.operations)
	} catch (error) {
		return { admitted: false as const, rejection: `Invalid Gnosis Safe proposals: ${ getErrorMessage(error) ?? 'Unknown error' }` }
	}
	const admission = admitImportedSimulationStackOperations(data.interceptorSimulateStack.operations, new Set(validatedSafeProposals.flatMap(({ exportedTransactionHashes }) => exportedTransactionHashes)))
	return admission.admitted ? { ...admission, validatedSafeProposals } : admission
}
