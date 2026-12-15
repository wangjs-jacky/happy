import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { SUPPORTED_LANGUAGE_CODES } from './_all';
import { en as defaultEn } from './_default';

const SOURCE_OF_TRUTH_PATH = 'sources/text/_default.ts';
const TRANSLATIONS_DIR_REL = 'sources/text/translations';
const TRANSLATIONS_DIR_ABS = fileURLToPath(new URL('./translations', import.meta.url));
const TYPECHECK_WORKFLOW_URL = new URL('../../../../.github/workflows/typecheck.yml', import.meta.url);

const SHARED_MINOR_LOCALE_SPREADS = [
    'agentInput.model',
    'codexActivity',
    'delegation',
    'fileWorkspace',
    'messageAnnotations',
    'motionWorkbench',
    'projectGoals',
] as const;

/**
 * Baseline allowlist of pre-existing English fallback spreads (`...projectGoalsBase.*` / `...en.*` / `...baseEn.*`)
 * in locale files. New spreads are forbidden; removing a spread requires removing its entry here so the baseline
 * only shrinks over time.
 */
const ALLOWED_ENGLISH_SPREADS: Record<string, readonly string[]> = {
    'ca.ts': SHARED_MINOR_LOCALE_SPREADS,
    'en.ts': [
        'codexActivity',
        'delegation',
        'fileWorkspace',
        'motionWorkbench',
        'projectGoals',
    ],
    'es.ts': SHARED_MINOR_LOCALE_SPREADS,
    'it.ts': SHARED_MINOR_LOCALE_SPREADS,
    'ja.ts': SHARED_MINOR_LOCALE_SPREADS,
    'pl.ts': SHARED_MINOR_LOCALE_SPREADS,
    'pt.ts': SHARED_MINOR_LOCALE_SPREADS,
    'ru.ts': SHARED_MINOR_LOCALE_SPREADS,
    'zh-Hans.ts': [
        'agentInput.model',
        'devTools',
        'motionWorkbench',
    ],
    'zh-Hant.ts': [
        'agentInput.model',
        'devTools',
        'messageAnnotations',
        'motionWorkbench',
        'projectGoals',
    ],
};

interface LocaleEntry {
    file: string;
    translations: Record<string, unknown>;
}

interface SpreadOccurrence {
    keyPath: string;
    expression: string;
    line: number;
    kind: 'spread' | 'object-assign';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractTranslationLeaves(value: Record<string, unknown>, prefix = ''): Map<string, string> {
    const leaves = new Map<string, string>();

    for (const [key, entry] of Object.entries(value)) {
        const fullKey = prefix ? `${prefix}.${key}` : key;
        if (isPlainRecord(entry)) {
            const nested = extractTranslationLeaves(entry, fullKey);
            if (nested.size === 0) {
                leaves.set(fullKey, 'empty-object');
            } else {
                for (const [nestedKey, nestedKind] of nested) {
                    leaves.set(nestedKey, nestedKind);
                }
            }
        } else {
            const kind = Array.isArray(entry) ? 'array' : entry === null ? 'null' : typeof entry;
            leaves.set(fullKey, kind);
        }
    }

    return leaves;
}

function findKeyParityIssues(
    reference: Record<string, unknown>,
    locales: readonly LocaleEntry[]
): string[] {
    const referenceLeaves = extractTranslationLeaves(reference);
    const referenceKeys = [...referenceLeaves.keys()].sort();
    const referencePrefixes = new Set<string>();
    for (const key of referenceKeys) {
        const segments = key.split('.');
        for (let i = 1; i < segments.length; i += 1) {
            referencePrefixes.add(segments.slice(0, i).join('.'));
        }
    }
    const issues: string[] = [];

    for (const { file, translations } of locales) {
        const localeLeaves = extractTranslationLeaves(translations);

        for (const key of referenceKeys) {
            if (!localeLeaves.has(key)) {
                issues.push(`${file}: missing key \`${key}\` (add \`${key}\` to ${file})`);
                continue;
            }
            const expectedKind = referenceLeaves.get(key)!;
            const actualKind = localeLeaves.get(key)!;
            if (actualKind !== expectedKind) {
                issues.push(
                    `${file}: kind mismatch for key \`${key}\` (expected ${expectedKind}, got ${actualKind})`
                );
            }
        }

        const extraKeys = [...localeLeaves.keys()]
            .filter((key) => {
                if (referenceLeaves.has(key)) {
                    return false;
                }
                if (localeLeaves.get(key) === 'empty-object' && referencePrefixes.has(key)) {
                    return false;
                }
                return true;
            })
            .sort();
        for (const key of extraKeys) {
            issues.push(
                `${file}: extra key \`${key}\` (remove \`${key}\` from ${file} or add it to ${SOURCE_OF_TRUTH_PATH})`
            );
        }
    }

    return issues;
}

function getPropertyKeyName(name: ts.PropertyName, sourceFile: ts.SourceFile): string {
    if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
        return name.text;
    }
    return name.getText(sourceFile);
}

