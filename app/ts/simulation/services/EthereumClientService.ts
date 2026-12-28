import { EthereumAddress, EthereumSignedTransactionWithBlockData, EthereumQuantity, type EthereumBlockTag, EthereumData, EthereumBlockHeader, EthereumBlockHeaderWithTransactionHashes, type EthereumBytes32, type EthereumSendableSignedTransaction } from '../../types/wire-types.js'
import { alwaysLive, type ClientLiveness } from './clientLiveness.js'
import type { IUnsignedTransaction1559 } from '../../utils/ethereum.js'
import { SYSTEM_ADDRESS, MAX_BLOCK_CACHE, TIME_BETWEEN_BLOCKS } from '../../utils/constants.js'
import { keccak256 } from '../../utils/ethereumPrimitives.js'
import type { IEthereumJSONRpcRequestHandler } from './EthereumJSONRpcRequestHandler.js'
import { addressString, bytes32String } from '../../utils/bigint.js'
import { type BlockCalls, type BlockOverrides, EthSimulateV1Result, type EthSimulateV1Params, type StateOverrides } from '../../types/ethSimulate-types.js'
import { EthGetFeeHistoryResponse, EthGetStorageAtResponse, EthSyncingResponse, EthTransactionReceiptResponse, type FeeHistory, type EthGetLogsRequest, EthGetLogsResponse, type PartialEthereumTransaction } from '../../types/JsonRpc-types.js'
import { recogniseProtocolEthTransferLogs } from './protocolEthTransferLogs.js'
import { getNextBlockTimeStampOverride, getSimulatedBlockBaseFeePerGas } from './simulationBlockParameters.js'
import { simulatePersonalSign } from './simulationPersonalSigning.js'
import { DEFAULT_BLOCK_MANIPULATION } from '../../config/defaults.js'
import { getEcRecoverOverride } from '../../utils/ethereumByteCodes.js'
import * as funtypes from 'funtypes'
import type { RpcEntry } from '../../types/rpc.js'
import type { SimulationStateInputMinimalData, SimulationStateInputMinimalDataBlock } from '../../types/visualizer-types.js'
import type { MessageHashAndSignature } from '../../utils/eip712.js'
import { encodeAbiValues } from '../../utils/abiRuntime.js'
import { getCurrentTimestampString } from '../../utils/time.js'
import { getDelegateFromCode, projectEip7702AuthorizationForRpc } from '../../utils/eip7702Authorization.js'

const parseSignatureHex = (signature: `0x${ string }`) => {
	const stripped = signature.slice(2)
	if (stripped.length !== 130) throw new Error('Unsupported signature length')
	const r: `0x${ string }` = `0x${ stripped.slice(0, 64) }`
	const s: `0x${ string }` = `0x${ stripped.slice(64, 128) }`
	const rawV = Number.parseInt(stripped.slice(128, 130), 16)
	return {
		r,
		s,
		v: BigInt(rawV >= 27 ? rawV : rawV + 27),
		yParity: rawV >= 27 ? rawV - 27 : rawV,
	}
}

export type RpcTransaction = SimulationStateInputMinimalDataBlock['transactions'][number]

// The call the node runs for a transaction: its executedTransaction when the simulation input was prepared with one, otherwise its signedTransaction. signedTransaction stays the call the transaction shows, which transaction lookups and receipts return.
export const getExecutedTransaction = (transaction: RpcTransaction) => transaction.executedTransaction ?? transaction.signedTransaction

// How a simulation input that reached the node breaks the executed-call invariant of prepareEthSimulateV1Input.
export type UnpreparedSimulationInputViolation = 'missing-executed-call' | 'unauthorized-executed-call'
const UNPREPARED_SIMULATION_INPUT_ERROR_NAME = 'UnpreparedSimulationInputError'

// A distinctly named error for an input whose preparation a caller skipped, so it reads apart from a node failure in logs and error reports. A plain Error with a name, not an InterceptorInternalError, so it is still reported as unexpected. The precondition is checked here at runtime rather than encoded in the parameter type, because SimulationStateInputMinimalData is projected from the simulation input at many call sites, so a separate prepared type would have to wrap all of them.
export const createUnpreparedSimulationInputError = (violation: UnpreparedSimulationInputViolation, message: string) => Object.assign(new Error(message), { name: UNPREPARED_SIMULATION_INPUT_ERROR_NAME, violation })

