import { describe, test } from 'bun:test'
import * as assert from 'assert'
import { EthereumClientService } from '../../app/ts/simulation/services/EthereumClientService.js'
import { createExecutionSimulationState, getSimulatedBlock, getSimulatedBlockFromInput, mockSignTransaction } from '../../app/ts/simulation/services/SimulationModeEthereumClientService.js'
import { GetBlockReturn, JsonRpcResponse, type EthereumJsonRpcRequest } from '../../app/ts/types/JsonRpc-types.js'
import { toResolvedSimulationInput, toResolvedSimulationState } from '../../app/ts/types/visualizer-types.js'
import { serialize } from '../../app/ts/types/wire-types.js'
import { isRecord } from '../harness/assertions.js'
import { eth_getBlockByNumber_goerli_8443561_true } from '../RPCResponses.js'

const PARENT_BLOCK_NUMBER = 8443561n
const PARENT_SLOT_NUMBER = 0xb5771en
const ONE_WEEK_DELAY = { type: 'AddToTimestamp', deltaToAdd: 1n, deltaUnit: 'Weeks' } as const

const word = (value: bigint) => `0x${ value.toString(16).padStart(64, '0') }`
const quantity = (value: bigint) => `0x${ value.toString(16) }`

const PARENT_FIELDS = { requestsHash: word(0xa1n), blockAccessListHash: word(0xa2n), slotNumber: quantity(PARENT_SLOT_NUMBER) }
const SIMULATED_HASHES = { requestsHash: word(0xb1n), blockAccessListHash: word(0xb2n) }

const parentBlockWithoutFields = (() => {
	const response = JsonRpcResponse.parse(JSON.parse(eth_getBlockByNumber_goerli_8443561_true))
	if ('error' in response || !isRecord(response.result)) throw new Error('fixture block is not a block')
	return response.result
})()

// Whether the parent block and the blocks the node simulates have the fields. Only the simulated ones do when the fork activates right after the parent.
const createClient = ({ parentHasFields, simulatedBlocksHaveFields }: { parentHasFields: boolean, simulatedBlocksHaveFields: boolean }) => {
	const handler = {
		rpcUrl: 'https://stub.invalid',
		clearCache: () => undefined,
		getChainId: async () => 5n,
		jsonRpcRequest: async (request: EthereumJsonRpcRequest) => {
			switch (request.method) {
				case 'eth_getBlockByNumber': return { ...parentBlockWithoutFields, ...parentHasFields ? PARENT_FIELDS : {} }
				case 'eth_simulateV1': return request.params[0].blockStateCalls.map((block, index) => ({
					number: quantity(PARENT_BLOCK_NUMBER + BigInt(index) + 1n),
					hash: word(0xc0n + BigInt(index)),
					timestamp: quantity(0x6aeda970n + BigInt(index)),
					gasLimit: '0x1c9c380',
					gasUsed: '0x5208',
					baseFeePerGas: '0x1',
					...simulatedBlocksHaveFields ? { ...SIMULATED_HASHES, slotNumber: quantity(PARENT_SLOT_NUMBER + BigInt(index) + 1n) } : {},
					calls: block.calls.map(() => ({ status: '0x1', returnData: '0x', gasUsed: '0x5208', logs: [] })),
				}))
				default: throw new Error(`Unexpected RPC method ${ request.method }`)
			}
		},
	}
	return new EthereumClientService(handler, async () => undefined, async () => undefined, { name: 'Test', chainId: 5n, httpsRpc: handler.rpcUrl, currencyName: 'ETH', currencyTicker: 'ETH', primary: true, minimized: true })
}

const createInputBlock = (nonce: bigint) => ({
	stateOverrides: {},
	transactions: [{
		signedTransaction: mockSignTransaction({ type: '1559', from: 0x1111n, nonce, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, gas: 21000n, to: 0x2222n, value: 0n, input: new Uint8Array(0), chainId: 5n }),
		website: { websiteOrigin: 'test', icon: undefined, title: undefined },
		created: new Date(),
		originalRequestParameters: { method: 'eth_sendTransaction' as const, params: [{}] as const },
		transactionIdentifier: nonce,
	}],
	signedMessages: [],
	blockTimeManipulation: ONE_WEEK_DELAY,
	simulateWithZeroBaseFee: false,
})
const stackInput = [createInputBlock(0n), createInputBlock(1n)]

