import { generate256BitRandomBigInt } from '../utils/bigint.js'
import type { ImportedSafeProposalReviewApproval } from './importedSafeProposalReview.js'
import type { EthereumClientService } from '../simulation/services/EthereumClientService.js'
import type { GnosisSafeTransactionStack } from '../types/gnosisSafeTypes.js'
import type { InterceptorStackOperation, InterceptorTransactionStack } from '../types/visualizer-types.js'
import { assertUniqueGnosisSafeTransactionStacks } from '../gnosisSafe/gnosisSafeCore.js'
import { getGnosisSafeTransactionStackInvariantViolation } from '../gnosisSafe/gnosisSafeStack.js'
import { createGnosisSafeExecutionPreSimulationTransaction } from '../gnosisSafe/gnosisSafeSimulation.js'
import { assertGnosisSafeStackImportLimits, mergeValidatedGnosisSafeStacks } from '../gnosisSafe/gnosisSafeStackImport.js'
import { validateGnosisSafeTransactionStackForCurrentContract } from '../gnosisSafe/gnosisSafeStackValidation.js'

// Validate the envelope before any storage mutation. Rebuild the displayed call from the validated proposal rather than trusting it independently of the signed SafeTx.
export async function validateImportedSafeProposals(ethereum: EthereumClientService, stacks: readonly GnosisSafeTransactionStack[], operations: readonly InterceptorStackOperation[]) {
	assertGnosisSafeStackImportLimits(stacks)
	assertUniqueGnosisSafeTransactionStacks(stacks)
	const proposals = operations.flatMap((operation) => operation.type === 'Transaction' && operation.preSimulationTransaction.safeTransaction !== undefined ? [operation.preSimulationTransaction.safeTransaction] : [])
	const exported = stacks.flatMap((stack) => stack.transactions)
	if (proposals.length !== exported.length || new Set(proposals.map((proposal) => proposal.safeTxHash)).size !== proposals.length) throw new Error('Every exported Gnosis Safe proposal must have exactly one stack operation.')
	for (const stack of stacks) {
		const violation = getGnosisSafeTransactionStackInvariantViolation(stack)
		if (violation !== undefined) throw new Error(violation)
		const hashes = new Set(stack.transactions.map((transaction) => transaction.safeTxHash))
		const orderedProposals = proposals.filter((proposal) => hashes.has(proposal.safeTxHash))
		if (stack.transactions.some((transaction, index) => transaction.safeTxHash !== orderedProposals[index]?.safeTxHash)) throw new Error('The Gnosis Safe proposals do not match the exported operation order.')
	}
	const validated: (Awaited<ReturnType<typeof validateGnosisSafeTransactionStackForCurrentContract>> & { exportedTransactionHashes: readonly bigint[] })[] = []
	for (const stack of stacks) validated.push({ ...await validateGnosisSafeTransactionStackForCurrentContract(ethereum, stack), exportedTransactionHashes: stack.transactions.map((transaction) => transaction.safeTxHash) })
	return validated
}

export function mergeImportedSafeProposals(
	previous: { readonly interceptorTransactionStack: InterceptorTransactionStack, readonly safeTransactionStacks: readonly GnosisSafeTransactionStack[] },
	validated: Awaited<ReturnType<typeof validateImportedSafeProposals>>,
	operations: readonly InterceptorStackOperation[],
	reviewApproval?: ImportedSafeProposalReviewApproval,
) {
	const prepared = validated.map((entry) => ({ ...entry, reconciledStack: { ...entry.reconciledStack, transactions: entry.reconciledStack.transactions.map((transaction) => ({ ...transaction, websiteOrigin: 'Imported SAFE proposal', transactionIdentifier: generate256BitRandomBigInt() })) } }))
	const draft = mergeValidatedGnosisSafeStacks(previous, prepared, { kind: 'whole-stack' })
	// Every newly introduced proposal requires local review, even if it already has enough owner signatures. Files cannot grant consent.
	const needsReview = draft.newProposals.some((stack) => stack.transactions.some((transaction) => !reviewApproval?.proposalHashes.has(transaction.safeTxHash)))
	// A renewed challenge must cover the complete current draft: no part of a prior attempt was committed, and another page may have removed locally known proposals.
	if (needsReview) return { kind: 'review-required' as const, stacks: draft.newProposals }
	const state = draft.state
	const importedByHash = new Map(validated.flatMap(({ reconciledStack }) => reconciledStack.transactions.map((transaction) => [transaction.safeTxHash, { stack: reconciledStack, transaction }] as const)))
	const metadata = new Map(state.safeTransactionStacks.flatMap((stack) => stack.transactions.map((transaction) => [transaction.safeTxHash, transaction] as const)))
	const representedHashes = new Set(state.interceptorTransactionStack.operations.flatMap((operation) => operation.type === 'Transaction' && operation.preSimulationTransaction.safeTransaction !== undefined ? [operation.preSimulationTransaction.safeTransaction.safeTxHash] : []))
	const additions = operations.flatMap((operation): InterceptorStackOperation[] => {
		if (operation.type !== 'Transaction') return [operation]
		const source = operation.preSimulationTransaction
		const safeTransaction = source.safeTransaction
		if (safeTransaction === undefined) return [operation]
		const imported = importedByHash.get(safeTransaction.safeTxHash)
		// Proposals already executed on-chain or already present locally need no new operation.
		if (imported === undefined || representedHashes.has(imported.transaction.safeTxHash)) return []
		const transaction = metadata.get(imported.transaction.safeTxHash)
		if (transaction === undefined) throw new Error('Missing imported Gnosis Safe proposal metadata.')
		const canonical = createGnosisSafeExecutionPreSimulationTransaction({ ...source, website: { websiteOrigin: 'Imported SAFE proposal', title: undefined, icon: undefined }, originalRequestParameters: { method: 'eth_sendTransaction', params: [{ from: imported.stack.safeAddress, to: transaction.safeTx.message.to, value: transaction.safeTx.message.value, data: transaction.safeTx.message.data }] }, success: true, transaction: source.signedTransaction, signedTransaction: { ...source.signedTransaction, chainId: imported.stack.chainId } }, {
			safeAddress: imported.stack.safeAddress, safeVersion: imported.stack.safeVersion, threshold: imported.stack.threshold,
			safeTx: transaction.safeTx, safeTxHash: transaction.safeTxHash,
		})
		representedHashes.add(transaction.safeTxHash)
		return [{ type: 'Transaction', preSimulationTransaction: { ...canonical, transactionIdentifier: transaction.transactionIdentifier, safeTransaction: { ...transaction, websiteOrigin: canonical.website.websiteOrigin } } }]
	})
	return { kind: 'ready' as const, state: { ...state, interceptorTransactionStack: { operations: [...state.interceptorTransactionStack.operations, ...additions] } } }
}