export const isUnpreparedSimulationInputError = (error: unknown): error is Error & { readonly violation: UnpreparedSimulationInputViolation } => error instanceof Error
	&& error.name === UNPREPARED_SIMULATION_INPUT_ERROR_NAME
	&& 'violation' in error
	&& (error.violation === 'missing-executed-call' || error.violation === 'unauthorized-executed-call')

export const getTotalExecutedGasLimit = (transactions: readonly RpcTransaction[]) => transactions.reduce((totalGasLimit, transaction) => totalGasLimit + getExecutedTransaction(transaction).gas, 0n)

const ECRECOVER_ADDRESS = 1n
const ECRECOVER_MOVED_TO_ADDRESS = 0x123456n

const isHexSignature = (value: string): value is `0x${ string }` => value.startsWith('0x')
const encodePackedHash = (messageHashAndSignature: MessageHashAndSignature) => {
	if (!isHexSignature(messageHashAndSignature.signature)) throw new Error('Signature must be hex encoded')
	const sig = parseSignatureHex(messageHashAndSignature.signature)
	const packed = BigInt(keccak256(encodeAbiValues(['bytes32', 'uint8', 'bytes32', 'bytes32'], [messageHashAndSignature.messageHash, sig.v ?? BigInt(sig.yParity), sig.r, sig.s])))
	return packed
}

// set mapping storage mapping() (instructed here: https://docs.soliditylang.org/en/latest/internals/layout_in_storage.html)
const getMappingsMemorySlot = (hash: EthereumBytes32) => keccak256(encodeAbiValues(['bytes32', 'uint256'], [bytes32String(hash), 0n]))

// eth_simulateV1 restores every precompile at the start of each block and a `state` override replaces the account's whole storage, so every block that runs after a simulated signature needs this override built from all signed messages up to that block, not only its own.
export const getSignedMessagesEcRecoverOverride = async (signedMessages: SimulationStateInputMinimalDataBlock['signedMessages']): Promise<StateOverrides> => {
	if (signedMessages.length === 0) return {}
	const signatureSlots = await Promise.all(signedMessages.map(async (sign) => {
		const messageHashAndSignature = await simulatePersonalSign(sign.originalRequestParameters, sign.fakeSignedFor)
		return [getMappingsMemorySlot(encodePackedHash(messageHashAndSignature)), sign.fakeSignedFor] satisfies [string, bigint]
	}))
	return {
		[addressString(ECRECOVER_ADDRESS)]: {
			movePrecompileToAddress: ECRECOVER_MOVED_TO_ADDRESS,
			code: getEcRecoverOverride(),
			state: Object.fromEntries(signatureSlots),
		}
	}
}

const isEcRecoverOverrideAddress = (address: bigint) => address === ECRECOVER_ADDRESS || address === ECRECOVER_MOVED_TO_ADDRESS
const touchesEcRecoverOverrideAddresses = (stateOverrides: StateOverrides) => Object.entries(stateOverrides).some(([address, accountOverride]) => {
	const parsedAddress = EthereumAddress.safeParse(address)
	const movePrecompileToAddress = accountOverride?.movePrecompileToAddress
	return (parsedAddress.success && isEcRecoverOverrideAddress(parsedAddress.value)) || (movePrecompileToAddress !== undefined && isEcRecoverOverrideAddress(movePrecompileToAddress))
})

// Explicit overrides of address 1, 0x123456, or relocations involving either address take precedence over simulated signatures. Applying both would change the caller's requested precompile behavior or make eth_simulateV1 reject the relocation; this is the single collision policy for stack blocks and appended calls.
export const mergeEcRecoverOverridePreservingExplicitPrecompiles = (ecRecoverOverride: StateOverrides, stateOverrides: StateOverrides): StateOverrides => touchesEcRecoverOverrideAddresses(stateOverrides) ? stateOverrides : { ...ecRecoverOverride, ...stateOverrides }

