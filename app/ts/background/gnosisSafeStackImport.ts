import type { GnosisSafeTransactionStack, GnosisSafeTransactionStacks } from '../types/gnosisSafeTypes.js'
import type { InterceptorTransactionStack } from '../types/visualizer-types.js'
import { mapGnosisSafeTransactionMetadata, mergeGnosisSafeOwnerSignatures, reconcileGnosisSafeTransactionStack, reconcileGnosisSafeTransactionState, recoverGnosisSafeTransactionStackFromLocalOperations } from '../gnosisSafe/gnosisSafeStack.js'
import { generate256BitRandomBigInt } from '../utils/bigint.js'

export const SAFE_IMPORT_LIMITS = { stacks: 32, transactions: 256, signatures: 512, signaturesPerTransaction: 64, calldataBytes: 4 * 1024 * 1024, signatureCharacters: 1024 * 1024 } as const

// Apply aggregate limits before hashing or contacting the RPC, including empty-stack envelopes.
export function getGnosisSafeStackImportLimitViolation(stacks: GnosisSafeTransactionStacks): string | undefined {
	if (stacks.length > SAFE_IMPORT_LIMITS.stacks) return `SAFE stack sharing exceeds the limit of ${ SAFE_IMPORT_LIMITS.stacks } SAFE stacks.`
	let transactions = 0
	let signatures = 0
	let calldataBytes = 0
	let signatureCharacters = 0
	for (const stack of stacks) for (const transaction of stack.transactions) {
		transactions += 1
		signatures += transaction.signatures.length
		calldataBytes += transaction.safeTx.message.data.length
		if (transactions > SAFE_IMPORT_LIMITS.transactions || signatures > SAFE_IMPORT_LIMITS.signatures || transaction.signatures.length > SAFE_IMPORT_LIMITS.signaturesPerTransaction) return `SAFE stack sharing exceeds count limits (${ SAFE_IMPORT_LIMITS.transactions } proposals, ${ SAFE_IMPORT_LIMITS.signatures } signatures total, ${ SAFE_IMPORT_LIMITS.signaturesPerTransaction } signatures per proposal).`
		for (const signature of transaction.signatures) signatureCharacters += signature.signature.length
		if (calldataBytes > SAFE_IMPORT_LIMITS.calldataBytes || signatureCharacters > SAFE_IMPORT_LIMITS.signatureCharacters) return `SAFE stack sharing exceeds data limits (${ SAFE_IMPORT_LIMITS.calldataBytes / 1024 / 1024 } MiB calldata, ${ SAFE_IMPORT_LIMITS.signatureCharacters / 1024 / 1024 } MiB signature text).`
	}
	return undefined
}

export function assertGnosisSafeStackImportLimits(stacks: GnosisSafeTransactionStacks) {
	const violation = getGnosisSafeStackImportLimitViolation(stacks)
	if (violation !== undefined) throw new Error(violation)
}

// A portable proposal already executed on-chain is obsolete, even if execution advanced beyond everything the sender recorded. Keep the strict reconciliation helper for active proposal creation.
export function reconcileImportedGnosisSafeTransactionStack(stack: GnosisSafeTransactionStack, currentNonce: bigint) {
	const endNonce = stack.baseNonce + BigInt(stack.transactions.length)
	const reconciled = reconcileGnosisSafeTransactionStack(stack, currentNonce > endNonce ? endNonce : currentNonce)
	return reconciled.transactions.length === 0 ? { ...reconciled, baseNonce: currentNonce } : reconciled
}

type TransactionState = { readonly safeTransactionStacks: GnosisSafeTransactionStacks, readonly interceptorTransactionStack: InterceptorTransactionStack }
type StackImport = { readonly reconciledStack: GnosisSafeTransactionStack, readonly safeState: { readonly nonce: bigint } }
type ImportPolicy = { readonly kind: 'signatures-only' } | { readonly kind: 'whole-stack', readonly authorizeNewProposals: (stacks: GnosisSafeTransactionStacks) => void }

