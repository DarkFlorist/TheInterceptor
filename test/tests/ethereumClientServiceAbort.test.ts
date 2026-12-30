import { describe, expect, test } from 'bun:test'
import { EthereumClientService } from '../../app/ts/simulation/services/EthereumClientService.js'
import { type EthereumJsonRpcRequest, JsonRpcResponse } from '../../app/ts/types/JsonRpc-types.js'
import type { SimulationStateInputMinimalData } from '../../app/ts/types/visualizer-types.js'
import { eth_getBlockByNumber_goerli_8443561_true } from '../RPCResponses.js'

const rpcEntry = {
	name: 'Testnet',
	chainId: 1n,
	httpsRpc: 'https://example.invalid',
	currencyName: 'Ether',
	currencyTicker: 'ETH',
	primary: true,
	minimized: true,
} as const

const blockNumber = 8443561n
const blockHash = 0x1234n
const simulationInput: SimulationStateInputMinimalData = [{
	stateOverrides: {},
	transactions: [],
	signedMessages: [],
	blockTimeManipulation: { type: 'AddToTimestamp', deltaToAdd: 0n, deltaUnit: 'Seconds' },
	simulateWithZeroBaseFee: false,
}]

function getParentBlockResult() {
	const response = JsonRpcResponse.parse(JSON.parse(eth_getBlockByNumber_goerli_8443561_true))
	if ('error' in response) throw new Error(`Invalid block fixture: ${ response.error.message }`)
	return response.result
}

function answerRequest(request: EthereumJsonRpcRequest) {
	switch (request.method) {
		// A hash-only lookup may answer null (block not found); only simulations need the parent block's contents.
		case 'eth_getBlockByNumber': return request.params[1] ? getParentBlockResult() : null
		case 'eth_getBlockByHash': return null
		case 'eth_simulateV1': return []
		default: throw new Error(`Unexpected RPC method: ${ request.method }`)
	}
}

// Records the abort controller each RPC request was sent with.
function createRecordingClient() {
	const requests: { readonly request: EthereumJsonRpcRequest, readonly abortController: AbortController | undefined }[] = []
	const client = new EthereumClientService({
		rpcUrl: rpcEntry.httpsRpc,
		clearCache: () => undefined,
		getChainId: async () => rpcEntry.chainId,
		jsonRpcRequest: async (request, abortController) => {
			requests.push({ request, abortController })
			return answerRequest(request)
		},
	}, async () => undefined, async () => undefined, rpcEntry)
	return { client, requests }
}

describe('EthereumClientService forwards the caller\'s abort controller', () => {
	const simulationCases = [
		{ name: 'simulate', run: async (client: EthereumClientService, abortController: AbortController) => await client.simulate(simulationInput, blockNumber, abortController) },
		{ name: 'simulatePrepared', run: async (client: EthereumClientService, abortController: AbortController) => await client.simulatePrepared(simulationInput, blockNumber, abortController) },
	]
	test.each(simulationCases)('$name forwards it to the parent block lookup and to eth_simulateV1', async ({ run }) => {
		const { client, requests } = createRecordingClient()
		const abortController = new AbortController()

		await run(client, abortController)

		expect(requests.map(({ request }) => request.method)).toEqual(['eth_getBlockByNumber', 'eth_simulateV1'])
		for (const request of requests) expect(request.abortController).toBe(abortController)
	})

	const hashOnlyBlockCases = [
		{ name: 'getBlock', expectedRequest: { method: 'eth_getBlockByNumber', params: [blockNumber, false] }, run: async (client: EthereumClientService, abortController: AbortController) => await client.getBlock(abortController, blockNumber, false) },
		{ name: 'getBlockByHash', expectedRequest: { method: 'eth_getBlockByHash', params: [blockHash, false] }, run: async (client: EthereumClientService, abortController: AbortController) => await client.getBlockByHash(blockHash, abortController, false) },
	] as const
	test.each(hashOnlyBlockCases)('$name forwards it when only transaction hashes are requested', async ({ expectedRequest, run }) => {
		const { client, requests } = createRecordingClient()
		const abortController = new AbortController()

		await run(client, abortController)

		expect(requests).toHaveLength(1)
		expect(requests[0]?.request).toEqual(expectedRequest)
		expect(requests[0]?.abortController).toBe(abortController)
	})
})
