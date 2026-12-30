import { describe, expect, test } from 'bun:test'
import { encodeErrorString, encodePanic } from './errorDataFixtures.js'
import { decodeEthereumError, ErrorType, needsAbiToDecodeError } from '../../app/ts/utils/errorDecoding.js'

const errorDataCases = [
	{ name: 'missing data', data: undefined },
	{ name: 'empty data', data: '0x' },
	{ name: 'Error(string)', data: encodeErrorString('STF') },
	{ name: 'Panic(uint256)', data: encodePanic(0x11n) },
	{ name: 'custom error selector', data: '0x12345678' },
	{ name: 'non-hex data', data: 'not hex' },
]

describe('decodeEthereumError', () => {
	test('decodes Error(string) revert data', () => {
		const data = encodeErrorString('insufficient allowance')
		const decoded = decodeEthereumError([], { code: 3, message: 'execution reverted', data })

		expect(decoded.type).toBe(ErrorType.RevertError)
		expect(decoded.reason).toBe('insufficient allowance')
		expect(decoded.data).toBe(data)
	})

	test('decodes Panic(uint256) revert data', () => {
		const decoded = decodeEthereumError([], { code: 3, message: 'execution reverted', data: encodePanic(0x11n) })

		expect(decoded.type).toBe(ErrorType.PanicError)
		expect(decoded.reason).toBe('Arithmetic operation underflowed or overflowed outside of an unchecked block')
	})
})

describe('needsAbiToDecodeError', () => {
	test.each(errorDataCases)('agrees with decodeEthereumError for $name', ({ data }) => {
		const decodedError = decodeEthereumError([], { code: 3, message: 'execution reverted', data })
		expect(needsAbiToDecodeError(data)).toBe(decodedError.type === ErrorType.CustomError && data?.startsWith('0x') === true)
	})

	test('only requires an ABI for custom error selectors', () => {
		expect(errorDataCases.filter(({ data }) => needsAbiToDecodeError(data)).map(({ name }) => name)).toEqual(['custom error selector'])
	})
})
