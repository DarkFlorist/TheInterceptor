import * as assert from 'node:assert/strict'
import { test } from 'bun:test'
import { getProviderInjectionFailure } from '../benchmarks/providerInjectionAssertions.js'

test('a provider that arrives after the first page script is a failure unless the page is allowed to outrun it', () => {
	const early = { providerArrived: true, observations: { providerAtFirstPageScript: true } }
	const late = { providerArrived: true, observations: { providerAtFirstPageScript: false } }
	assert.equal(getProviderInjectionFailure(early, false), undefined)
	assert.equal(getProviderInjectionFailure(late, false), 'the page\'s first script ran before the provider')
	assert.equal(getProviderInjectionFailure(late, true), undefined)
})

test('a missing provider and missing observations remain distinct failures', () => {
	assert.equal(getProviderInjectionFailure({ providerArrived: false, observations: undefined }, true), 'the provider never arrived')
	assert.equal(getProviderInjectionFailure({ providerArrived: true, observations: undefined }, true), 'the page did not record its observations')
})