const toEthSimulateCall = (transaction: EthereumSendableSignedTransaction) => {
	const commonFields = {
		type: transaction.type,
		from: transaction.from,
		nonce: transaction.nonce,
		gas: transaction.gas,
		to: transaction.to,
		value: transaction.value,
		input: transaction.input,
	}
	const signatureFields = {
		...('yParity' in transaction ? { yParity: transaction.yParity } : {}),
		...('v' in transaction ? { v: transaction.v } : {}),
		r: transaction.r,
		s: transaction.s,
	}
	switch (transaction.type) {
		case 'legacy': return {
			...commonFields,
			gasPrice: transaction.gasPrice,
			...transaction.chainId !== undefined ? { chainId: transaction.chainId } : {},
			...signatureFields,
		}
		case '2930': return {
			...commonFields,
			chainId: transaction.chainId,
			gasPrice: transaction.gasPrice,
			...transaction.accessList !== undefined ? { accessList: transaction.accessList } : {},
			...signatureFields,
		}
		case '1559': return {
			...commonFields,
			chainId: transaction.chainId,
			maxPriorityFeePerGas: transaction.maxPriorityFeePerGas,
			...transaction.maxFeePerGas === 0n ? {} : { maxFeePerGas: transaction.maxFeePerGas },
			...transaction.accessList !== undefined ? { accessList: transaction.accessList } : {},
			...signatureFields,
		}
		case '4844': return {
			...commonFields,
			chainId: transaction.chainId,
			maxPriorityFeePerGas: transaction.maxPriorityFeePerGas,
			maxFeePerGas: transaction.maxFeePerGas,
			...transaction.accessList !== undefined ? { accessList: transaction.accessList } : {},
			maxFeePerBlobGas: transaction.maxFeePerBlobGas,
			blobVersionedHashes: transaction.blobVersionedHashes,
			...signatureFields,
		}
		case '7702': return {
			...commonFields,
			chainId: transaction.chainId,
			maxPriorityFeePerGas: transaction.maxPriorityFeePerGas,
			maxFeePerGas: transaction.maxFeePerGas,
			...transaction.accessList !== undefined ? { accessList: transaction.accessList } : {},
			authorizationList: transaction.authorizationList.map(projectEip7702AuthorizationForRpc),
			...signatureFields,
		}
		default: {
			const unsupportedTransaction: never = transaction
			throw new Error(`Unsupported transaction type for eth_simulateV1: ${ String(unsupportedTransaction) }`)
		}
	}
}

export { getNextBlockTimeStampOverride } from './simulationBlockParameters.js'

const withTransactionHashes = (block: NonNullable<EthereumBlockHeader>): EthereumBlockHeaderWithTransactionHashes => ({ ...block, transactions: block.transactions.map((transaction) => transaction.hash) })

export type IEthereumClientService = Pick<EthereumClientService, keyof EthereumClientService>
export type PreparedEthSimulateV1InputBlock = {
	readonly inputBlock: SimulationStateInputMinimalDataBlock
	readonly rpcBlockCount: number
}
// A simulation the Interceptor runs for itself names its parent block by tag, so the code check can read the system address at the same block.
type InterceptorEthSimulateV1Request = { readonly method: 'eth_simulateV1', readonly params: readonly [EthSimulateV1Params['params'][0], EthereumBlockTag] }
export type PreparedEthSimulateV1Input = {
	readonly request: InterceptorEthSimulateV1Request
	readonly inputBlocks: readonly PreparedEthSimulateV1InputBlock[]
	// Gas splitting preserves transaction identity and flat inputBlocks order; each RPC-block transaction has one corresponding request call.
	readonly rpcBlocks: readonly SimulationStateInputMinimalDataBlock[]
	readonly blockOverrides: readonly BlockOverrides[]
}
export class EthereumClientService {
	private cachedBlock: EthereumBlockHeader | undefined = undefined
	private cacheRefreshTimer: ReturnType<typeof setTimeout> | undefined = undefined
	private retrievingBlock = false
	private readonly liveness: ClientLiveness
	private retired = false
	private newBlockAttemptCallback: (blockHeader: EthereumBlockHeader, ethereumClientService: EthereumClientService, isNewBlock: boolean) => Promise<void>
	private onErrorBlockCallback: (ethereumClientService: EthereumClientService, error: unknown) => Promise<void>
	private requestHandler
	private rpcEntry
	private systemAddressCodeCheck: { readonly blockNumber: bigint, readonly hasCode: Promise<boolean> } | undefined = undefined

	constructor(requestHandler: IEthereumJSONRpcRequestHandler, newBlockAttemptCallback: (blockHeader: EthereumBlockHeader, ethereumClientService: EthereumClientService, isNewBlock: boolean) => Promise<void>, onErrorBlockCallback: (ethereumClientService: EthereumClientService, error: unknown) => Promise<void>, rpcEntry: RpcEntry, liveness: ClientLiveness = alwaysLive) {
		this.requestHandler = requestHandler
		this.liveness = liveness
		this.newBlockAttemptCallback = newBlockAttemptCallback
		this.onErrorBlockCallback = onErrorBlockCallback
		this.rpcEntry = rpcEntry

		if (this.rpcEntry.httpsRpc !== requestHandler.rpcUrl) throw new Error('The URL values for rpcEntry and requestHander must match')
	}

