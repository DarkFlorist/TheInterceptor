import ts from 'typescript'
import { collectFilePaths, scriptKindForPath } from './typescript-lint-utils.mjs'

// The files that store values on behalf of their callers, and tabStorage.ts, whose keys contain a tab id and so cannot be claimed.
const storageLayerFiles = new Set(['app/ts/utils/localStorageWrites.ts', 'app/ts/utils/storageUtils.ts', 'app/ts/utils/ownedStorage.ts', 'app/ts/utils/largeStateStore.ts', 'app/ts/background/tabStorage.ts'])
const rawWriterNames = new Set(['browserStorageLocalSet', 'browserStorageLocalRemove', 'writeLocalStorage'])
const largeStateWriterNames = new Set(['prepareLargeStateWrite', 'setLargeStateValue', 'removeLargeStateValue'])

const keyOwningFunctionNames = new Set(['claimStorageKeys', ...largeStateWriterNames])

// A key-owning function is only recognized by its name, so it must be imported under that name and called directly. Aliases, namespace access, re-exports and passing the function on would hide which keys it writes.
const isPlainImportOrDirectCall = (node: ts.Node) => (ts.isImportSpecifier(node.parent) && node.parent.propertyName === undefined)
	|| (ts.isIdentifier(node) && ts.isCallExpression(node.parent) && node.parent.expression === node)

const getTopLevelUnexportedConstant = (call: ts.CallExpression) => {
	const declaration = call.parent
	if (!ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name) || !ts.isVariableStatement(declaration.parent.parent)) return undefined
	const statement = declaration.parent.parent
	return ts.isSourceFile(statement.parent) && statement.modifiers === undefined ? declaration.name : undefined
}

// Any other use, such as exporting the claim or one of its methods, would let another module write the keys.
const isMethodCallOnClaim = (node: ts.Identifier) => ts.isPropertyAccessExpression(node.parent)
	&& node.parent.expression === node
	&& ts.isCallExpression(node.parent.parent)
	&& node.parent.parent.expression === node.parent

// The name of a property, such as storage in browser.storage, does not refer to the claim.
const isPropertyName = (node: ts.Identifier) => (ts.isPropertyAccessExpression(node.parent) || ts.isPropertyAssignment(node.parent)) && node.parent.name === node

const comparisonOperators = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.InKeyword])

const isExtensionApi = (node: ts.Node) => (ts.isIdentifier(node) && ['browser', 'chrome'].includes(node.text) && !isPropertyName(node))
	|| (ts.isPropertyAccessExpression(node) && ['browser', 'chrome'].includes(node.name.text))

const getAccessedProperty = (node: ts.Node) => ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node ? node.parent : undefined

// Outside the storage layer, storage may only be reached as browser.storage.local.get(…) or browser.storage.onChanged. Every other form, such as an alias or a destructured part of the API, could be used to write.
function canReachStorageWrites(extensionApi: ts.Node) {
	const { parent } = extensionApi
	if (ts.isTypeOfExpression(parent) || ts.isTypeQueryNode(parent) || ts.isQualifiedName(parent) || (ts.isBinaryExpression(parent) && comparisonOperators.has(parent.operatorToken.kind))) return false
	// The whole API may be passed on, because code scopes per-worker state by its identity.
	if (ts.isCallExpression(parent) && parent.expression !== extensionApi) return false
	const api = getAccessedProperty(extensionApi)
	if (api === undefined) return true
	if (api.name.text !== 'storage') return false
	const area = getAccessedProperty(api)
	if (area?.name.text === 'onChanged') return false
	const method = area?.name.text === 'local' ? getAccessedProperty(area) : undefined
	return method?.name.text !== 'get' || !ts.isCallExpression(method.parent) || method.parent.expression !== method
}

// Reports every write to extension storage that does not come from the one module that owns the key.
export function findStorageOwnerViolations(sources: Iterable<readonly [string, string]>) {
	const violations: string[] = []
	const ownerByKey = new Map<string, string>()
	for (const [file, sourceText] of sources) {
		const sourceFile = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true, scriptKindForPath(file))
		const isStorageLayer = storageLayerFiles.has(file)
		const report = (node: ts.Node, message: string) => {
			violations.push(`${ file }:${ sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1 }: ${ message }`)
		}
		const recordOwner = (node: ts.Node, key: string, isRepeatAllowed: boolean) => {
			const owner = ownerByKey.get(key)
			if (owner === undefined) ownerByKey.set(key, file)
			else if (owner !== file || !isRepeatAllowed) report(node, `'${ key }' is already owned by ${ owner }`)
		}
		const claimNames: ts.Identifier[] = []
		const visit = (node: ts.Node) => {
			if (!isStorageLayer && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && rawWriterNames.has(node.text)) report(node, `${ node.text } writes keys without claiming them; use claimStorageKeys`)
			if (!isStorageLayer && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && keyOwningFunctionNames.has(node.text) && !isPlainImportOrDirectCall(node)) report(node, `${ node.text } must be imported under its own name and called directly`)
			if (!isStorageLayer && isExtensionApi(node) && canReachStorageWrites(node)) report(node, 'only browser.storage.local.get and browser.storage.onChanged may be used here; write through claimStorageKeys')
			if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
				const [firstArgument] = node.arguments
				if (node.expression.text === 'claimStorageKeys') {
					const claimName = getTopLevelUnexportedConstant(node)
					if (claimName === undefined) report(node, 'claimStorageKeys must initialize a top-level constant that is not exported')
					else claimNames.push(claimName)
					if (firstArgument !== undefined && ts.isArrayLiteralExpression(firstArgument) && firstArgument.elements.every(ts.isStringLiteral)) {
						for (const key of firstArgument.elements.filter(ts.isStringLiteral)) recordOwner(key, key.text, false)
					} else report(node, 'claimStorageKeys must list its keys as string literals')
				}
				if (!isStorageLayer && largeStateWriterNames.has(node.expression.text)) {
					if (firstArgument !== undefined && ts.isStringLiteral(firstArgument)) recordOwner(firstArgument, firstArgument.text, true)
					else report(node, `${ node.expression.text } must name its key as a string literal`)
				}
			}
			ts.forEachChild(node, visit)
		}
		visit(sourceFile)
		const visitClaimUses = (node: ts.Node) => {
			if (ts.isIdentifier(node) && claimNames.some((claimName) => claimName !== node && claimName.text === node.text) && !isMethodCallOnClaim(node) && !isPropertyName(node)) report(node, `'${ node.text }' claims storage keys, so it may only be used to call its methods in this module`)
			ts.forEachChild(node, visitClaimUses)
		}
		if (claimNames.length > 0) visitClaimUses(sourceFile)
	}
	return violations
}

export const readAppSources = async () => await Promise.all((await collectFilePaths(['app/ts/**/*.{ts,tsx}'])).map(async (file) => [file, await Bun.file(file).text()] as const))

if (import.meta.main) {
	const violations = findStorageOwnerViolations(await readAppSources())
	if (violations.length > 0) {
		console.error(`Each storage key has one module that writes it:\n${ violations.join('\n') }`)
		process.exit(1)
	}
}