// Both import surfaces share nonce cleanup, mirror recovery, signature merging and metadata synchronization. Only whole-stack imports can authorize new proposals.
export function mergeValidatedGnosisSafeStacks(previous: TransactionState, validated: readonly StackImport[], policy: ImportPolicy): TransactionState {
	let state = previous
	for (const { reconciledStack, safeState } of validated) {
		const local = state.safeTransactionStacks.find((stack) => stack.chainId === reconciledStack.chainId && stack.safeAddress === reconciledStack.safeAddress)
		const localEndNonce = local === undefined ? safeState.nonce : local.baseNonce + BigInt(local.transactions.length)
		state = reconcileGnosisSafeTransactionState(state, reconciledStack.chainId, reconciledStack.safeAddress, safeState.nonce > localEndNonce ? localEndNonce : safeState.nonce)
	}
	const stacks = [...state.safeTransactionStacks]
	for (const { reconciledStack } of validated) {
		if (reconciledStack.transactions.length === 0 || stacks.some((stack) => stack.chainId === reconciledStack.chainId && stack.safeAddress === reconciledStack.safeAddress)) continue
		const recovered = recoverGnosisSafeTransactionStackFromLocalOperations(reconciledStack, state.interceptorTransactionStack)
		if (recovered !== undefined) stacks.push(recovered)
	}
	const existingHashes = new Set(stacks.flatMap((stack) => stack.transactions.map((transaction) => transaction.safeTxHash)))
	for (const { reconciledStack } of validated) {
		if (reconciledStack.transactions.length === 0) continue
		const existingIndex = stacks.findIndex((stack) => stack.chainId === reconciledStack.chainId && stack.safeAddress === reconciledStack.safeAddress)
		const existing = stacks[existingIndex]
		if (policy.kind === 'signatures-only') {
			if (existing === undefined) throw new Error('The imported Gnosis Safe stack does not match a locally created Interceptor Gnosis Safe stack.')
			if (reconciledStack.transactions.length > existing.transactions.length || reconciledStack.transactions.some((transaction, index) => transaction.safeTxHash !== existing.transactions[index]?.safeTxHash)) throw new Error('The imported Gnosis Safe transaction list was changed. Only signatures for locally created transactions may be merged.')
		}
		const transactions = [...(existing?.transactions ?? [])]
		for (const imported of reconciledStack.transactions) {
			const index = transactions.findIndex((transaction) => transaction.safeTxHash === imported.safeTxHash)
			const duplicate = transactions[index]
			if (duplicate !== undefined) transactions[index] = { ...duplicate, signatures: mergeGnosisSafeOwnerSignatures(duplicate.signatures, imported.signatures) }
			else {
				const expectedNonce = (existing?.baseNonce ?? reconciledStack.baseNonce) + BigInt(transactions.length)
				if (imported.safeTx.message.nonce !== expectedNonce) throw new Error('The imported Gnosis Safe proposals conflict with the local proposal stack.')
				transactions.push({ ...imported, transactionIdentifier: generate256BitRandomBigInt() })
			}
		}
		const merged = { ...reconciledStack, baseNonce: existing?.baseNonce ?? reconciledStack.baseNonce, transactions }
		if (existingIndex === -1) stacks.push(merged)
		else stacks[existingIndex] = merged
	}
	// Validate the complete draft before requesting consent: a nonce conflict must never issue an unusable review challenge.
	if (policy.kind === 'whole-stack') policy.authorizeNewProposals(validated.map(({ reconciledStack }) => ({ ...reconciledStack, transactions: reconciledStack.transactions.filter((transaction) => !existingHashes.has(transaction.safeTxHash)) })).filter((stack) => stack.transactions.length > 0))
	const metadata = new Map(stacks.flatMap((stack) => stack.transactions.map((transaction) => [transaction.safeTxHash, transaction] as const)))
	return { safeTransactionStacks: stacks, interceptorTransactionStack: mapGnosisSafeTransactionMetadata(state.interceptorTransactionStack, (transaction) => metadata.get(transaction.safeTxHash) ?? transaction) }
}