function findSilentSpreadsInSource(sourceText: string, filePath: string): SpreadOccurrence[] {
    const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
    const occurrences: SpreadOccurrence[] = [];

    function visit(node: ts.Node, propPath: readonly string[]) {
        if (ts.isFunctionLike(node)) {
            return;
        }
        if (ts.isSpreadAssignment(node)) {
            const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
            occurrences.push({
                keyPath: propPath.length > 0 ? propPath.join('.') : '<root>',
                expression: node.expression.getText(sourceFile),
                line: line + 1,
                kind: 'spread',
            });
        } else if (
            ts.isCallExpression(node)
            && ts.isPropertyAccessExpression(node.expression)
            && ts.isIdentifier(node.expression.expression)
            && node.expression.expression.text === 'Object'
            && node.expression.name.text === 'assign'
        ) {
            const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
            occurrences.push({
                keyPath: propPath.length > 0 ? propPath.join('.') : '<root>',
                expression: node.getText(sourceFile),
                line: line + 1,
                kind: 'object-assign',
            });
        }

        if (ts.isPropertyAssignment(node)) {
            const key = getPropertyKeyName(node.name, sourceFile);
            visit(node.initializer, [...propPath, key]);
            return;
        }

        ts.forEachChild(node, (child) => visit(child, propPath));
    }

    visit(sourceFile, []);
    return occurrences;
}

