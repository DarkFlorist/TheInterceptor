import { describe, test } from 'bun:test'
import * as assert from 'node:assert'
import { tokenToContract } from '../../app/ts/simulation/protectors/tokenToContract.js'
import type { EthereumUnsignedTransaction } from '../../app/ts/types/wire-types.js'
import { Erc20ABI } from '../../app/ts/utils/abi.js'
import { encodeFunctionCall } from '../../app/ts/utils/abiRuntime.js'
import { addressString } from '../../app/ts/utils/bigint.js'
import { CONTRACT_ADDRESS, createProtectorLookups, createTransaction, EOA_ADDRESS, SAFE_ADDRESS, SENDER_ADDRESS, UNVERIFIED_ADDRESS } from './protectorTestHarness.js'

const runTokenToContract = async (transaction: EthereumUnsignedTransaction) => {
	const { lookups, codeReadAddresses } = createProtectorLookups()
	const result = await tokenToContract(transaction, lookups)
	return { result, codeReadAddresses }
}

const transferCalldata = (recipient: bigint) => encodeFunctionCall(Erc20ABI, 'transfer', [addressString(recipient), 100n])

describe('tokenToContract protector', () => {
	test('warns when tokens are transferred directly to a contract', async () => {
		const { result } = await runTokenToContract(createTransaction({ input: transferCalldata(CONTRACT_ADDRESS) }))

		assert.deepEqual(result, ['Attempt to send tokens directly to a contract (Known contract)'])
	})

	test('warns when transferFrom sends tokens directly to a contract', async () => {
		const input = encodeFunctionCall(Erc20ABI, 'transferFrom', [addressString(SENDER_ADDRESS), addressString(CONTRACT_ADDRESS), 100n])

		const { result } = await runTokenToContract(createTransaction({ input }))

		assert.deepEqual(result, ['Attempt to send tokens directly to a contract (Known contract)'])
	})

	test('does not warn when tokens are transferred to an address without code', async () => {
		const { result, codeReadAddresses } = await runTokenToContract(createTransaction({ input: transferCalldata(EOA_ADDRESS) }))

		assert.deepEqual(result, [])
		assert.deepEqual(codeReadAddresses, [EOA_ADDRESS])
	})

	test('does not warn when tokens are transferred to a Safe saved in the address book', async () => {
		const { result } = await runTokenToContract(createTransaction({ input: transferCalldata(SAFE_ADDRESS) }))

		assert.deepEqual(result, [])
	})

	test('ignores token calls that are not transfers', async () => {
		const input = encodeFunctionCall(Erc20ABI, 'approve', [addressString(CONTRACT_ADDRESS), 100n])

		const { result, codeReadAddresses } = await runTokenToContract(createTransaction({ input }))

		assert.deepEqual(result, [])
		assert.deepEqual(codeReadAddresses, [])
	})

	test('does not warn for contract deployments whose init code looks like a transfer', async () => {
		const { result } = await runTokenToContract(createTransaction({ to: null, input: transferCalldata(CONTRACT_ADDRESS) }))

		assert.deepEqual(result, [])
	})

	test('reports when it cannot verify whether the recipient has code', async () => {
		const { result } = await runTokenToContract(createTransaction({ input: transferCalldata(UNVERIFIED_ADDRESS) }))

		assert.deepEqual(result, [`Failed to verify whether address ${ UNVERIFIED_ADDRESS }(Unverified recipient) contains code or not.`])
	})
})