	public readonly getRpcEntry = () => this.rpcEntry

	// Whether this client's owner still has it installed; a refresh holding a replaced client steps aside. Retirement (isRetired) only stops polling and is set before a replacement is built, so a client whose replacement failed is retired yet still installed.
	public readonly isCurrent = () => this.liveness.isCurrent()

	// The services its owner has installed now, for handing off work that found this client replaced.
	public readonly getInstalledServices = () => this.liveness.installedServices()

	public readonly getNewBlockAttemptCallback = () => this.newBlockAttemptCallback
	public readonly getOnErrorBlockCallback = () => this.onErrorBlockCallback

	public getCachedBlock = () => {
		if (this.cachedBlock === undefined || this.cachedBlock === null) return undefined
		// if the block is older than MAX_BLOCK_CACHE block intervals, invalidate cache
		if ((Date.now() - this.cachedBlock.timestamp.getTime()) > TIME_BETWEEN_BLOCKS * MAX_BLOCK_CACHE * 1000) return undefined
		return this.cachedBlock
	}
	// Retiring is permanent: requests that captured this client keep its RPC methods, but its block polling never restarts.
	public cleanup = () => {
		this.retired = true
		this.setBlockPolling(false)
	}

	public readonly isBlockPolling = () => this.cacheRefreshTimer !== undefined
	public readonly isRetired = () => this.retired

	// Returns whether the client polls now. A client retired by a network switch never polls again, so it refuses.
	public readonly setBlockPolling = (enabled: boolean) => {
		if (enabled && this.retired) return false
		if (enabled && this.cacheRefreshTimer === undefined) {
			const now = Date.now()

			// query block everytime clock hits time % 12 + 7
			this.updateCache()
			const timeToTarget = Math.floor(now / 1000 / TIME_BETWEEN_BLOCKS) * 1000 * TIME_BETWEEN_BLOCKS + 7 * 1000 - now
			this.cacheRefreshTimer = setTimeout(() => { // wait until the clock is just right ( % 12 + 7 ), an then start querying every TIME_BETWEEN_BLOCKS secs
				this.updateCache()
				this.cacheRefreshTimer = setInterval(this.updateCache, TIME_BETWEEN_BLOCKS * 1000)
			}, timeToTarget > 0 ? timeToTarget : timeToTarget + TIME_BETWEEN_BLOCKS * 1000 )
			return true
		}
		if (!enabled) {
			clearTimeout(this.cacheRefreshTimer)
			clearInterval(this.cacheRefreshTimer)
			this.cacheRefreshTimer = undefined
			this.cachedBlock = undefined
			return false
		}
		return enabled
	}

	private readonly updateCache = async () => {
		if (this.retrievingBlock) return
		try {
			this.retrievingBlock = true
			const response = await this.requestHandler.jsonRpcRequest({ method: 'eth_getBlockByNumber', params: ['latest', true] }, undefined, true, 6000)
			if (this.cacheRefreshTimer === undefined) return
			const newBlock = EthereumBlockHeader.parse(response)
			if (newBlock === null) return
			console.info(`${ getCurrentTimestampString() } Current block number: ${ newBlock.number } on ${ this.getRpcEntry().name }`)
			const gotNewBlock = this.cachedBlock?.number !== newBlock.number
			if (gotNewBlock) this.requestHandler.clearCache()
			this.cachedBlock = newBlock
			await this.newBlockAttemptCallback(newBlock, this, gotNewBlock)
		} catch(error: unknown) {
			return await this.onErrorBlockCallback(this, error)
		} finally {
			this.retrievingBlock = false
		}
	}

	public readonly estimateGas = async (data: PartialEthereumTransaction, requestAbortController: AbortController | undefined) => {
		const response = await this.requestHandler.jsonRpcRequest({ method: 'eth_estimateGas', params: [data] }, requestAbortController )
		return EthereumQuantity.parse(response)
	}

	public readonly getStorageAt = async (contract: bigint, slot: bigint, blockTag: EthereumBlockTag, requestAbortController: AbortController | undefined) => {
		const response = await this.requestHandler.jsonRpcRequest({ method: 'eth_getStorageAt', params: [contract, slot, blockTag] }, requestAbortController)
		return EthGetStorageAtResponse.parse(response)
	}

