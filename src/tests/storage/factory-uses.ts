import { join, relative, sep } from "node:path";
import ts from "typescript";

/** What one source module does with the exports of a watched module. */
export interface ModuleUses {
    /** References to each watched export outside import declarations, by export name. */
    references: Record<string, number>;
    /** Watched exports this module exports again, by export name; `*` for a whole module. */
    reexports: string[];
    /** Whether this module imports a watched module at run time with `import()` or `require()`. */
    dynamicImport: boolean;
    /** Namespace, default and `import x = require()` imports of a watched module. */
    namespaceImports: number;
    /** Element accesses (`ns[...]`) on such a namespace. */
    elementAccesses: number;
    /** Uses the finder cannot attribute to an export: a computed element access, a namespace used as a value. */
    unresolved: number;
}

const root = process.cwd();
const { options } = ts.parseJsonConfigFileContent(
    ts.readConfigFile(join(root, "tsconfig.json"), ts.sys.readFile).config,
    ts.sys,
    root,
);
const resolutions = ts.createModuleResolutionCache(
    root,
    (name) => name,
    options,
);

function isWatched(
    from: string,
    specifier: string,
    watched: readonly string[],
): boolean {
    const resolved = ts.resolveModuleName(
        specifier,
        join(root, from),
        options,
        ts.sys,
        resolutions,
    ).resolvedModule;
    if (!resolved || resolved.isExternalLibraryImport) return false;
    return watched.includes(
        relative(root, resolved.resolvedFileName).split(sep).join("/"),
    );
}

function isNamespaceDestructuring(
    node: ts.Node,
    namespaces: Set<string>,
): node is ts.VariableDeclaration & { name: ts.ObjectBindingPattern } {
    return (
        ts.isVariableDeclaration(node) &&
        ts.isObjectBindingPattern(node.name) &&
        node.initializer !== undefined &&
        ts.isIdentifier(node.initializer) &&
        namespaces.has(node.initializer.text)
    );
}

/**
 * Finds the references a module makes to the named exports of `watched` modules (paths from
 * the repository root, with extension), resolving specifiers with the project's TypeScript
 * module resolution. Follows aliased imports, namespace imports with their
 * property and element accesses and destructuring, counts any use of a binding (a call or a
 * value), and reports re-exports, run-time imports and uses it cannot attribute.
 */
