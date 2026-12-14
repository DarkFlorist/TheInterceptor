import type { EthereumClientService } from '../simulation/services/EthereumClientService.js'
import type { GnosisSafeTransactionStack } from '../types/gnosisSafeTypes.js'
import { assertGnosisSafeStackImportLimits, reconcileImportedGnosisSafeTransactionStack } from './gnosisSafeStackImport.js'
import { getGnosisSafeTransactionStackInvariantViolation } from './gnosisSafeStack.js'
import { assertInterceptorGnosisSafeTransactionPolicy, createGnosisSafeOwnerValidator, getGnosisSafeContractSnapshot } from './gnosisSafeCore.js'
import { checksummedAddress } from '../utils/bigint.js'

export async function validateGnosisSafeTransactionStackForCurrentContract(ethereum: EthereumClientService, stack: GnosisSafeTransactionStack) {
	assertGnosisSafeStackImportLimits([stack])
	const invariantViolation = getGnosisSafeTransactionStackInvariantViolation(stack)
	if (invariantViolation !== undefined) throw new Error(invariantViolation)
	if (stack.chainId !== ethereum.getChainId()) throw new Error(`Switch Interceptor to chain ${ stack.chainId.toString() } before validating this Gnosis Safe stack.`)
	const { blockNumber, state: safeState } = await getGnosisSafeContractSnapshot(ethereum, stack.safeAddress)
	const reconciledStack = reconcileImportedGnosisSafeTransactionStack(stack, safeState.nonce)
	// Obsolete proposals carry no remaining approval or execution semantics, including after an owner/threshold change.
	if (reconciledStack.transactions.length === 0) return { blockNumber, safeState, reconciledStack: { ...reconciledStack, safeVersion: safeState.version, threshold: safeState.threshold } }
	const ownerValidator = createGnosisSafeOwnerValidator(ethereum, stack.safeAddress, { blockNumber, state: safeState })
	if (safeState.version !== stack.safeVersion) {
		throw new Error(`Gnosis Safe ${ checksummedAddress(stack.safeAddress) } is now version ${ safeState.version }, but this stack records ${ stack.safeVersion }.`)
	}
	if (safeState.threshold !== stack.threshold) {
		throw new Error(`Gnosis Safe ${ checksummedAddress(stack.safeAddress) } now has threshold ${ safeState.threshold.toString() }, but this stack records ${ stack.threshold.toString() }.`)
	}
	const normalizedTransactions: GnosisSafeTransactionStack['transactions'][number][] = []
	// Sequential validation bounds in-flight RPC work across proposals and owners.
	for (const transaction of reconciledStack.transactions) {
		assertInterceptorGnosisSafeTransactionPolicy(transaction.safeTx)
		if (new Set(transaction.signatures.map((signature) => signature.signer)).size !== transaction.signatures.length) throw new Error('A Gnosis Safe transaction contains duplicate owner signatures.')
		const signatures: GnosisSafeTransactionStack['transactions'][number]['signatures'][number][] = []
		for (const signature of transaction.signatures) signatures.push(await ownerValidator.validateSignature(transaction.safeTxHash, signature.signature, signature.signer))
		normalizedTransactions.push({ ...transaction, signatures })
	}
	return { blockNumber, safeState, reconciledStack: { ...reconciledStack, transactions: normalizedTransactions } }
}