	public readonly getTransactionCount = async (address: bigint, blockTag: EthereumBlockTag, requestAbortController: AbortController | undefined) => {
		const response = await this.requestHandler.jsonRpcRequest({ method: 'eth_getTransactionCount', params: [address, blockTag] }, requestAbortController)
		return EthereumQuantity.parse(response)
	}

	public readonly getTransactionReceipt = async (hash: bigint, requestAbortController: AbortController | undefined) => {
		const response = await this.requestHandler.jsonRpcRequest({ method: 'eth_getTransactionReceipt', params: [hash] }, requestAbortController)
		return EthTransactionReceiptResponse.parse(response)
	}

	public readonly getBalance = async (address: bigint, blockTag: EthereumBlockTag, requestAbortController: AbortController | undefined) => {
		const response = await this.requestHandler.jsonRpcRequest({ method: 'eth_getBalance', params: [address, blockTag] }, requestAbortController)
		return EthereumQuantity.parse(response)
	}

	public readonly getCode = async (address: bigint, blockTag: EthereumBlockTag, requestAbortController: AbortController | undefined) => {
		const response = await this.requestHandler.jsonRpcRequest({ method: 'eth_getCode', params: [address, blockTag] }, requestAbortController)
		return EthereumData.parse(response)
	}

	public readonly getDelegation = async (address: bigint, blockTag: EthereumBlockTag, requestAbortController: AbortController | undefined) => {
		return getDelegateFromCode(await this.getCode(address, blockTag, requestAbortController))
	}

	public async getBlock(requestAbortController: AbortController | undefined, blockTag?: EthereumBlockTag, fullObjects?: true): Promise<EthereumBlockHeader>
	public async getBlock(requestAbortController: AbortController | undefined, blockTag: EthereumBlockTag, fullObjects: false): Promise<EthereumBlockHeaderWithTransactionHashes>
	public async getBlock(requestAbortController: AbortController | undefined, blockTag: EthereumBlockTag, fullObjects: boolean): Promise<EthereumBlockHeaderWithTransactionHashes | EthereumBlockHeader>
	public async getBlock(requestAbortController: AbortController | undefined, blockTag: EthereumBlockTag = 'latest', fullObjects = true): Promise<EthereumBlockHeaderWithTransactionHashes | EthereumBlockHeader> {
		const cached = this.getCachedBlock()
		if (cached && (blockTag === 'latest' || blockTag === cached.number)) return fullObjects ? cached : withTransactionHashes(cached)
		const response = await this.requestHandler.jsonRpcRequest({ method: 'eth_getBlockByNumber', params: [blockTag, fullObjects] }, requestAbortController)
		return fullObjects ? EthereumBlockHeader.parse(response) : EthereumBlockHeaderWithTransactionHashes.parse(response)
	}

	public async getBlockByHash(blockHash: EthereumBytes32, requestAbortController: AbortController | undefined, fullObjects?: true): Promise<EthereumBlockHeader>
	public async getBlockByHash(blockHash: EthereumBytes32, requestAbortController: AbortController | undefined, fullObjects: false): Promise<EthereumBlockHeaderWithTransactionHashes>
	public async getBlockByHash(blockHash: EthereumBytes32, requestAbortController: AbortController | undefined, fullObjects: boolean): Promise<EthereumBlockHeaderWithTransactionHashes | EthereumBlockHeader>
	public async getBlockByHash(blockHash: EthereumBytes32, requestAbortController: AbortController | undefined, fullObjects = true): Promise<EthereumBlockHeaderWithTransactionHashes | EthereumBlockHeader> {
		const cached = this.getCachedBlock()
		if (cached && cached.hash === blockHash) return fullObjects ? cached : withTransactionHashes(cached)
		const response = await this.requestHandler.jsonRpcRequest({ method: 'eth_getBlockByHash', params: [blockHash, fullObjects] }, requestAbortController)
		return fullObjects ? EthereumBlockHeader.parse(response) : EthereumBlockHeaderWithTransactionHashes.parse(response)
	}

	public readonly getChainId = () => this.getRpcEntry().chainId

	public readonly getLogs = async (logFilter: EthGetLogsRequest, requestAbortController: AbortController | undefined) => {
		const response = await this.requestHandler.jsonRpcRequest({ method: 'eth_getLogs', params: [logFilter] }, requestAbortController)
		return EthGetLogsResponse.parse(response)
	}

