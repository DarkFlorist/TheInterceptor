import { beforeEach, describe, test } from 'bun:test'
import * as assert from 'node:assert'
import { createSimulationState } from '../../app/ts/simulation/services/SimulationModeEthereumClientService.js'
import { bytes32String, stringToUint8Array } from '../../app/ts/utils/bigint.js'
import { encodeAbiValues } from '../../app/ts/utils/abiRuntime.js'
import { ETHEREUM_LOGS_LOGGER_ADDRESS, MULTICALL3 } from '../../app/ts/utils/constants.js'
import { createSimulationModeTestContext, createSimulationStateInput, exampleTransaction } from './simulationModeEthereumClientServiceTestHelpers.js'

const { requestHandler, ethereum, reset } = createSimulationModeTestContext()
beforeEach(reset)

const ERC20_TRANSFER_TOPIC = 0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3efn
const ERC1155_TRANSFER_SINGLE_TOPIC = 0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62n

describe('token balances after a transaction', () => {
	const sender = exampleTransaction.from
	const ethReceiver = exampleTransaction.to
	const firstToken = 0x7000n
	const secondToken = 0x7001n
	const erc1155Token = 0x7002n
	const tokenReceiver = 0xabcdn
	const tokenId = 5n
	const createTransferLog = (token: bigint, topics: readonly bigint[], data: string) => ({
		address: token,
		topics,
		data: stringToUint8Array(data),
		blockNumber: 0x1463610n,
		transactionHash: 1n,
		transactionIndex: 0n,
		blockHash: 2n,
		logIndex: 1n,
		removed: false,
	})
	const createErc20TransferLog = (token: bigint) => createTransferLog(token, [ERC20_TRANSFER_TOPIC, sender, tokenReceiver], bytes32String(1n))
	const createErc1155TransferLog = () => createTransferLog(erc1155Token, [ERC1155_TRANSFER_SINGLE_TOPIC, sender, sender, tokenReceiver], encodeAbiValues(['uint256', 'uint256'], [tokenId, 1n]))
	const getTokenBalancesAfter = async () => {
		requestHandler.additionalTransactionLogs = [createErc20TransferLog(firstToken), createErc20TransferLog(secondToken), createErc1155TransferLog()]
		const simulationState = await createSimulationState(ethereum, undefined, createSimulationStateInput())
		if (simulationState.success === false) throw new Error('simulation unexpectedly failed')
		const transaction = simulationState.simulatedBlocks[0]?.simulatedTransactions[0]
		if (transaction === undefined) throw new Error('simulated transaction missing')
		return transaction.tokenBalancesAfter
	}
	const getAggregate3Batches = () => requestHandler.ethSimulateV1Calls.flatMap((call) => call.aggregate3Targets === undefined ? [] : [call.aggregate3Targets])

	test('keeps ETH balances and leaves token balances unknown when an aggregate3 containing token queries fails', async () => {
		requestHandler.failedAggregate3Batches = 'containing-token-query'
		const tokenBalancesAfter = await getTokenBalancesAfter()

		assert.deepEqual(tokenBalancesAfter.filter((balance) => balance.token === ETHEREUM_LOGS_LOGGER_ADDRESS), [
			{ token: ETHEREUM_LOGS_LOGGER_ADDRESS, tokenId: undefined, owner: sender, balance: 1n },
			{ token: ETHEREUM_LOGS_LOGGER_ADDRESS, tokenId: undefined, owner: ethReceiver, balance: 2n },
		])
		assert.deepEqual(tokenBalancesAfter.filter((balance) => balance.token !== ETHEREUM_LOGS_LOGGER_ADDRESS), [
			{ token: firstToken, tokenId: undefined, owner: sender, balance: undefined },
			{ token: firstToken, tokenId: undefined, owner: tokenReceiver, balance: undefined },
			{ token: secondToken, tokenId: undefined, owner: sender, balance: undefined },
			{ token: secondToken, tokenId: undefined, owner: tokenReceiver, balance: undefined },
			{ token: erc1155Token, tokenId, owner: sender, balance: undefined },
			{ token: erc1155Token, tokenId, owner: tokenReceiver, balance: undefined },
		])
		assert.deepEqual(getAggregate3Batches().at(-1), [MULTICALL3, MULTICALL3])
	})

	test('queries ETH and token balances in one aggregate3 when it succeeds', async () => {
		requestHandler.failedAggregate3Batches = 'none'
		const tokenBalancesAfter = await getTokenBalancesAfter()

		assert.equal(getAggregate3Batches().length, 1)
		assert.equal(tokenBalancesAfter.length, 8)
		assert.equal(tokenBalancesAfter.every((balance) => balance.balance !== undefined), true)
	})

	test('still fails when an aggregate3 of only ETH queries fails', async () => {
		requestHandler.failedAggregate3Batches = 'all'

		await assert.rejects(getTokenBalancesAfter(), /Failed aggregate3/)
		assert.equal(getAggregate3Batches().length, 2)
	})
})
