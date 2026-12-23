import { test } from 'bun:test'
import * as assert from 'assert'
import { EthereumUnsignedTransaction } from '../../app/ts/types/wire-types.js'
import type { ProtectorContext } from '../../app/ts/simulation/protectorTypes.js'
import { runProtectorsForTransaction } from '../../app/ts/simulation/protectorRunner.js'

const transaction = EthereumUnsignedTransaction.parse({
	type: undefined, from: '0x0000000000000000000000000000000000000001', to: '0x0000000000000000000000000000000000000002',
	nonce: '0x0', gasPrice: '0xa', gas: '0x5208', value: '0x0', input: '0x', chainId: '0x1',
})
const unexpectedRead = async (): Promise<never> => { throw new Error('Unexpected dependency read') }
const context: ProtectorContext = {
	connectedChainId: 1n,
	chainReads: { readCode: unexpectedRead, readGasPrice: async () => 2n },
	identify: unexpectedRead,
	loadKnownAddressIndexes: unexpectedRead,
	eventsPromise: Promise.resolve([]),
}

test('the full protector runner accepts injected dependencies without client or storage setup', async () => {
	assert.deepEqual(await runProtectorsForTransaction(transaction, context), { quarantine: false, quarantineReasons: [] })
	const result = await runProtectorsForTransaction(transaction, { ...context, connectedChainId: 2n })
	assert.equal(result.quarantine, true)
	assert.equal(result.quarantineReasons.length, 1)
	assert.match(result.quarantineReasons[0] ?? '', /different chain/)
})
