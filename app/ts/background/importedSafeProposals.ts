import type { EthereumClientService } from '../simulation/services/EthereumClientService.js'
import type { GnosisSafeTransactionStack } from '../types/gnosisSafeTypes.js'
import type { InterceptorStackOperation, InterceptorTransactionStack } from '../types/visualizer-types.js'
import { assertUniqueGnosisSafeTransactionStacks } from '../gnosisSafe/gnosisSafeCore.js'
import { getGnosisSafeTransactionStackInvariantViolation, mapGnosisSafeTransactionMetadata, mergeGnosisSafeOwnerSignatures, reconcileGnosisSafeTransactionState } from '../gnosisSafe/gnosisSafeStack.js'
import { createGnosisSafeExecutionPreSimulationTransaction } from '../gnosisSafe/gnosisSafeSimulation.js'
import { generate256BitRandomBigInt } from '../utils/bigint.js'
import { validateGnosisSafeTransactionStackForCurrentContract } from './gnosisSafeStackHandlers.js'

// Validate the envelope before any storage mutation. Rebuild the displayed call from the validated proposal rather than trusting it independently of the signed SafeTx.
export async function validateImportedSafeProposals(ethereum: EthereumClientService, stacks: readonly GnosisSafeTransactionStack[], operations: readonly InterceptorStackOperation[]) {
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
	return await Promise.all(stacks.map(async (stack) => ({ ...await validateGnosisSafeTransactionStackForCurrentContract(ethereum, stack), exportedTransactionHashes: stack.transactions.map((transaction) => transaction.safeTxHash) })))
}

export function mergeImportedSafeProposals(
	previous: { readonly interceptorTransactionStack: InterceptorTransactionStack, readonly safeTransactionStacks: readonly GnosisSafeTransactionStack[] },
	validated: Awaited<ReturnType<typeof validateImportedSafeProposals>>,
	operations: readonly InterceptorStackOperation[],
) {
	let state = previous
	for (const { reconciledStack, safeState } of validated) {
		const local = state.safeTransactionStacks.find((stack) => stack.chainId === reconciledStack.chainId && stack.safeAddress === reconciledStack.safeAddress)
		const localEndNonce = local === undefined ? safeState.nonce : local.baseNonce + BigInt(local.transactions.length)
		// The live nonce may have advanced past proposals this recipient ever stored. Retire all known executed proposals and their mirrors before merging the validated incoming stack.
		state = reconcileGnosisSafeTransactionState(state, reconciledStack.chainId, reconciledStack.safeAddress, safeState.nonce > localEndNonce ? localEndNonce : safeState.nonce)
	}
	const stacks = [...state.safeTransactionStacks]
	const importedByHash = new Map(validated.flatMap(({ reconciledStack }) => reconciledStack.transactions.map((transaction) => [transaction.safeTxHash, { stack: reconciledStack, transaction }] as const)))
	const existingHashes = new Set(stacks.flatMap((stack) => stack.transactions.map((transaction) => transaction.safeTxHash)))
	for (const { reconciledStack } of validated) {
		const existingIndex = stacks.findIndex((stack) => stack.chainId === reconciledStack.chainId && stack.safeAddress === reconciledStack.safeAddress)
		const existing = stacks[existingIndex]
		const transactions = [...(existing?.transactions ?? [])]
		for (const imported of reconciledStack.transactions) {
			const index = transactions.findIndex((transaction) => transaction.safeTxHash === imported.safeTxHash)
			const duplicate = transactions[index]
			if (duplicate !== undefined) transactions[index] = { ...duplicate, signatures: mergeGnosisSafeOwnerSignatures(duplicate.signatures, imported.signatures) }
			else {
				// Only locally reviewed proposals may be simulated optimistically without threshold signatures. An imported file cannot grant that approval.
				if (BigInt(imported.signatures.length) < reconciledStack.threshold) throw new Error('A new imported Gnosis Safe proposal requires enough current owner signatures to meet the Safe threshold. Create and review the matching proposal locally before merging partial signatures.')
				const expectedNonce = (existing?.baseNonce ?? reconciledStack.baseNonce) + BigInt(transactions.length)
				if (imported.safeTx.message.nonce !== expectedNonce) throw new Error('The imported Gnosis Safe proposals conflict with the local proposal stack.')
				transactions.push({ ...imported, transactionIdentifier: generate256BitRandomBigInt() })
			}
		}
		if (transactions.length === 0) continue
		const merged = { ...reconciledStack, baseNonce: existing?.baseNonce ?? reconciledStack.baseNonce, transactions }
		if (existingIndex === -1) stacks.push(merged)
		else stacks[existingIndex] = merged
	}
	const metadata = new Map(stacks.flatMap((stack) => stack.transactions.map((transaction) => [transaction.safeTxHash, transaction] as const)))
	const additions = operations.flatMap((operation): InterceptorStackOperation[] => {
		if (operation.type !== 'Transaction') return [operation]
		const source = operation.preSimulationTransaction
		const safeTransaction = source.safeTransaction
		if (safeTransaction === undefined) return [operation]
		const imported = importedByHash.get(safeTransaction.safeTxHash)
		// Proposals already executed on-chain or already present locally need no new operation.
		if (imported === undefined || existingHashes.has(imported.transaction.safeTxHash)) return []
		const transaction = metadata.get(imported.transaction.safeTxHash)
		if (transaction === undefined) throw new Error('Missing imported Gnosis Safe proposal metadata.')
		const canonical = createGnosisSafeExecutionPreSimulationTransaction({ ...source, success: true, transaction: source.signedTransaction, signedTransaction: { ...source.signedTransaction, chainId: imported.stack.chainId } }, {
			safeAddress: imported.stack.safeAddress, safeVersion: imported.stack.safeVersion, threshold: imported.stack.threshold,
			safeTx: transaction.safeTx, safeTxHash: transaction.safeTxHash,
		})
		return [{ type: 'Transaction', preSimulationTransaction: { ...canonical, transactionIdentifier: transaction.transactionIdentifier, safeTransaction: transaction } }]
	})
	return {
		safeTransactionStacks: stacks,
		interceptorTransactionStack: { operations: [...mapGnosisSafeTransactionMetadata(state.interceptorTransactionStack, (transaction) => metadata.get(transaction.safeTxHash) ?? transaction).operations, ...additions] },
	}
}
