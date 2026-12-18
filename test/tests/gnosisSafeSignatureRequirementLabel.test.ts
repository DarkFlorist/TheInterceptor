import * as assert from 'assert'
import { describe, test } from 'bun:test'
import { h, render } from 'preact'
import { act } from 'preact/test-utils'
import { GnosisSafeSignatureRequirementLabel, SIGNATURE_ALONE_NOT_ENOUGH_NOTE } from '../../app/ts/components/simulationExplaining/customExplainers/GnosisSafeVisualizer.js'
import type { GnosisSafeSignatureRequirement } from '../../app/ts/types/gnosisSafeTypes.js'
import { installDomMock } from './domMock.js'

const renderLabel = async (requirement: GnosisSafeSignatureRequirement | undefined) => {
	const dom = installDomMock()
	await act(() => { render(h(GnosisSafeSignatureRequirementLabel, { requirement }), dom.document.body) })
	const text = dom.document.body.textContent ?? ''
	dom.restore()
	return text
}

describe('Gnosis Safe signature requirement label', () => {
	test('a 1 of 1 Gnosis Safe the signer owns shows the requirement without the note', async () => {
		const text = await renderLabel({ threshold: 1n, ownerCount: 1n, signerIsOwner: true })
		assert.equal(text.includes('Needs 1 of 1 owner signatures'), true)
		assert.equal(text.includes(SIGNATURE_ALONE_NOT_ENOUGH_NOTE), false)
	})

	test('a 2 of 3 Gnosis Safe with the signer as one owner notes that this signature alone is not enough', async () => {
		const text = await renderLabel({ threshold: 2n, ownerCount: 3n, signerIsOwner: true })
		assert.equal(text.includes('Needs 2 of 3 owner signatures'), true)
		assert.equal(text.includes(SIGNATURE_ALONE_NOT_ENOUGH_NOTE), true)
		// Interceptor cannot see signatures already given off-chain, so it must not claim that other owners still have to sign.
		assert.equal(text.includes('Other owners must also sign'), false)
	})

	test('a 1 of 2 Gnosis Safe the signer does not own notes that this signature alone is not enough', async () => {
		const text = await renderLabel({ threshold: 1n, ownerCount: 2n, signerIsOwner: false })
		assert.equal(text.includes('Needs 1 of 2 owner signatures'), true)
		assert.equal(text.includes(SIGNATURE_ALONE_NOT_ENOUGH_NOTE), true)
	})

	test('a failed owner read shows nothing', async () => {
		assert.equal(await renderLabel(undefined), '')
	})
})
