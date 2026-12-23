// Decodes ENS content hashes (EIP-1577) into human readable URIs such as `ipfs://bafy...`.
// A content hash is `<protoCode as unsigned varint><value>`, see https://eips.ethereum.org/EIPS/eip-1577

export type DecodedEnsContentHash = {
	protocol: 'ipfs' | 'ipns' | 'bzz' | 'onion' | 'onion3' | 'sia' | 'arweave'
	identifier: string
	uri: string
}

const IPFS_NAMESPACE_CODE = 0xe3n
const SWARM_NAMESPACE_CODE = 0xe4n
const IPNS_NAMESPACE_CODE = 0xe5n
const ONION_CODE = 0x01bcn
const ONION3_CODE = 0x01bdn
const SKYNET_NAMESPACE_CODE = 0xb19910n
const ARWEAVE_NAMESPACE_CODE = 0xb29910n

const CID_VERSION_1 = 1n
const RAW_CODEC = 0x55n
const DAG_PB_CODEC = 0x70n
const DAG_CBOR_CODEC = 0x71n
const LIBP2P_KEY_CODEC = 0x72n
// Only CID codecs that a website gateway can serve are accepted, so made-up codecs are not shown as a confident ipfs:// URI
const IPFS_CONTENT_CODECS = [RAW_CODEC, DAG_PB_CODEC, DAG_CBOR_CODEC, LIBP2P_KEY_CODEC]
const SWARM_MANIFEST_CODEC = 0xfan
const KECCAK_256_MULTIHASH_CODE = 0x1bn
const KECCAK_256_DIGEST_LENGTH = 32n
const ONION_ADDRESS_LENGTH = 16
const ONION3_ADDRESS_LENGTH = 56
const ARWEAVE_TRANSACTION_ID_LENGTH = 32
const SKYLINK_LENGTH = 34

type VarintRead = { value: bigint, nextOffset: number }

function readUnsignedVarint(bytes: Uint8Array, offset: number): VarintRead | undefined {
	let value = 0n
	let shift = 0n
	// multiformats limits unsigned varints to 9 bytes
	for (let index = offset; index < bytes.length && index < offset + 9; index++) {
		const byte = bytes[index]
		if (byte === undefined) return undefined
		value |= BigInt(byte & 0x7f) << shift
		if ((byte & 0x80) === 0) {
			// multiformats requires minimal encoding: a trailing zero byte would allow multiple encodings of the same value
			if (byte === 0 && index > offset) return undefined
			return { value, nextOffset: index + 1 }
		}
		shift += 7n
	}
	return undefined
}

const RFC4648_BASE32_LOWERCASE_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'

function toBase32Lowercase(bytes: Uint8Array) {
	let output = ''
	let buffer = 0
	let bitsInBuffer = 0
	for (const byte of bytes) {
		buffer = (buffer << 8) | byte
		bitsInBuffer += 8
		while (bitsInBuffer >= 5) {
			output += RFC4648_BASE32_LOWERCASE_ALPHABET[(buffer >> (bitsInBuffer - 5)) & 31]
			bitsInBuffer -= 5
		}
		buffer &= (1 << bitsInBuffer) - 1
	}
	if (bitsInBuffer > 0) output += RFC4648_BASE32_LOWERCASE_ALPHABET[(buffer << (5 - bitsInBuffer)) & 31]
	return output
}

const BASE36_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz'

function toBase36(bytes: Uint8Array) {
	let leadingZeros = 0
	while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) leadingZeros++
	let value = 0n
	for (const byte of bytes) value = (value << 8n) | BigInt(byte)
	let digits = ''
	while (value > 0n) {
		digits = BASE36_ALPHABET[Number(value % 36n)] + digits
		value /= 36n
	}
	return '0'.repeat(leadingZeros) + digits
}

const toBase64Url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')

const toHex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')

type CidV1 = { codec: bigint, multihashCode: bigint, digest: Uint8Array }

