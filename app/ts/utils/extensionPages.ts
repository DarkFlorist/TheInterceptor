// Shared by page generation, navigation and privileged-page authorization.
export type HTMLFile = 'popup' | 'addressBook' | 'changeChain' | 'watchAsset' | 'confirmTransaction' | 'interceptorAccess' | 'settingsView' | 'websiteAccess' | 'fetchSimulationStack' | 'simulationStack'

export function getExtensionPagePath(file: HTMLFile, manifestVersion: number) {
	return manifestVersion === 2 ? `/html/${ file }.html` : `/html3/${ file }V3.html`
}
