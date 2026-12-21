import { existsSync, readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const WEB_OVERRIDE_EXTS = ['.web.tsx', '.web.ts', '.web.jsx', '.web.js'];

function unwrap(node: ts.Node): ts.Node {
    if (
        ts.isAsExpression(node)
        || ts.isParenthesizedExpression(node)
        || ts.isSatisfiesExpression(node)
        || ts.isNonNullExpression(node)
    ) {
        return unwrap(node.expression);
    }
    return node;
}

function getPropertyName(name: ts.PropertyName): string | null {
    if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
        return name.text;
    }
    return null;
}

function isZeroFlexValue(initializer: ts.Expression): boolean {
    const node = unwrap(initializer);
    if (ts.isNumericLiteral(node)) {
        return Number(node.text) === 0;
    }
    if (ts.isStringLiteralLike(node)) {
        return node.text.trim() === '0';
    }
    return false;
}

function isZeroFlexBasisValue(initializer: ts.Expression): boolean {
    const node = unwrap(initializer);
    if (ts.isNumericLiteral(node)) {
        return Number(node.text) === 0;
    }
    if (ts.isStringLiteralLike(node)) {
        return /^0(%|px)?$/.test(node.text.trim());
    }
    return false;
}

function isPercentageString(initializer: ts.Expression): boolean {
    const node = unwrap(initializer);
    return ts.isStringLiteralLike(node) && /^\d+(?:\.\d+)?%$/.test(node.text.trim());
}

function hasWebPlatformSibling(filePath: string): boolean {
    if (/\.web\.[tj]sx?$/.test(filePath)) return false;
    const base = filePath.replace(/\.[tj]sx?$/, '');
    return WEB_OVERRIDE_EXTS.some((ext) => existsSync(`${base}${ext}`));
}

export function findWebFlexZeroViolations(sourceText: string, fileLabel: string): string[] {
    if (!/\bflex\b/.test(sourceText)) return [];
    const source = ts.createSourceFile(fileLabel, sourceText, ts.ScriptTarget.Latest);
    const violations: string[] = [];

    const report = (node: ts.Node, message: string) => {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        violations.push(`${fileLabel}:${line + 1} ${message}`);
    };

    function visit(node: ts.Node) {
        if (ts.isObjectLiteralExpression(node)) {
            let flexZeroIndex = -1;
            let flexZeroNode: ts.PropertyAssignment | null = null;
            let flexBasisIndex = -1;
            let flexBasisProp: ts.PropertyAssignment | null = null;
            let percentDimProp: string | null = null;

            node.properties.forEach((prop, index) => {
                if (!ts.isPropertyAssignment(prop)) return;
                const key = getPropertyName(prop.name);
                if (!key) return;
                if (key === 'flex' && isZeroFlexValue(prop.initializer)) {
                    flexZeroIndex = index;
                    flexZeroNode = prop;
                } else if (key === 'flexBasis') {
                    flexBasisIndex = index;
                    flexBasisProp = prop;
                } else if ((key === 'width' || key === 'height') && isPercentageString(prop.initializer)) {
                    percentDimProp = key;
                }
            });

            if (flexZeroNode) {
                if (!flexBasisProp) {
                    const detail = percentDimProp
                        ? `with percentage ${percentDimProp}`
                        : 'without explicit flexBasis';
                    report(
                        flexZeroNode,
                        `Avoid flex: 0 ${detail} in Web-reachable styles (CSS compiles flex: 0 to flex: 0 1 0% and collapses dimensions); use flexGrow: 0, flexShrink: 0, and explicit flexBasis instead.`,
                    );
                } else if (flexBasisIndex < flexZeroIndex) {
                    report(
                        flexZeroNode,
                        'flex: 0 placed after flexBasis overwrites flexBasis to 0% in Web CSS; place flexBasis after flex or use flexGrow/flexShrink/flexBasis without flex: 0.',
                    );
                } else if (percentDimProp && isZeroFlexBasisValue((flexBasisProp as ts.PropertyAssignment).initializer)) {
                    report(
                        flexZeroNode,
                        `flex: 0 with zero flexBasis overrides percentage ${percentDimProp} on the main axis in Web CSS.`,
                    );
                }
            }
        }
        ts.forEachChild(node, visit);
    }

    visit(source);
    return violations;
}

describe('Web flex: 0 collapse layout guard', () => {
    it('flags flex: 0 collapse patterns while allowing explicit flexGrow/flexShrink/flexBasis', () => {
        const badPercent = findWebFlexZeroViolations(
            `const styles = { leftPaneWide: { flex: 0, width: '54%' } };`,
            'badPercent.tsx',
        );
        expect(badPercent).toHaveLength(1);
        expect(badPercent[0]).toContain('percentage width');

        const badBare = findWebFlexZeroViolations(
            `const styles = { labelMultiline: { flex: 0, lineHeight: 17 } };`,
            'badBare.tsx',
        );
        expect(badBare).toHaveLength(1);
        expect(badBare[0]).toContain('without explicit flexBasis');

        const badOrder = findWebFlexZeroViolations(
            `const styles = { row: { flexBasis: 'auto', flex: 0 } };`,
            'badOrder.tsx',
        );
        expect(badOrder).toHaveLength(1);
        expect(badOrder[0]).toContain('placed after flexBasis');

        const safeExplicit = findWebFlexZeroViolations(
            `const styles = {
                leftPaneWide: { flexGrow: 0, flexShrink: 0, flexBasis: '54%', width: '54%' },
                actionsLeft: { flex: 0, flexBasis: 'auto', flexShrink: 0 },
                cssFlex: { flex: '0 0 54%' },
            };`,
            'safe.tsx',
        );
        expect(safeExplicit).toEqual([]);
    });

    it('keeps all Web-reachable happy-app styles free of unguarded flex: 0 collapse hazards', () => {
        const root = fileURLToPath(new URL('../', import.meta.url));
        const files = ts.sys.readDirectory(
            root,
            ['.ts', '.tsx', '.js', '.jsx'],
            ['trash/**', '**/*.ios.*', '**/*.android.*', '**/*.native.*', '**/*.test.*', '**/*.spec.*', '**/*.d.ts'],
            ['**/*'],
        );
        expect(files.length).toBeGreaterThan(0);

        const violations: string[] = [];
        for (const file of files) {
            if (hasWebPlatformSibling(file)) continue;
            const text = readFileSync(file, 'utf8');
            violations.push(...findWebFlexZeroViolations(text, relative(root, file)));
        }
        expect(violations).toEqual([]);
    });
});
