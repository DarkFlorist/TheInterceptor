import { validateGnosisSafeTransactionStackForCurrentContract } from '../gnosisSafe/gnosisSafeStackValidation.js'
export { validateGnosisSafeTransactionStackForCurrentContract } from '../gnosisSafe/gnosisSafeStackValidation.js'
import { assertGnosisSafeStackImportLimits, getGnosisSafeStackImportLimitViolation, mergeValidatedGnosisSafeStacks } from '../gnosisSafe/gnosisSafeStackImport.js'
import type { EthereumClientService } from '../simulation/services/EthereumClientService.js'
import type { TokenPriceService } from '../simulation/services/priceEstimator.js'
import { assertUniqueGnosisSafeTransactionStacks, getGnosisSafeTransactionStacksUniquenessViolation } from '../gnosisSafe/gnosisSafeCore.js'
import { GnosisSafeStackExport, type GnosisSafeTransactionStacks } from '../types/gnosisSafeTypes.js'
import { getErrorMessage } from '../utils/errors.js'
import { startPopupSimulationRefreshInBackground } from './popupSimulationRefreshQueue.js'
import { getGnosisSafeTransactionStacks, updateTransactionState } from './requestStateStorage.js'

// Both export formats select the same nonempty, unique, importable SAFE stacks. Storage failures remain unexpected; normal selection rejections are structured data.
export function selectGnosisSafeStacksForExport(ethereum: Pick<EthereumClientService, 'getChainId'>, storedStacks: GnosisSafeTransactionStacks) {
	const stacks = storedStacks.filter((stack) => stack.chainId === ethereum.getChainId() && stack.transactions.length > 0)
	const message = getGnosisSafeTransactionStacksUniquenessViolation(stacks) ?? getGnosisSafeStackImportLimitViolation(stacks)
	return message === undefined ? { ok: true as const, stacks } : { ok: false as const, message }
}

export async function requestGnosisSafeStackExport(ethereum: EthereumClientService) {
	try {
		const selection = selectGnosisSafeStacksForExport(ethereum, await getGnosisSafeTransactionStacks())
		if (!selection.ok) return { method: 'popup_requestSafeStackExport' as const, ...selection }
		const stacks = selection.stacks
		if (stacks.length === 0) return { method: 'popup_requestSafeStackExport' as const, ok: false as const, message: 'There are no Gnosis Safe proposals to export on the selected chain.' }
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
		await updateTransactionState((previousState) => mergeValidatedGnosisSafeStacks(previousState, validatedImports, { kind: 'signatures-only' }).state)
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