const getSimulationResultBlock = async (client: EthereumClientService, blockNumber: bigint) => {
	const state = await createExecutionSimulationState(client, undefined, stackInput)
	if (!state.success) throw new Error('simulation failed')
	const simulatedBlocks = state.simulatedBlocks.map((block) => ({ ...block, simulatedTransactions: block.simulatedTransactions.map((transaction) => ({ ...transaction, tokenBalancesAfter: [] })) }))
	return await getSimulatedBlock(client, undefined, toResolvedSimulationState({ ...state, simulationStateInput: stackInput, simulatedBlocks }), blockNumber)
}

// The fields as a website receives them.
const readReplyFields = (block: GetBlockReturn) => {
	const reply: unknown = serialize(GetBlockReturn, block)
	if (!isRecord(reply)) throw new Error('missing block')
	return Object.fromEntries(Object.entries(reply).filter(([name]) => name in PARENT_FIELDS))
}

describe('block header fields added by Prague and Amsterdam', () => {
	for (const fullObjects of [true, false]) {
		test(`a block from the node keeps them when a website asks for ${ fullObjects ? 'full transactions' : 'transaction hashes' }`, () => {
			const transactions = fullObjects ? {} : { transactions: [] }
			const nodeBlock = { ...parentBlockWithoutFields, ...PARENT_FIELDS, ...transactions }
			assert.deepEqual(readReplyFields(GetBlockReturn.parse(nodeBlock)), PARENT_FIELDS)
		})
	}

	test('blocks simulated from the stack input count one slot per block, as nodes do, even with a time delay', async () => {
		const client = createClient({ parentHasFields: true, simulatedBlocksHaveFields: true })
		const input = toResolvedSimulationInput(stackInput)
		assert.deepEqual(readReplyFields(await getSimulatedBlockFromInput(client, undefined, input, PARENT_BLOCK_NUMBER + 1n)), { ...PARENT_FIELDS, slotNumber: quantity(PARENT_SLOT_NUMBER + 1n) })
		assert.deepEqual(readReplyFields(await getSimulatedBlockFromInput(client, undefined, input, PARENT_BLOCK_NUMBER + 2n)), { ...PARENT_FIELDS, slotNumber: quantity(PARENT_SLOT_NUMBER + 2n) })
	})

	test('blocks of a simulation result use what the node simulated', async () => {
		const client = createClient({ parentHasFields: true, simulatedBlocksHaveFields: true })
		assert.deepEqual(readReplyFields(await getSimulationResultBlock(client, PARENT_BLOCK_NUMBER + 2n)), { ...SIMULATED_HASHES, slotNumber: quantity(PARENT_SLOT_NUMBER + 2n) })
	})

	test('the first simulated block after the fork has them although its parent does not', async () => {
		const client = createClient({ parentHasFields: false, simulatedBlocksHaveFields: true })
		assert.deepEqual(readReplyFields(await getSimulationResultBlock(client, PARENT_BLOCK_NUMBER + 1n)), { ...SIMULATED_HASHES, slotNumber: quantity(PARENT_SLOT_NUMBER + 1n) })
	})

	test('simulated blocks on a chain without the fields do not gain them', async () => {
		const client = createClient({ parentHasFields: false, simulatedBlocksHaveFields: false })
		assert.deepEqual(readReplyFields(await getSimulatedBlockFromInput(client, undefined, toResolvedSimulationInput(stackInput), PARENT_BLOCK_NUMBER + 1n)), {})
		assert.deepEqual(readReplyFields(await getSimulationResultBlock(client, PARENT_BLOCK_NUMBER + 1n)), {})
	})
})