	public readonly getBlockNumber = async (requestAbortController: AbortController | undefined) => {
		const cached = this.getCachedBlock()
		if (cached) return cached.number
		const response = await this.requestHandler.jsonRpcRequest({ method: 'eth_blockNumber' }, requestAbortController)
		return EthereumQuantity.parse(response)
	}

	public readonly getGasPrice = async(requestAbortController: AbortController | undefined) => {
		const response = await this.requestHandler.jsonRpcRequest({ method: 'eth_gasPrice' }, requestAbortController)
		return EthereumQuantity.parse(response)
	}

	public readonly getMaxPriorityFeePerGas = async(requestAbortController: AbortController | undefined) => {
		const response = await this.requestHandler.jsonRpcRequest({ method: 'eth_maxPriorityFeePerGas' }, requestAbortController)
		return EthereumQuantity.parse(response)
	}

	// Bypass the response cache: it is only cleared when the latest block changes, and a stalled or syncing node's status can change while its latest block does not.
	public readonly getSyncingStatus = async(requestAbortController: AbortController | undefined) => {
		const response = await this.requestHandler.jsonRpcRequest({ method: 'eth_syncing' }, requestAbortController, true)
		return EthSyncingResponse.parse(response)
	}

	public readonly getTransactionByHash = async (hash: bigint, requestAbortController: AbortController | undefined) => {
		const response = await this.requestHandler.jsonRpcRequest({ method: 'eth_getTransactionByHash', params: [hash] }, requestAbortController)
		if (response === null) return null
		return EthereumSignedTransactionWithBlockData.parse(response)
	}

	public readonly call = async (transaction: Partial<Pick<IUnsignedTransaction1559, 'to' | 'from' | 'input' | 'value' | 'maxFeePerGas' | 'maxPriorityFeePerGas' | 'gasLimit' | 'accessList'>>, blockTag: EthereumBlockTag, requestAbortController: AbortController | undefined) => {
		const params = {
			...(transaction.to !== undefined ? { to: transaction.to } : {}),
			...(transaction.from !== undefined ? { from: transaction.from } : {}),
			...(transaction.input !== undefined ? { data: transaction.input } : {}),
			...(transaction.value !== undefined ? { value: transaction.value } : {}),
			...(transaction.maxFeePerGas !== undefined ? { maxFeePerGas: transaction.maxFeePerGas } : {}),
			...(transaction.maxPriorityFeePerGas !== undefined ? { maxPriorityFeePerGas: transaction.maxPriorityFeePerGas } : {}),
			...(transaction.gasLimit !== undefined ? { gas: transaction.gasLimit } : {}),
			...(transaction.accessList !== undefined ? { accessList: transaction.accessList } : {}),
		}
		const response = await this.requestHandler.jsonRpcRequest({ method: 'eth_call', params: [params, blockTag] }, requestAbortController)
		return EthereumData.parse(response)
	}

	public readonly getFeeHistory = async (request: FeeHistory, requestAbortController: AbortController | undefined) => {
		return EthGetFeeHistoryResponse.parse(await this.requestHandler.jsonRpcRequest(request, requestAbortController))
	}

	public readonly ethSimulateV1 = async (blockStateCalls: readonly BlockCalls[], blockTag: EthereumBlockTag, requestAbortController: AbortController | undefined) => {
		const parentBlock = await this.getBlock(requestAbortController)
		if (parentBlock === null) throw new Error('The latest block is null')
		const call: InterceptorEthSimulateV1Request = {
			method: 'eth_simulateV1',
			params: [{
				blockStateCalls: blockStateCalls,
				traceTransfers: true,
				validation: false,
			},
			blockTag === parentBlock.number + 1n ? blockTag - 1n : blockTag
		] }
		return await this.simulateRecognisingEthTransfers(call, requestAbortController)
	}

	// Every simulation the Interceptor runs for itself goes through here, so callers get ETH transfers from ETHEREUM_LOGS_LOGGER_ADDRESS whichever method they use.
	private readonly simulateRecognisingEthTransfers = async (request: InterceptorEthSimulateV1Request, requestAbortController: AbortController | undefined) => {
		const result = EthSimulateV1Result.parse(await this.requestHandler.jsonRpcRequest(request, requestAbortController))
		const [{ blockStateCalls }, simulationParentBlockTag] = request.params
		return await recogniseProtocolEthTransferLogs(result, blockStateCalls, async () => await this.systemAddressHasCode(simulationParentBlockTag))
	}

