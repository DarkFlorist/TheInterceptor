import * as assert from 'assert'
import { describe, test } from 'bun:test'
import { stringToUint8Array } from '../../app/ts/utils/bigint.js'
import { decodeEnsContentHash } from '../../app/ts/utils/ensContentHash.js'

const decode = (hex: string) => decodeEnsContentHash(stringToUint8Array(hex))

describe('ENS content hash decoding', () => {
	test('decodes IPFS CIDv1 content hash as base32 ipfs uri', () => {
		assert.deepEqual(decode('0xe3010170122029f2d17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f1f'), {
			protocol: 'ipfs',
			identifier: 'bafybeibj6lixxzqtsb45ysdjnupvqkufgdvzqbnvmhw2kf7cfkesy7r7d4',
			uri: 'ipfs://bafybeibj6lixxzqtsb45ysdjnupvqkufgdvzqbnvmhw2kf7cfkesy7r7d4',
		})
	})

	test('decodes IPNS libp2p key as base36 ipns uri', () => {
		assert.deepEqual(decode('0xe50101720024080112205cbd1cc86ac20d6640795809c2a185bb2504538a2de8076da5a6971b8acb4715')?.uri, 'ipns://k51qzi5uqu5dihst24f3rp2ej4co9berxohfkxaenbq1wjty7nrd5e9xp4afx1')
	})

	test('decodes Swarm manifest reference as bzz uri', () => {
		assert.deepEqual(decode('0xe40101fa011b20d1de9994b4d039f6548d191eb26786769f580809256b4685ef316805265ea162')?.uri, 'bzz://d1de9994b4d039f6548d191eb26786769f580809256b4685ef316805265ea162')
	})

	test('decodes onion addresses', () => {
		assert.deepEqual(decode('0xbc037a71716d643474716a7a77366b7a3769')?.uri, 'onion://zqqmd4tqjzw6kz7i')
	})

	test('decodes arweave transaction ids as base64url', () => {
		assert.deepEqual(decode(`0x90b2ca05${ 'ff'.repeat(32) }`)?.uri, `ar://${ '_'.repeat(42) }8`)
		assert.equal(decode(`0x90b2ca05${ 'ff'.repeat(3) }`), undefined)
	})

	test('decodes skylinks as base64url sia uri', () => {
		assert.deepEqual(decode(`0x90b2c605${ '00'.repeat(34) }`)?.uri, `sia://${ 'A'.repeat(46) }`)
		assert.equal(decode(`0x90b2c605${ '00'.repeat(33) }`), undefined)
	})

	test('decodes onion3 addresses', () => {
		const address = 'a'.repeat(56)
		assert.deepEqual(decode(`0xbd03${ Buffer.from(address).toString('hex') }`)?.uri, `onion3://${ address }`)
	})

	test('returns undefined for unknown or malformed content hashes', () => {
		assert.equal(decode('0x'), undefined)
		assert.equal(decode('0x1234'), undefined)
		assert.equal(decode('0xe301017012'), undefined)
		assert.equal(decode('0xbc0301'), undefined)
		// unknown CID codec and empty digest
		assert.equal(decode('0xe30101990000'), undefined)
		assert.equal(decode('0xe30101701200'), undefined)
		// IPNS names must be libp2p keys
		assert.equal(decode('0xe50101701220' + '11'.repeat(32)), undefined)
		// Swarm with a non-keccak multihash
		assert.equal(decode('0xe40101fa011220' + '11'.repeat(32)), undefined)
		// `e3 81 00` is a non-minimal varint encoding of 0xe3 (minimal form is `e3 01`)
		assert.equal(decode('0xe38100' + '0170122029f2d17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f1f'), undefined)
		// IPFS hash missing the CIDv1 version byte; the reference EIP-1577 decoder rejects this too
		assert.equal(decode('0xe301701220857d2f2f826a037a278b8556b2811ec7eb61e6c459a080f16ea0d2eb03be4fa4'), undefined)
	})
})
