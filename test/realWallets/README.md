# Real wallet tests

These tests run the Interceptor next to the real MetaMask and Ambire extensions in Chrome and Firefox. They click through the wallets' own windows, as a person would. The stand-in wallet tests (`bun run test:browsers`) stay the required pull request check; this suite runs nightly and on demand in `.github/workflows/real-wallet-tests.yml`.

## Running

```bash
bun run install-chrome    # once
bun run install-firefox   # once
bun run test:real-wallets
```

The command builds the Interceptor for each browser, runs every wallet in both extension install orders, and restores `app/manifest.json`. Narrow it down with:

- `--browser=chrome` or `--browser=firefox`
- `--wallet=metamask` or `--wallet=ambire`
- `--order=wallet-first` or `--order=interceptor-first`
- `--scenario=sign-message,send-transaction` (identifiers are in `scenarios.ts`)

`bun run test:real-wallet --browser=chrome --wallet=metamask` skips the build and uses what is in `app/`, which must already be built for that browser.

The first run downloads the wallets and `anvil`, which runs the local chains, and checks them against the pinned SHA-256 checksums. They are kept in `node_modules/.cache/real-wallets`.

| Variable | Purpose |
| --- | --- |
| `REAL_WALLET_CACHE_DIR` | Where downloads are kept |
| `REAL_WALLET_OUTPUT_DIR` | Where results are written, by default `test/realWallets/output` |
| `ANVIL_BIN` | An `anvil` executable to use instead of the pinned one, required outside Linux |
| `CHROME_BIN` | A Chromium or Chrome for Testing executable. Branded Chrome cannot load unpacked extensions this way |

`results.json` lists every scenario. For each failure, a folder named after the scenario holds the error and a screenshot and the text of every open page.

## Isolation

- Each run starts a fresh browser profile and two new local chains with identifiers no public network uses.
- The wallets hold only Foundry's published test account. Never fund it or replace it with a real one.
- The browser cannot reach any other machine, so nothing can be sent to a public website or network. Wallet features that need the internet, such as prices and phishing lists, are therefore not tested.
- Usage data is switched off during onboarding: in MetaMask with its checkboxes, in Ambire with its "Max privacy" mode.

## Known failures

A scenario that reproduces an unfixed defect keeps its correct expectation and gets an entry in `knownFailures` in `scenarios.ts`. The entry names the affected browsers and wallets, the exact error, and the pull request or issue with the fix, or a description in this section while there is none. The run then reports `known-failure` and still succeeds; any other error in that scenario fails the run. Once a scenario that always failed passes, the run fails until its entry is removed. An entry marked `sometimes` is for a race: the scenario may also pass, so remove it by hand with the fix.

There are none at the moment.

## Networks

Both wallets keep a network for every website, while the Interceptor has one active network. The suite therefore uses two local chains: every website starts on the main one, and some scenarios move it to the other. MetaMask starts new websites on the chain that was added last. Ambire starts them on Ethereum, so the tests select the main chain in Ambire's own settings before they approve the connection in the Interceptor.

The main and the other chain can be told apart by what the Interceptor shows when it asks for approval. `sendTransfer` in `scenarios.ts` checks that first, and then that the funds moved on the same chain.

## Updating the pinned wallets

All versions are in `pinnedDownloads.ts`.

1. **MetaMask:** pick a [release](https://github.com/MetaMask/metamask-extension/releases), change the version in both URLs, and copy the two checksums from the release's `SHA256SUMS`.
2. **Ambire:** pick a [release](https://github.com/AmbireTech/extension/releases), change the version in both URLs, and copy the checksums of the `webkit` (Chrome) and `gecko` (Firefox) archives from the release's `SHA256SUMS`.
3. **anvil:** change the version in the URL. Download both archives, check them against the `dist.integrity` value on npm, and pin their SHA-256.
4. Run `bun run test:real-wallets --browser=… --wallet=…` for what you changed. If a wallet changed its screens, update the selectors in `metamask.ts` or `ambire.ts`.
