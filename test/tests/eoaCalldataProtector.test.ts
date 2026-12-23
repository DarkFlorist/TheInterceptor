import { describe, test } from 'bun:test'
import * as assert from 'node:assert'
import { eoaCalldata } from '../../app/ts/simulation/protectors/eoaCalldata.js'
import type { EthereumUnsignedTransaction } from '../../app/ts/types/wire-types.js'
import { CONTRACT_ADDRESS, createProtectorLookups, createTransaction, EOA_ADDRESS, UNVERIFIED_ADDRESS } from './protectorTestHarness.js'

const CALLDATA = '0xdeadbeef'

const runEoaCalldata = async (transaction: EthereumUnsignedTransaction) => {
	const { lookups, codeReadAddresses } = createProtectorLookups()
	const result = await eoaCalldata(transaction, lookups)
	return { result, codeReadAddresses }
}

describe('eoaCalldata protector', () => {
	test('warns when calldata is sent to an address without code', async () => {
		const { result } = await runEoaCalldata(createTransaction({ to: EOA_ADDRESS, input: CALLDATA }))

		assert.deepEqual(result, ['Transaction to an Externally Owned Account contains calldata.'])
	})

	test('does not warn when calldata is sent to a contract', async () => {
		const { result } = await runEoaCalldata(createTransaction({ to: CONTRACT_ADDRESS, input: CALLDATA }))

		assert.deepEqual(result, [])
	})

	test('does not look up code for plain ether transfers', async () => {
		const { result, codeReadAddresses } = await runEoaCalldata(createTransaction({ to: EOA_ADDRESS, value: 1n }))

		assert.deepEqual(result, [])
		assert.deepEqual(codeReadAddresses, [])
	})

	test('does not look up code for contract deployments', async () => {
		const { result, codeReadAddresses } = await runEoaCalldata(createTransaction({ to: null, input: CALLDATA }))

		assert.deepEqual(result, [])
		assert.deepEqual(codeReadAddresses, [])
	})

	test('reports when it cannot verify whether the recipient has code', async () => {
		const { result } = await runEoaCalldata(createTransaction({ to: UNVERIFIED_ADDRESS, input: CALLDATA }))

		assert.deepEqual(result, [`Failed to verify whether address ${ UNVERIFIED_ADDRESS }(Unverified recipient) contains code or not.`])
	})
})