	// A stack's balance queries resend its transfer logs at the same block, so one read per block serves them all. The read takes no abort controller because simulations share it, and a failed read is forgotten so the next simulation retries.
	private readonly systemAddressHasCode = async (blockTag: EthereumBlockTag) => {
		if (typeof blockTag !== 'bigint') return (await this.getCode(SYSTEM_ADDRESS, blockTag, undefined)).length > 0
		if (this.systemAddressCodeCheck?.blockNumber === blockTag) return await this.systemAddressCodeCheck.hasCode
		const check = { blockNumber: blockTag, hasCode: this.getCode(SYSTEM_ADDRESS, blockTag, undefined).then((code) => code.length > 0) }
		this.systemAddressCodeCheck = check
		try {
			return await check.hasCode
		} catch (error: unknown) {
			if (this.systemAddressCodeCheck === check) this.systemAddressCodeCheck = undefined
			throw error
		}
	}

	// Answers a website's own eth_simulateV1, which must get exactly what the node returned, so it skips simulateRecognisingEthTransfers.
	public readonly ethSimulateV1PassthroughForWebsite = async (request: EthSimulateV1Params, requestAbortController: AbortController | undefined) => {
		return EthSimulateV1Result.parse(await this.requestHandler.jsonRpcRequest(request, requestAbortController))
	}