function parseCidV1(cid: Uint8Array): CidV1 | undefined {
	const version = readUnsignedVarint(cid, 0)
	if (version === undefined || version.value !== CID_VERSION_1) return undefined
	const codec = readUnsignedVarint(cid, version.nextOffset)
	if (codec === undefined) return undefined
	const multihashCode = readUnsignedVarint(cid, codec.nextOffset)
	if (multihashCode === undefined) return undefined
	const digestLength = readUnsignedVarint(cid, multihashCode.nextOffset)
	if (digestLength === undefined) return undefined
	const digest = cid.slice(digestLength.nextOffset)
	if (digest.length === 0 || BigInt(digest.length) !== digestLength.value) return undefined
	return { codec: codec.value, multihashCode: multihashCode.value, digest }
}

// Multibase prefixes: `b` = base32 lowercase, `k` = base36 lowercase
const cidToBase32String = (cid: Uint8Array) => `b${ toBase32Lowercase(cid) }`
const cidToBase36String = (cid: Uint8Array) => `k${ toBase36(cid) }`

function decodeSwarmReference(cid: Uint8Array) {
	const parsed = parseCidV1(cid)
	if (parsed === undefined || parsed.codec !== SWARM_MANIFEST_CODEC || parsed.multihashCode !== KECCAK_256_MULTIHASH_CODE || BigInt(parsed.digest.length) !== KECCAK_256_DIGEST_LENGTH) return undefined
	return toHex(parsed.digest)
}

function decodeFixedLengthBase64Url(value: Uint8Array, expectedLength: number) {
	if (value.length !== expectedLength) return undefined
	return toBase64Url(value)
}

const isPrintableAscii = (bytes: Uint8Array) => bytes.every((byte) => byte >= 0x21 && byte <= 0x7e)

function decodeOnionAddress(value: Uint8Array, expectedLength: number) {
	if (value.length !== expectedLength || !isPrintableAscii(value)) return undefined
	return String.fromCharCode(...value)
}

const withUri = (protocol: DecodedEnsContentHash['protocol'], identifier: string, uri: string): DecodedEnsContentHash => ({ protocol, identifier, uri })

// Returns undefined when the content hash uses an unknown protocol or is malformed, so callers can fall back to showing raw bytes
export function decodeEnsContentHash(contentHash: Uint8Array): DecodedEnsContentHash | undefined {
	const protocolCode = readUnsignedVarint(contentHash, 0)
	if (protocolCode === undefined) return undefined
	const value = contentHash.slice(protocolCode.nextOffset)
	if (value.length === 0) return undefined
	switch (protocolCode.value) {
		case IPFS_NAMESPACE_CODE: {
			const parsedCid = parseCidV1(value)
			if (parsedCid === undefined || !IPFS_CONTENT_CODECS.includes(parsedCid.codec)) return undefined
			const cid = cidToBase32String(value)
			return withUri('ipfs', cid, `ipfs://${ cid }`)
		}
		case IPNS_NAMESPACE_CODE: {
			// IPNS names are libp2p public keys, conventionally shown in base36 (`k51...`). Legacy dag-pb IPNS records are deliberately rejected and fall back to raw bytes
			if (parseCidV1(value)?.codec !== LIBP2P_KEY_CODEC) return undefined
			const name = cidToBase36String(value)
			return withUri('ipns', name, `ipns://${ name }`)
		}
		case SWARM_NAMESPACE_CODE: {
			const reference = decodeSwarmReference(value)
			if (reference === undefined) return undefined
			return withUri('bzz', reference, `bzz://${ reference }`)
		}
		case ONION_CODE: {
			const address = decodeOnionAddress(value, ONION_ADDRESS_LENGTH)
			if (address === undefined) return undefined
			return withUri('onion', address, `onion://${ address }`)
		}
		case ONION3_CODE: {
			const address = decodeOnionAddress(value, ONION3_ADDRESS_LENGTH)
			if (address === undefined) return undefined
			return withUri('onion3', address, `onion3://${ address }`)
		}
		case SKYNET_NAMESPACE_CODE: {
			const skylink = decodeFixedLengthBase64Url(value, SKYLINK_LENGTH)
			if (skylink === undefined) return undefined
			return withUri('sia', skylink, `sia://${ skylink }`)
		}
		case ARWEAVE_NAMESPACE_CODE: {
			const transactionId = decodeFixedLengthBase64Url(value, ARWEAVE_TRANSACTION_ID_LENGTH)
			if (transactionId === undefined) return undefined
			return withUri('arweave', transactionId, `ar://${ transactionId }`)
		}
		default: return undefined
	}
}
