import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { AGENT_IDS, isAgentId } from './agentIds';
import { AgentIdSchema, CodingAgentIdSchema, supportedCodingAgentIds } from './codingAgents';

type DuplicateKind = 'union' | 'array' | 'comparison-chain';

interface DuplicateMatch {
    file: string;
    line: number;
    kind: DuplicateKind;
}

const SKIP_DIRS = new Set([
    'node_modules',
    'dist',
    '.expo',
    '.next',
    'build',
    'coverage',
    'e2e',
    'trash',
    'generated',
]);

function unwrapParentheses(node: ts.Node): ts.Node {
    let current = node;
    while (ts.isParenthesizedTypeNode(current) || ts.isParenthesizedExpression(current)) {
        current = ts.isParenthesizedTypeNode(current) ? current.type : current.expression;
    }
    return current;
}

function getStringLiteralValue(node: ts.Node): string | null {
    const unwrapped = unwrapParentheses(node);
    if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
        return unwrapped.text;
    }
    if (ts.isLiteralTypeNode(unwrapped) && ts.isStringLiteral(unwrapped.literal)) {
        return unwrapped.literal.text;
    }
    return null;
}

function containsAllAgentIds(literals: ReadonlySet<string>): boolean {
    return AGENT_IDS.every((id) => literals.has(id));
}

function collectOrChainLiterals(expr: ts.Expression, out: Set<string>): void {
    const unwrapped = unwrapParentheses(expr);
    if (ts.isBinaryExpression(unwrapped)) {
        if (unwrapped.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
            collectOrChainLiterals(unwrapped.left, out);
            collectOrChainLiterals(unwrapped.right, out);
            return;
        }
        if (
            unwrapped.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
            || unwrapped.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken
        ) {
            const leftVal = getStringLiteralValue(unwrapped.left);
            const rightVal = getStringLiteralValue(unwrapped.right);
            if (leftVal) out.add(leftVal);
            if (rightVal) out.add(rightVal);
        }
    }
}

export function findDuplicatedFullAgentIdCopies(filePath: string, sourceText: string): DuplicateMatch[] {
    if (!AGENT_IDS.every((id) => sourceText.includes(id))) {
        return [];
    }
    const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, scriptKind);
    const matches: DuplicateMatch[] = [];

    function record(node: ts.Node, kind: DuplicateKind): void {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        matches.push({ file: filePath, line: line + 1, kind });
    }

    function visit(node: ts.Node): void {
        if (ts.isUnionTypeNode(node)) {
            const literals = new Set<string>();
            for (const member of node.types) {
                const value = getStringLiteralValue(member);
                if (value) literals.add(value);
            }
            if (containsAllAgentIds(literals)) {
                record(node, 'union');
            }
        } else if (ts.isArrayLiteralExpression(node)) {
            const literals = new Set<string>();
            for (const element of node.elements) {
                const value = getStringLiteralValue(element);
                if (value) literals.add(value);
            }
            if (containsAllAgentIds(literals)) {
                record(node, 'array');
            }
        } else if (
            ts.isBinaryExpression(node)
            && node.operatorToken.kind === ts.SyntaxKind.BarBarToken
            && !(
                ts.isBinaryExpression(node.parent)
                && node.parent.operatorToken.kind === ts.SyntaxKind.BarBarToken
            )
        ) {
            const literals = new Set<string>();
            collectOrChainLiterals(node, literals);
            if (containsAllAgentIds(literals)) {
                record(node, 'comparison-chain');
            }
        }

        ts.forEachChild(node, visit);
    }

    visit(sourceFile);
    return matches;
}

function collectSourceFiles(dir: string, out: string[]): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
            if (SKIP_DIRS.has(entry.name)) continue;
            collectSourceFiles(join(dir, entry.name), out);
        } else if (
            (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))
            && !entry.name.endsWith('.d.ts')
        ) {
            out.push(join(dir, entry.name));
        }
    }
}

