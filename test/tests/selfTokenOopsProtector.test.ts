import { describe, test } from 'bun:test'
import * as assert from 'node:assert'
import { selfTokenOops } from '../../app/ts/simulation/protectors/selfTokenOops.js'
import { Erc20ABI } from '../../app/ts/utils/abi.js'
import { encodeFunctionCall } from '../../app/ts/utils/abiRuntime.js'
import { addressString } from '../../app/ts/utils/bigint.js'
import { createTransaction, EOA_ADDRESS, SENDER_ADDRESS, TOKEN_ADDRESS } from './protectorTestHarness.js'

describe('selfTokenOops protector', () => {
	test('warns when tokens are transferred to the token contract itself', async () => {
		const input = encodeFunctionCall(Erc20ABI, 'transfer', [addressString(TOKEN_ADDRESS), 100n])

		assert.deepEqual(await selfTokenOops(createTransaction({ input })), ['Attempt to send token to itself.'])
	})

	test('warns when transferFrom sends tokens to the token contract itself', async () => {
		const input = encodeFunctionCall(Erc20ABI, 'transferFrom', [addressString(SENDER_ADDRESS), addressString(TOKEN_ADDRESS), 100n])

		assert.deepEqual(await selfTokenOops(createTransaction({ input })), ['Attempt to send token to itself.'])
	})

	test('does not warn when tokens are transferred to another address', async () => {
		const input = encodeFunctionCall(Erc20ABI, 'transfer', [addressString(EOA_ADDRESS), 100n])

		assert.deepEqual(await selfTokenOops(createTransaction({ input })), [])
	})

	test('does not warn for approvals that name the token contract', async () => {
		const input = encodeFunctionCall(Erc20ABI, 'approve', [addressString(TOKEN_ADDRESS), 100n])

		assert.deepEqual(await selfTokenOops(createTransaction({ input })), [])
	})

	test('does not warn for transactions without token calldata', async () => {
		assert.deepEqual(await selfTokenOops(createTransaction({ to: TOKEN_ADDRESS, value: 1n })), [])
	})
})