	public readonly prepareEthSimulateV1Input = async (simulationStateInput: SimulationStateInputMinimalData, blockNumber: bigint, requestAbortController: AbortController | undefined): Promise<PreparedEthSimulateV1Input> => {
		// Every simulation input reaches the node through here, so this enforces, in both directions, that a transaction runs a call other than its signedTransaction exactly when its executedCallAuthorized marker authorizes one. A transaction that asks for an executed call but whose input was not prepared with one would otherwise run as the call it shows. Both throws are internal invariant failures (a caller skipped preparing its input), not user-facing errors, so they stay reported as unexpected errors. Their messages stay protocol-agnostic so this RPC layer names no Safe or background helper.
		if (simulationStateInput.some((block) => block.transactions.some((transaction) => transaction.executedCallAuthorized && transaction.executedTransaction === undefined))) throw createUnpreparedSimulationInputError('missing-executed-call', 'A transaction that requires a prepared executed call reached the node without one.')
		if (simulationStateInput.some((block) => block.transactions.some((transaction) => transaction.executedTransaction !== undefined && !transaction.executedCallAuthorized))) throw createUnpreparedSimulationInputError('unauthorized-executed-call', 'A transaction reached the node with an executed call other than its signed transaction, which it does not authorize.')
		const parentBlock = await this.getBlock(requestAbortController, blockNumber)
		if (parentBlock === null) throw new Error(`The block ${ blockNumber } is null`)

		const blockOverrides: BlockOverrides[] = []
		const baseFeePerGas = getSimulatedBlockBaseFeePerGas(parentBlock)

		const clampGasToBlock = (transaction: EthereumSendableSignedTransaction) => ({ ...transaction, gas: transaction.gas > parentBlock.gasLimit ? parentBlock.gasLimit : transaction.gas })
		const gasLimitTransaction = (transaction: RpcTransaction): RpcTransaction => ({
			signedTransaction: clampGasToBlock(transaction.signedTransaction),
			...(transaction.executedTransaction === undefined ? {} : { executedTransaction: clampGasToBlock(transaction.executedTransaction) }),
			executedCallAuthorized: transaction.executedCallAuthorized,
		})

		const splitTransactionsByGasLimit = (currentTransactions: readonly RpcTransaction[], gasLimit: bigint): RpcTransaction[][] => {
			const transactionChunks: RpcTransaction[][] = []
			let currentChunk: RpcTransaction[] = []
			let currentChunkGasSum = 0n
			for (const transaction of currentTransactions) {
				const { gas } = getExecutedTransaction(transaction)
				if (gas > gasLimit) throw new Error(`Transaction gas ${ gas.toString() } exceeds gas limit ${ gasLimit.toString() }`)
				if (currentChunkGasSum + gas <= gasLimit) {
					currentChunk.push(transaction)
					currentChunkGasSum = currentChunkGasSum + gas
				} else {
					transactionChunks.push(currentChunk)
					currentChunk = [ transaction ]
					currentChunkGasSum = gas
				}
			}
			if (currentChunk.length > 0) transactionChunks.push(currentChunk)
			return transactionChunks
		}

		// if transactions spend more gas in a block than the block allows, split them into multiple blocks. Also clamp a single transaction to take at most one block worth of gas
		const gasLimitedInput: SimulationStateInputMinimalData = simulationStateInput.map((block) => ({ ...block, transactions: block.transactions.map(gasLimitTransaction) }))
		const preparedBlocks: PreparedEthSimulateV1InputBlock[] = []
		const rpcBlocks: SimulationStateInputMinimalDataBlock[] = []
		for (const inputBlock of gasLimitedInput) {
			if (getTotalExecutedGasLimit(inputBlock.transactions) > parentBlock.gasLimit) {
				const splitted = splitTransactionsByGasLimit(inputBlock.transactions, parentBlock.gasLimit)
				for (const [index, transactions] of splitted.entries()) {
					if (index === 0) {
						rpcBlocks.push({ ...inputBlock, transactions })
					} else {
						rpcBlocks.push({ transactions, stateOverrides: {}, signedMessages: [], blockTimeManipulation: DEFAULT_BLOCK_MANIPULATION, simulateWithZeroBaseFee: inputBlock.simulateWithZeroBaseFee })
					}
				}
				preparedBlocks.push({ inputBlock, rpcBlockCount: splitted.length })
			} else {
				rpcBlocks.push(inputBlock)
				preparedBlocks.push({ inputBlock, rpcBlockCount: 1 })
			}
		}

		let previousBlockOverride = { time: parentBlock.timestamp, feeRecipient: parentBlock.miner }
		for (const inputBlock of rpcBlocks) {
			const newBlockOverride = {
				...previousBlockOverride,
				baseFeePerGas: inputBlock.simulateWithZeroBaseFee ? 0n : baseFeePerGas,
				time: getNextBlockTimeStampOverride(previousBlockOverride.time, inputBlock.blockTimeManipulation)
			}
			blockOverrides.push(newBlockOverride)
			previousBlockOverride = newBlockOverride
		}

		const getBlockStateCall = async (block: SimulationStateInputMinimalDataBlock, blockOverrides: BlockOverrides, signedMessagesUpToBlock: SimulationStateInputMinimalDataBlock['signedMessages']) => {
			const rpcCalls = block.transactions.map((transaction) => toEthSimulateCall(getExecutedTransaction(transaction)))
			return {
				calls: rpcCalls,
				blockOverrides,
				stateOverrides: mergeEcRecoverOverridePreservingExplicitPrecompiles(await getSignedMessagesEcRecoverOverride(signedMessagesUpToBlock), block.stateOverrides),
			}
		}

		const blockStateCalls = await Promise.all(rpcBlocks.map(async (block, index) => {
			const blockOverrideForBlock = blockOverrides[index]
			if (blockOverrideForBlock === undefined) throw new Error('Block Overridex index overflow')
			return await getBlockStateCall(block, blockOverrideForBlock, rpcBlocks.slice(0, index + 1).flatMap((earlierBlock) => earlierBlock.signedMessages))
		}))
		if (parentBlock === null) throw new Error('The latest block is null')
		return {
			inputBlocks: preparedBlocks,
			rpcBlocks,
			blockOverrides,
			request: {
				method: 'eth_simulateV1',
				params: [{
					blockStateCalls,
					traceTransfers: true,
					validation: false,
				}, blockNumber === parentBlock.number + 1n ? blockNumber - 1n : blockNumber] as const,
			},
		}
	}

	public readonly ethSimulateV1Input = async (simulationStateInput: SimulationStateInputMinimalData, blockNumber: bigint, requestAbortController: AbortController | undefined) => {
		return (await this.prepareEthSimulateV1Input(simulationStateInput, blockNumber, requestAbortController)).request
	}

	public readonly simulatePrepared = async (simulationStateInput: SimulationStateInputMinimalData, blockNumber: bigint, requestAbortController: AbortController | undefined) => {
		const prepared = await this.prepareEthSimulateV1Input(simulationStateInput, blockNumber, requestAbortController)
		return {
			prepared,
			result: await this.simulateRecognisingEthTransfers(prepared.request, requestAbortController),
		}
	}

	public readonly simulate = async (simulationStateInput: SimulationStateInputMinimalData, blockNumber: bigint, requestAbortController: AbortController | undefined): Promise<EthSimulateV1Result> => {
		return (await this.simulatePrepared(simulationStateInput, blockNumber, requestAbortController)).result
	}

	public readonly web3ClientVersion = async (requestAbortController: AbortController | undefined) => {
		const response = await this.requestHandler.jsonRpcRequest({ method: 'web3_clientVersion', params: [] }, requestAbortController)
		return funtypes.String.parse(response)
	}
}
