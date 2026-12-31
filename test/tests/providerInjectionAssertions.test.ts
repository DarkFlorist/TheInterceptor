import * as assert from 'node:assert/strict'
import { test } from 'bun:test'
import { canPageOutrunProvider, getProviderInjectionFailure } from '../benchmarks/providerInjectionAssertions.js'

test('a provider that arrives after the first page script is a failure unless the page is allowed to outrun it', () => {
	const early = { providerArrived: true, chainId: '0x1', observations: { providerAtFirstPageScript: true, providerCount: 1 } }
	const late = { providerArrived: true, chainId: '0x1', observations: { providerAtFirstPageScript: false, providerCount: 1 } }
	assert.equal(getProviderInjectionFailure(early, false), undefined)
	assert.equal(getProviderInjectionFailure(late, false), 'the page\'s first script ran before the provider')
	assert.equal(getProviderInjectionFailure(late, true), undefined)
})

test('a missing provider and missing observations remain distinct failures', () => {
	assert.equal(getProviderInjectionFailure({ providerArrived: false, observations: undefined, chainId: undefined }, true), 'the provider never arrived')
	assert.equal(getProviderInjectionFailure({ providerArrived: true, observations: undefined, chainId: undefined }, true), 'the page did not record its observations')
})

test('two providers in one page and an unanswered provider are failures', () => {
	assert.equal(getProviderInjectionFailure({ providerArrived: true, observations: { providerAtFirstPageScript: true, providerCount: 2 }, chainId: '0x1' }, false), 'the page got 2 providers')
	assert.equal(getProviderInjectionFailure({ providerArrived: true, observations: { providerAtFirstPageScript: true, providerCount: 1 }, chainId: 'no reply' }, false), 'the provider answered eth_chainId with no reply')
})

test('only a Firefox without MAIN-world registrations may be late, and only when the CSP blocks inline scripts', () => {
	assert.equal(canPageOutrunProvider('firefox', '127.0', true), true)
	assert.equal(canPageOutrunProvider('firefox', '127.0', false), false)
	assert.equal(canPageOutrunProvider('firefox', '128.0', true), false)
	assert.equal(canPageOutrunProvider('chrome', '120.0', true), false)
})
