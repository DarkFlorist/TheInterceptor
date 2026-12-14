import { writeLocalStorage } from '../utils/localStorageWrites.js'
import { getWalletSelectedAccount } from '../utils/activeAddressSelection.js'
import { getSettings } from './settings.js'
import * as funtypes from 'funtypes'
import type { EthereumClientService } from '../simulation/services/EthereumClientService.js'
import type { WebsiteTabConnections } from '../types/user-interface-types.js'
import { SafeExecutionCompletion, SafeExecutionStatus, type SafeExecutionTarget, type SafeExecutionWalletSelection, type SafeExecutionReply } from '../types/safeStackExecution.js'
import type { SignerReply } from '../types/interceptor-messages.js'
import { EthereumBytes32, EthereumQuantity, serialize } from '../types/wire-types.js'
import { getGnosisSafeTransactionStacks, getTabState } from './storageVariables.js'
import { getActiveAddress } from './backgroundUtils.js'
import { validateGnosisSafeTransactionStackForCurrentContract } from '../gnosisSafe/gnosisSafeStackValidation.js'
import { encodeGnosisSafeExecution } from '../gnosisSafe/gnosisSafeExecution.js'
import { validateGnosisSafeDelegateCode } from '../gnosisSafe/gnosisSafeDelegateCalls.js'
import { getConfirmedSignerStateToken, isSignerStateTokenCurrent, doesSignerStateTokenMatchIdentity, sendCallbackToExpectedConfirmedSignerOwner, tabHasApprovedWebsiteConnection, type SignerStateToken } from './signerStateOwnership.js'
import { Semaphore } from '../utils/semaphore.js'
import { captureSimulationModeGuard } from '../utils/simulationModeGuard.js'
import { reportUnexpectedError } from '../utils/errors.js'
import { createGnosisSafeContractValidationFailure, isGnosisSafeContractValidationFailure, isGnosisSafeOwnerValidationFailure } from '../gnosisSafe/gnosisSafeCore.js'

const StoredExecution = funtypes.ReadonlyObject({
	executionId: funtypes.String,
	tabId: funtypes.Number,
	connectionName: EthereumQuantity,
	ownerGeneration: funtypes.Number,
	signerProviderGeneration: funtypes.Number,
	status: SafeExecutionStatus,
})
const executionLock = new Semaphore(1)
const storageKey = (target: SafeExecutionTarget) => `safeExecution_${ target.chainId }_${ target.safeAddress }_${ target.safeTxHash }`
async function readExecution(target: SafeExecutionTarget) {
	const key = storageKey(target)
	const value: unknown = (await browser.storage.local.get(key))[key]
	return value === undefined ? undefined : StoredExecution.parse(value)
}
async function writeExecution(target: SafeExecutionTarget, value: funtypes.Static<typeof StoredExecution>) {
	await writeLocalStorage({ [storageKey(target)]: serialize(StoredExecution, value) })
}

async function getExecutionWallets(connections: WebsiteTabConnections, target: SafeExecutionTarget) {
	const settings = await getSettings()
	if (settings.simulationMode || settings.activeRpcNetwork.chainId !== target.chainId) throw createGnosisSafeContractValidationFailure('Switch to signing mode on the proposal’s chain before executing.')
	const wallets: { tabId: number, address: bigint, website: string, token: SignerStateToken }[] = []
	for (const tabId of connections.keys()) {
		const token = getConfirmedSignerStateToken(connections, tabId)
		if (token === undefined || !tabHasApprovedWebsiteConnection(connections, tabId)) continue
		const tab = await getTabState(tabId)
		const active = await getActiveAddress(settings, tabId)
		const executor = getWalletSelectedAccount(tab)
		if (active?.type !== 'safe' || active.address !== target.safeAddress || !tab.signerConnected || tab.signerChain !== target.chainId || executor === undefined || !tab.signerAccounts.includes(executor) || !isSignerStateTokenCurrent(connections, token)) continue
		wallets.push({ tabId, address: executor, website: tab.website?.websiteOrigin ?? `Tab ${ tabId }`, token })
	}
	return wallets
}

