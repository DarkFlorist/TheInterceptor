import { assertGnosisSafeStackImportLimits, mergeValidatedGnosisSafeStacks, reconcileImportedGnosisSafeTransactionStack } from './gnosisSafeStackImport.js'
import type { EthereumClientService } from '../simulation/services/EthereumClientService.js'
import type { TokenPriceService } from '../simulation/services/priceEstimator.js'
import { assertInterceptorGnosisSafeTransactionPolicy, assertUniqueGnosisSafeTransactionStacks, createGnosisSafeOwnerValidator, getGnosisSafeContractSnapshot } from '../gnosisSafe/gnosisSafeCore.js'
import { getGnosisSafeTransactionStackInvariantViolation } from '../gnosisSafe/gnosisSafeStack.js'
import { GnosisSafeStackExport, type GnosisSafeTransactionStack } from '../types/gnosisSafeTypes.js'
import { checksummedAddress } from '../utils/bigint.js'
import { getErrorMessage } from '../utils/errors.js'
import { startPopupSimulationRefreshInBackground } from './popupSimulationRefreshQueue.js'
import { getGnosisSafeTransactionStacks, updateTransactionState } from './storageVariables.js'

export async function validateGnosisSafeTransactionStackForCurrentContract(ethereum: EthereumClientService, stack: GnosisSafeTransactionStack) {
	assertGnosisSafeStackImportLimits([stack])
	const invariantViolation = getGnosisSafeTransactionStackInvariantViolation(stack)
	if (invariantViolation !== undefined) throw new Error(invariantViolation)
	if (stack.chainId !== ethereum.getChainId()) throw new Error(`Switch Interceptor to chain ${ stack.chainId.toString() } before validating this Gnosis Safe stack.`)
	const { blockNumber, state: safeState } = await getGnosisSafeContractSnapshot(ethereum, stack.safeAddress)
	const reconciledStack = reconcileImportedGnosisSafeTransactionStack(stack, safeState.nonce)
	// Obsolete proposals carry no remaining approval or execution semantics, including after an owner/threshold change.
	if (reconciledStack.transactions.length === 0) return { safeState, reconciledStack: { ...reconciledStack, safeVersion: safeState.version, threshold: safeState.threshold } }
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
	return { safeState, reconciledStack: { ...reconciledStack, transactions: normalizedTransactions } }
}

export async function requestGnosisSafeStackExport(ethereum: EthereumClientService) {
	try {
		const stacks = (await getGnosisSafeTransactionStacks()).filter((stack) =>
			stack.chainId === ethereum.getChainId() && stack.transactions.length > 0
		)
		if (stacks.length === 0) throw new Error('There are no Gnosis Safe proposals to export on the selected chain.')
		assertUniqueGnosisSafeTransactionStacks(stacks)
		assertGnosisSafeStackImportLimits(stacks)
		const exportPayload: GnosisSafeStackExport = {
			name: 'Interceptor Safe Stack',
			version: '1.0.0',
			stacks,
		}
		return {
			method: 'popup_requestSafeStackExport' as const,
			ok: true as const,
			safeStackJson: JSON.stringify(GnosisSafeStackExport.serialize(exportPayload), undefined, '\t'),
		}
	} catch (error) {
		return {
			method: 'popup_requestSafeStackExport' as const,
			ok: false as const,
			message: getErrorMessage(error) ?? 'Failed to export the Gnosis Safe stack.',
		}
	}
}

export async function importGnosisSafeStack(
	ethereum: EthereumClientService,
	tokenPriceService: TokenPriceService,
	request: { readonly data: GnosisSafeStackExport },
) {
	try {
		assertGnosisSafeStackImportLimits(request.data.stacks)
		assertUniqueGnosisSafeTransactionStacks(request.data.stacks)
		const validatedImports: Awaited<ReturnType<typeof validateGnosisSafeTransactionStackForCurrentContract>>[] = []
		for (const stack of request.data.stacks) validatedImports.push(await validateGnosisSafeTransactionStackForCurrentContract(ethereum, stack))
		await updateTransactionState((previousState) => mergeValidatedGnosisSafeStacks(previousState, validatedImports, { kind: 'signatures-only' }))
		await startPopupSimulationRefreshInBackground({ ethereum, tokenPriceService, invalidateOldState: true })
		return { type: 'ImportSafeStackReply' as const, ok: true as const }
	} catch(error) {
		return {
			type: 'ImportSafeStackReply' as const,
			ok: false as const,
			message: getErrorMessage(error) ?? 'Failed to import Gnosis Safe stack.',
		}
	}
}