describe('AGENT_IDS and AgentId', () => {
    it('defines unique canonical agent ids', () => {
        expect(new Set(AGENT_IDS).size).toBe(AGENT_IDS.length);
        expect(AGENT_IDS).toEqual(['codex', 'claude', 'opencode', 'antigravity', 'gemini', 'openclaw']);
        for (const id of supportedCodingAgentIds) {
            expect(isAgentId(id)).toBe(true);
        }
    });

    it('validates agent ids via isAgentId and AgentIdSchema', () => {
        for (const id of AGENT_IDS) {
            expect(isAgentId(id)).toBe(true);
            expect(AgentIdSchema.safeParse(id).success).toBe(true);
            expect(CodingAgentIdSchema.safeParse(id).success).toBe(true);
        }

        for (const invalid of ['personal', 'ask', 'acp', 'claude-acp', '', null, undefined, 42]) {
            expect(isAgentId(invalid)).toBe(false);
            expect(AgentIdSchema.safeParse(invalid).success).toBe(false);
        }
    });
});

describe('AgentId single-source-of-truth guardrail', () => {
    it('detects literal full copies while allowing Record mappings, spreads, and narrower subsets', () => {
        const unionCopy = `type Bad = 'claude' | 'codex' | 'gemini' | 'opencode' | 'antigravity' | 'openclaw' | 'personal';`;
        expect(findDuplicatedFullAgentIdCopies('synthetic.ts', unionCopy)).toEqual([
            { file: 'synthetic.ts', line: 1, kind: 'union' },
        ]);

        const enumCopy = `const BadSchema = z.enum(['claude', 'codex', 'gemini', 'opencode', 'antigravity', 'openclaw']);`;
        expect(findDuplicatedFullAgentIdCopies('synthetic.ts', enumCopy)).toEqual([
            { file: 'synthetic.ts', line: 1, kind: 'array' },
        ]);

        const chainCopy = `const ok = x === 'claude' || x === 'codex' || x === 'gemini' || x === 'opencode' || x === 'antigravity' || x === 'openclaw';`;
        expect(findDuplicatedFullAgentIdCopies('synthetic.ts', chainCopy)).toEqual([
            { file: 'synthetic.ts', line: 1, kind: 'comparison-chain' },
        ]);

        const allowed = `
            import { AGENT_IDS, type AgentId } from '@slopus/happy-wire';
            type Narrow = 'claude' | 'codex';
            const withPersonal = [...AGENT_IDS, 'personal'] as const;
            const labels: Record<AgentId, string> = {
                claude: 'Claude',
                codex: 'Codex',
                gemini: 'Gemini',
                opencode: 'OpenCode',
                antigravity: 'Antigravity',
                openclaw: 'OpenClaw',
            };
        `;
        expect(findDuplicatedFullAgentIdCopies('synthetic.ts', allowed)).toEqual([]);
    });

    it('fails if any package outside happy-wire duplicates the full AgentId union or list', () => {
        const thisDir = dirname(fileURLToPath(import.meta.url));
        const packagesRoot = resolve(thisDir, '../..');
        const happyWireRoot = resolve(thisDir, '..');

        const files: string[] = [];
        collectSourceFiles(packagesRoot, files);

        const violations: DuplicateMatch[] = [];
        for (const file of files) {
            if (file === happyWireRoot || file.startsWith(`${happyWireRoot}/`)) {
                continue;
            }
            const sourceText = readFileSync(file, 'utf8');
            const matches = findDuplicatedFullAgentIdCopies(relative(packagesRoot, file), sourceText);
            violations.push(...matches);
        }

        if (violations.length > 0) {
            const details = violations
                .map((v) => `  - packages/${v.file}:${v.line} (${v.kind})`)
                .join('\n');
            throw new Error(
                `Found duplicated full agent-id union/list outside @slopus/happy-wire:\n${details}\n`
                + `Import AgentId, AGENT_IDS, AgentIdSchema, or isAgentId from '@slopus/happy-wire' `
                + `(or '@slopus/happy-wire/agent-ids' for zero-dependency bundles) instead.`,
            );
        }

        expect(violations).toEqual([]);
    });
});