export function findModuleUses(
    path: string,
    text: string,
    watched: readonly string[],
    exportNames: readonly string[],
): ModuleUses {
    const source = ts.createSourceFile(
        path,
        text,
        ts.ScriptTarget.Latest,
        true,
        path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const named = new Map<string, string>();
    const namespaces = new Set<string>();
    const uses: ModuleUses = {
        references: {},
        reexports: [],
        dynamicImport: false,
        namespaceImports: 0,
        elementAccesses: 0,
        unresolved: 0,
    };
    const count = (name: string) => {
        uses.references[name] = (uses.references[name] ?? 0) + 1;
    };
    const addNamespace = (name: string) => {
        namespaces.add(name);
        uses.namespaceImports++;
    };

    for (const statement of source.statements) {
        if (
            ts.isImportDeclaration(statement) &&
            ts.isStringLiteral(statement.moduleSpecifier) &&
            isWatched(path, statement.moduleSpecifier.text, watched)
        ) {
            const clause = statement.importClause;
            if (clause?.name) addNamespace(clause.name.text);
            const bindings = clause?.namedBindings;
            if (bindings && ts.isNamespaceImport(bindings))
                addNamespace(bindings.name.text);
            if (bindings && ts.isNamedImports(bindings)) {
                for (const element of bindings.elements) {
                    const imported = (element.propertyName ?? element.name)
                        .text;
                    if (exportNames.includes(imported))
                        named.set(element.name.text, imported);
                }
            }
        }
        if (
            ts.isImportEqualsDeclaration(statement) &&
            ts.isExternalModuleReference(statement.moduleReference) &&
            ts.isStringLiteral(statement.moduleReference.expression) &&
            isWatched(path, statement.moduleReference.expression.text, watched)
        )
            addNamespace(statement.name.text);
        if (
            ts.isExportDeclaration(statement) &&
            statement.moduleSpecifier &&
            ts.isStringLiteral(statement.moduleSpecifier) &&
            isWatched(path, statement.moduleSpecifier.text, watched)
        ) {
            const exportClause = statement.exportClause;
            if (!exportClause || ts.isNamespaceExport(exportClause)) {
                uses.reexports.push("*");
            } else {
                for (const element of exportClause.elements) {
                    const exported = (element.propertyName ?? element.name)
                        .text;
                    if (exportNames.includes(exported))
                        uses.reexports.push(exported);
                }
            }
        }
    }

    function collectDestructuring(node: ts.Node): void {
        if (isNamespaceDestructuring(node, namespaces)) {
            for (const element of node.name.elements) {
                const property = element.propertyName ?? element.name;
                if (
                    element.dotDotDotToken ||
                    !ts.isIdentifier(element.name) ||
                    !(ts.isIdentifier(property) || ts.isStringLiteral(property))
                ) {
                    uses.unresolved++;
                    continue;
                }
                if (exportNames.includes(property.text))
                    named.set(element.name.text, property.text);
            }
        }
        ts.forEachChild(node, collectDestructuring);
    }
    collectDestructuring(source);

    const exported = (name: string) => {
        const imported = named.get(name);
        if (imported) uses.reexports.push(imported);
        if (namespaces.has(name)) uses.reexports.push("*");
    };

    function visit(node: ts.Node): void {
        if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node))
            return;
        if (ts.isExportDeclaration(node)) {
            if (!node.moduleSpecifier && node.exportClause) {
                if (ts.isNamedExports(node.exportClause))
                    for (const element of node.exportClause.elements)
                        exported((element.propertyName ?? element.name).text);
            }
            return;
        }
        if (ts.isExportAssignment(node) && ts.isIdentifier(node.expression)) {
            exported(node.expression.text);
            return;
        }
        if (isNamespaceDestructuring(node, namespaces)) {
            for (const element of node.name.elements)
                if (element.initializer) visit(element.initializer);
            return;
        }
        if (
            ts.isCallExpression(node) &&
            node.arguments.length > 0 &&
            ts.isStringLiteralLike(node.arguments[0]) &&
            (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
                (ts.isIdentifier(node.expression) &&
                    node.expression.text === "require")) &&
            isWatched(path, node.arguments[0].text, watched)
        ) {
            uses.dynamicImport = true;
        }
        if (
            ts.isPropertyAccessExpression(node) &&
            ts.isIdentifier(node.expression) &&
            namespaces.has(node.expression.text)
        ) {
            if (exportNames.includes(node.name.text)) count(node.name.text);
            return;
        }
        if (
            ts.isElementAccessExpression(node) &&
            ts.isIdentifier(node.expression) &&
            namespaces.has(node.expression.text)
        ) {
            uses.elementAccesses++;
            const argument = node.argumentExpression;
            if (ts.isStringLiteralLike(argument)) {
                if (exportNames.includes(argument.text)) count(argument.text);
            } else {
                uses.unresolved++;
                visit(argument);
            }
            return;
        }
        if (ts.isIdentifier(node)) {
            const parent = node.parent;
            const isPropertyName =
                (ts.isPropertyAccessExpression(parent) &&
                    parent.name === node) ||
                (ts.isPropertyAssignment(parent) && parent.name === node);
            if (!isPropertyName) {
                const imported = named.get(node.text);
                if (imported) count(imported);
                if (namespaces.has(node.text)) uses.unresolved++;
            }
        }
        ts.forEachChild(node, visit);
    }
    visit(source);
    return uses;
}
