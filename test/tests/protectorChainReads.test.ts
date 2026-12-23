import { describe, test } from 'bun:test'
import * as assert from 'node:assert'
import { createLiveProtectorChainReads } from '../../app/ts/simulation/protectorChainReads.js'
import type { SimulationState } from '../../app/ts/types/visualizer-types.js'
import { addressStringWithout0x } from '../../app/ts/utils/bigint.js'
import { CONTRACT_ADDRESS, EOA_ADDRESS, NANOETH } from './protectorTestHarness.js'
import { createStubEthereumClient, rejectRpcRequest, stubRpcNetwork } from './stubEthereumClient.js'

const DELEGATED_EOA_ADDRESS = 0x7777777777777777777777777777777777777777n
const GAS_PRICE = 20n * NANOETH

const nodeCodeByAddress = new Map([
	[EOA_ADDRESS, '0x'],
	[CONTRACT_ADDRESS, '0x6080'],
	[DELEGATED_EOA_ADDRESS, `0xef0100${ addressStringWithout0x(CONTRACT_ADDRESS) }`],
])

const simulationTimestamp = new Date('2024-01-01T00:00:00.000Z')
const simulationFields = {
	simulationStateInput: [],
	blockNumber: 1n,
	blockTimestamp: simulationTimestamp,
	baseFeePerGas: 1n,
	simulationConductedTimestamp: simulationTimestamp,
	rpcNetwork: stubRpcNetwork,
}

// With no simulated blocks, code lookups are answered directly by the node.
const nodeBackedSimulationState: SimulationState = { ...simulationFields, success: true, simulatedBlocks: [] }
const failedSimulationState: SimulationState = {
	...simulationFields,
	success: false,
	jsonRpcError: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'simulation unavailable' } },
}

const createChainReads = (simulationState: SimulationState) => createLiveProtectorChainReads(createStubEthereumClient(async (request) => {
	if (request.method === 'eth_getCode') return nodeCodeByAddress.get(request.params[0]) ?? await rejectRpcRequest(request)
	if (request.method === 'eth_gasPrice') return `0x${ GAS_PRICE.toString(16) }`
	return await rejectRpcRequest(request)
}), undefined, simulationState)

describe('live protector chain reads', () => {
	test('reports an address without code as absent', async () => {
		assert.equal(await createChainReads(nodeBackedSimulationState).readCode(EOA_ADDRESS), 'absent')
	})

	test('reports contract code as present', async () => {
		assert.equal(await createChainReads(nodeBackedSimulationState).readCode(CONTRACT_ADDRESS), 'present')
	})

	test('reports the delegation code of an EIP-7702 account as present', async () => {
		assert.equal(await createChainReads(nodeBackedSimulationState).readCode(DELEGATED_EOA_ADDRESS), 'present')
	})

	test('reports code as unverified when the simulation failed', async () => {
		assert.equal(await createChainReads(failedSimulationState).readCode(CONTRACT_ADDRESS), 'unverified')
	})

	test('reads the gas price from the node', async () => {
		assert.equal(await createChainReads(nodeBackedSimulationState).readGasPrice(), GAS_PRICE)
	})
})