// Only the stack document can reach this handler. Calldata and signatures always come from validated local storage.
export async function requestSafeStackExecution(ethereum: EthereumClientService, connections: WebsiteTabConnections, target: SafeExecutionTarget, selection?: SafeExecutionWalletSelection, retry = false): Promise<SafeExecutionReply> {
	try {
		return await executionLock.execute(async () => {
			const existing = await readExecution(target)
			if (existing !== undefined && existing.status.state !== 'error' && !retry) return { method: 'popup_safeExecution', ...existing.status }
			if (target.chainId !== ethereum.getChainId()) throw createGnosisSafeContractValidationFailure('Switch Interceptor to the proposal’s chain before executing.')
			const wallets = await getExecutionWallets(connections, target)
			const stack = (await getGnosisSafeTransactionStacks()).find((stack) => stack.chainId === target.chainId && stack.safeAddress === target.safeAddress)
			const transaction = stack?.transactions.find((transaction) => transaction.safeTxHash === target.safeTxHash)
			if (stack === undefined || transaction === undefined) throw createGnosisSafeContractValidationFailure('This SAFE proposal is no longer in the local stack.')
			const { blockNumber, safeState, reconciledStack } = await validateGnosisSafeTransactionStackForCurrentContract(ethereum, { ...stack, baseNonce: transaction.safeTx.message.nonce, transactions: [transaction] })
			const validated = reconciledStack.transactions[0]
			if (validated === undefined || validated.safeTx.message.nonce !== safeState.nonce) throw createGnosisSafeContractValidationFailure('Execute SAFE proposals in nonce order. This proposal must match the current on-chain nonce.')
			if (BigInt(validated.signatures.length) < safeState.threshold) throw createGnosisSafeContractValidationFailure(`Collect ${ safeState.threshold } owner signature${ safeState.threshold === 1n ? '' : 's' } before executing this proposal.`)
			await validateGnosisSafeDelegateCode(ethereum, validated.safeTx, blockNumber)
			if (selection === undefined) return { method: 'popup_safeExecution', state: 'ready', wallets: wallets.map(({ token, ...wallet }) => ({ ...wallet, connectionName: token.socket.connectionName, ownerGeneration: token.ownerGeneration, signerProviderGeneration: token.signerProviderGeneration })), ...(existing?.status.state === 'error' ? { previousError: existing.status.message } : {}) }
			const wallet = wallets.find((wallet) => wallet.tabId === selection.tabId && wallet.address === selection.address && doesSignerStateTokenMatchIdentity(wallet.token, selection))
			if (wallet === undefined) throw createGnosisSafeContractValidationFailure('The selected wallet account or connection changed. Refresh and review the gas-paying account again.')
			const guard = captureSimulationModeGuard()
			const record = {
				executionId: crypto.randomUUID(), tabId: selection.tabId, connectionName: wallet.token.socket.connectionName,
				ownerGeneration: wallet.token.ownerGeneration, signerProviderGeneration: wallet.token.signerProviderGeneration,
				status: { state: 'pending' as const },
			}
			await writeExecution(target, record)
			// Check current mode, provider and chain immediately before delivery, after storage and validation.
			const currentWallet = (await getExecutionWallets(connections, target)).find((candidate) => candidate.tabId === selection.tabId && candidate.address === wallet.address && doesSignerStateTokenMatchIdentity(candidate.token, record))
			const delivery = currentWallet === undefined ? undefined : guard.postSignerForwardIfAllowed(() => sendCallbackToExpectedConfirmedSignerOwner(connections, record, {
				method: 'request_safe_execution', result: {
					...target, executionId: record.executionId, signerProviderGeneration: wallet.token.signerProviderGeneration,
					executor: wallet.address, data: encodeGnosisSafeExecution(validated),
				},
			}))
			if (delivery === undefined || !delivery.posted || !delivery.result) {
				await writeExecution(target, { ...record, status: { state: 'error', message: 'Wallet connection or signing mode changed. Reconnect and try again.' } })
				throw createGnosisSafeContractValidationFailure('Wallet connection or signing mode changed. Reconnect and try again.')
			}
			return { method: 'popup_safeExecution', state: 'pending' }
		})
	} catch (error) {
		if (!isGnosisSafeContractValidationFailure(error) && !isGnosisSafeOwnerValidationFailure(error)) await reportUnexpectedError(error)
		if (!(error instanceof Error)) throw error
		return { method: 'popup_safeExecution', state: 'error', message: error.message }
	}
}

// Durable attempt identity prevents another connection or an older attempt from completing this execution.
export async function completeSafeStackExecution(token: SignerStateToken | undefined, reply: SignerReply['params'][0]) {
	const completion = SafeExecutionCompletion.parse(reply.forwardRequest.params)
	await executionLock.execute(async () => {
		const record = await readExecution(completion.target)
		if (record === undefined || record.executionId !== completion.executionId || record.status.state !== 'pending' || token === undefined || !doesSignerStateTokenMatchIdentity(token, record)) return
		const hash = reply.success ? EthereumBytes32.safeParse(reply.reply) : undefined
		const status = reply.success && hash?.success
			? { state: 'submitted' as const, transactionHash: hash.value }
			: { state: 'error' as const, message: reply.success ? 'The wallet returned an invalid transaction hash. Check your wallet before retrying.' : reply.error.message }
		await writeExecution(completion.target, { ...record, status })
	})
}