function findSpreadAllowlistIssues(
    occurrencesByFile: ReadonlyMap<string, readonly SpreadOccurrence[]>,
    allowlist: Readonly<Record<string, readonly string[]>>
): string[] {
    const issues: string[] = [];

    for (const [fileName, occurrences] of [...occurrencesByFile.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        const fileRelPath = `${TRANSLATIONS_DIR_REL}/${fileName}`;
        const allowedPaths = new Set(allowlist[fileName] ?? []);
        const seenPaths = new Set<string>();

        for (const occurrence of occurrences) {
            seenPaths.add(occurrence.keyPath);
            if (!allowedPaths.has(occurrence.keyPath)) {
                const syntax = occurrence.kind === 'spread' ? `...${occurrence.expression}` : occurrence.expression;
                issues.push(
                    `${fileRelPath}:${occurrence.line}: forbidden silent fallback spread \`${syntax}\` at \`${occurrence.keyPath}\` (translate keys explicitly in ${fileRelPath}, or register \`${occurrence.keyPath}\` in ALLOWED_ENGLISH_SPREADS only if intentionally deferred)`
                );
            }
        }

        const staleEntries = [...allowedPaths]
            .filter((keyPath) => !seenPaths.has(keyPath))
            .sort();
        for (const keyPath of staleEntries) {
            issues.push(
                `${fileRelPath}: stale entry \`${keyPath}\` in ALLOWED_ENGLISH_SPREADS (spread was removed; delete this baseline entry)`
            );
        }
    }

    for (const fileName of Object.keys(allowlist).sort()) {
        if (!occurrencesByFile.has(fileName)) {
            issues.push(
                `${TRANSLATIONS_DIR_REL}/${fileName}: stale file in ALLOWED_ENGLISH_SPREADS (file does not exist)`
            );
        }
    }

    return issues;
}

function localeCodeToExportName(localeCode: string): string {
    return localeCode.replace(/-([a-zA-Z])/g, (_, letter: string) => letter.toUpperCase());
}

function listLocaleFiles(): string[] {
    return readdirSync(TRANSLATIONS_DIR_ABS)
        .filter((file) => file.endsWith('.ts'))
        .sort();
}

async function loadAllLocaleEntries(): Promise<LocaleEntry[]> {
    const files = listLocaleFiles();
    const entries: LocaleEntry[] = [];

    for (const fileName of files) {
        const localeCode = fileName.slice(0, -'.ts'.length);
        const expectedExport = localeCodeToExportName(localeCode);
        const fileAbsPath = join(TRANSLATIONS_DIR_ABS, fileName);
        const mod = (await import(pathToFileURL(fileAbsPath).href)) as Record<string, unknown>;
        const exported = mod[expectedExport];
        if (!isPlainRecord(exported)) {
            throw new Error(
                `${TRANSLATIONS_DIR_REL}/${fileName}: expected named export \`${expectedExport}\` to be a translation object`
            );
        }
        entries.push({
            file: `${TRANSLATIONS_DIR_REL}/${fileName}`,
            translations: exported,
        });
    }

    return entries;
}

describe('translation key parity and spread guard', () => {
    it('matches every SUPPORTED_LANGUAGE_CODES entry to a file in sources/text/translations', () => {
        const expectedFiles = [...SUPPORTED_LANGUAGE_CODES].map((code) => `${code}.ts`).sort();
        const actualFiles = listLocaleFiles();

        expect(actualFiles).toEqual(expectedFiles);
    });

    it('enforces exact key and value-kind parity against en in sources/text/_default.ts for every locale file', async () => {
        const locales = await loadAllLocaleEntries();
        const issues = findKeyParityIssues(defaultEn as unknown as Record<string, unknown>, locales);

        if (issues.length > 0) {
            throw new Error(
                `Translation key parity check failed (source of truth: ${SOURCE_OF_TRUTH_PATH} \`en\`):\n`
                + issues.map((issue) => `  - ${issue}`).join('\n')
            );
        }
    });

    it('forbids unregistered silent English spreads in locale files and keeps the baseline allowlist tight', () => {
        const occurrencesByFile = new Map<string, SpreadOccurrence[]>();

        for (const fileName of listLocaleFiles()) {
            const fileAbsPath = join(TRANSLATIONS_DIR_ABS, fileName);
            const sourceText = readFileSync(fileAbsPath, 'utf8');
            occurrencesByFile.set(fileName, findSilentSpreadsInSource(sourceText, fileAbsPath));
        }

        const issues = findSpreadAllowlistIssues(occurrencesByFile, ALLOWED_ENGLISH_SPREADS);
        if (issues.length > 0) {
            throw new Error(
                'Silent English fallback spread check failed:\n'
                + issues.map((issue) => `  - ${issue}`).join('\n')
            );
        }
    });

    it('is enforced by App CI in .github/workflows/typecheck.yml', () => {
        const typecheckWorkflow = readFileSync(TYPECHECK_WORKFLOW_URL, 'utf8');
        expect(typecheckWorkflow).toContain('sources/text/translationsIntegrity.test.ts');
    });

    describe('checker diagnostics', () => {
        it('lists every missing key, extra key, and kind mismatch with locale file and key name', () => {
            const reference = {
                session: {
                    replyRelayPrompt: 'What do you think of the reply above?',
                    replyRelayAction: ({ agent }: { agent: string }) => `Ask ${agent}`,
                },
                common: {
                    cancel: 'Cancel',
                },
            };

            const issues = findKeyParityIssues(reference, [
                {
                    file: 'sources/text/translations/ja.ts',
                    translations: {
                        session: {
                            replyRelayAction: 'not a function',
                            obsoleteKey: 'stale',
                        },
                        common: {},
                        bogusSection: {},
                    },
                },
            ]);

            expect(issues).toEqual([
                'sources/text/translations/ja.ts: missing key `common.cancel` (add `common.cancel` to sources/text/translations/ja.ts)',
                'sources/text/translations/ja.ts: kind mismatch for key `session.replyRelayAction` (expected function, got string)',
                'sources/text/translations/ja.ts: missing key `session.replyRelayPrompt` (add `session.replyRelayPrompt` to sources/text/translations/ja.ts)',
                'sources/text/translations/ja.ts: extra key `bogusSection` (remove `bogusSection` from sources/text/translations/ja.ts or add it to sources/text/_default.ts)',
                'sources/text/translations/ja.ts: extra key `session.obsoleteKey` (remove `session.obsoleteKey` from sources/text/translations/ja.ts or add it to sources/text/_default.ts)',
            ]);
        });

        it('flags unregistered silent spreads, Object.assign fallbacks, and stale allowlist entries', () => {
            const source = [
                "import { en as projectGoalsBase } from '../_default';",
                'export const ja = {',
                '    motionWorkbench: {',
                '        ...projectGoalsBase.motionWorkbench,',
                '    },',
                '    session: {',
                '        ...projectGoalsBase.session,',
                '    },',
                '    common: Object.assign({}, projectGoalsBase.common),',
                '};',
            ].join('\n');

            const occurrences = findSilentSpreadsInSource(source, 'ja.ts');
            const issues = findSpreadAllowlistIssues(
                new Map([['ja.ts', occurrences]]),
                { 'ja.ts': ['motionWorkbench', 'removedSection'] }
            );

            expect(issues).toEqual([
                'sources/text/translations/ja.ts:7: forbidden silent fallback spread `...projectGoalsBase.session` at `session` (translate keys explicitly in sources/text/translations/ja.ts, or register `session` in ALLOWED_ENGLISH_SPREADS only if intentionally deferred)',
                'sources/text/translations/ja.ts:9: forbidden silent fallback spread `Object.assign({}, projectGoalsBase.common)` at `common` (translate keys explicitly in sources/text/translations/ja.ts, or register `common` in ALLOWED_ENGLISH_SPREADS only if intentionally deferred)',
                'sources/text/translations/ja.ts: stale entry `removedSection` in ALLOWED_ENGLISH_SPREADS (spread was removed; delete this baseline entry)',
            ]);
        });
    });
});
