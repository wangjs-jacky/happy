#!/usr/bin/env node

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_APP_ROOT = path.resolve(SCRIPT_DIR, '..');
export const DEFAULT_BASELINE_PATH = path.join(SCRIPT_DIR, 'no-hex-colors-baseline.json');

const requireFromApp = createRequire(path.join(DEFAULT_APP_ROOT, 'package.json'));
const ts = requireFromApp('typescript');

const HEX_COLOR_RE =
    /(?:^|[^0-9a-zA-Z_/-])(#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4}))(?![0-9a-zA-Z_-])/g;

// Require an explicit reason after the colon so suppressions stay auditable.
const IGNORE_COMMENT_RE = /\/\/\s*no-hex-colors-ignore:\s*\S|\/\*\s*no-hex-colors-ignore:\s*(?!\*\/)\S/;

const EXCLUDED_EXACT_PATHS = new Set([
    // Theme and skin token sources of truth.
    'sources/theme.ts',
    'sources/theme.gen.ts',
    'sources/themePacks.ts',
    'sources/themePacksData.ts',
    'sources/desktopSkin.ts',
    'sources/importedDesktopSkins.generated.ts',
    'sources/unistyles.ts',
    'sources/publicUnistyles.ts',
    // Generated image-effects prompt catalogs (color values are prompt content, not app UI).
    'sources/components/agents/imageStyleCatalog.ts',
    'sources/components/agents/imageStyleCatalogExtras.ts',
    'sources/components/agents/imageEffectsCatalogAdapter.ts',
    // Fixed third-party brand SVG artwork (explicit exception in CLAUDE.md).
    'sources/components/codingAgents/brandIcons.ts',
]);

const EXCLUDED_PATH_REGEXES = [
    /^sources\/(?:dev|trash|test|__tests__|scripts|text)\//,
    /\/(?:dev|__tests__|__mocks__)\//,
    /\.(?:test|spec|testSupport)\.(?:ts|tsx)$/,
    /\.d\.ts$/,
];

export function toPosixPath(filePath) {
    return filePath.split(path.sep).join('/');
}

export function isExcludedRelativePath(relPath) {
    const posix = toPosixPath(relPath).replace(/^\.\//, '');
    if (!posix.startsWith('sources/')) return true;
    if (!/\.(?:ts|tsx)$/.test(posix)) return true;
    if (EXCLUDED_EXACT_PATHS.has(posix)) return true;
    return EXCLUDED_PATH_REGEXES.some((pattern) => pattern.test(posix));
}

function getStringTokenInnerRange(node, sourceFile) {
    const start = node.getStart(sourceFile);
    const end = node.getEnd();
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        return { innerStart: start + 1, innerEnd: Math.max(start + 1, end - 1) };
    }
    if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node)) {
        // Opening quote/`}` is 1 char; closing `${` is 2 chars.
        return { innerStart: start + 1, innerEnd: Math.max(start + 1, end - 2) };
    }
    if (ts.isTemplateTail(node)) {
        // Opening `}` is 1 char; closing `` ` `` is 1 char.
        return { innerStart: start + 1, innerEnd: Math.max(start + 1, end - 1) };
    }
    return null;
}

function hasIgnoreComment(lines, zeroBasedLine) {
    const currentLine = lines[zeroBasedLine] ?? '';
    if (IGNORE_COMMENT_RE.test(currentLine)) return true;
    if (zeroBasedLine > 0) {
        const previousLine = lines[zeroBasedLine - 1] ?? '';
        if (IGNORE_COMMENT_RE.test(previousLine)) return true;
    }
    return false;
}

export function scanSourceText(filePath, sourceText) {
    const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, false, scriptKind);
    const lines = sourceText.split(/\r?\n/);
    const findings = [];

    function visit(node) {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
            ts.forEachChild(node, (child) => {
                if (child !== node.moduleSpecifier) visit(child);
            });
            return;
        }
        if (ts.isExternalModuleReference(node)) {
            return;
        }

        const innerRange = getStringTokenInnerRange(node, sourceFile);
        if (innerRange) {
            const rawSlice = sourceText.slice(innerRange.innerStart, innerRange.innerEnd);
            if (rawSlice.includes('#')) {
                HEX_COLOR_RE.lastIndex = 0;
                let match;
                while ((match = HEX_COLOR_RE.exec(rawSlice)) !== null) {
                    const hex = match[1];
                    const offsetInSlice = match.index + match[0].length - hex.length;
                    const absolutePos = innerRange.innerStart + offsetInSlice;
                    const { line, character } = sourceFile.getLineAndCharacterOfPosition(absolutePos);
                    if (!hasIgnoreComment(lines, line)) {
                        findings.push({
                            line: line + 1,
                            column: character + 1,
                            hex,
                            normalizedHex: hex.toLowerCase(),
                            lineText: (lines[line] ?? '').trim(),
                        });
                    }
                }
            }
            return;
        }

        ts.forEachChild(node, visit);
    }

    visit(sourceFile);
    return findings;
}

export function collectSourceFiles(appRoot) {
    const sourcesDir = path.join(appRoot, 'sources');
    const collected = [];

    function walk(dir) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(fullPath);
            } else if (entry.isFile()) {
                const relPath = toPosixPath(path.relative(appRoot, fullPath));
                if (!isExcludedRelativePath(relPath)) {
                    collected.push({ fullPath, relPath });
                }
            }
        }
    }

    if (fs.existsSync(sourcesDir)) {
        walk(sourcesDir);
    }

    collected.sort((a, b) => a.relPath.localeCompare(b.relPath));
    return collected;
}

export function scanFiles(appRoot, targetPaths = null) {
    let entries;
    if (targetPaths && targetPaths.length > 0) {
        entries = [];
        for (const rawTarget of targetPaths) {
            const fullPath = path.isAbsolute(rawTarget)
                ? rawTarget
                : fs.existsSync(path.resolve(rawTarget))
                    ? path.resolve(rawTarget)
                    : path.resolve(appRoot, rawTarget);
            const relPath = toPosixPath(path.relative(appRoot, fullPath));
            if (!isExcludedRelativePath(relPath)) {
                entries.push({ fullPath, relPath });
            }
        }
        entries.sort((a, b) => a.relPath.localeCompare(b.relPath));
    } else {
        entries = collectSourceFiles(appRoot);
    }

    const findingsByFile = new Map();
    for (const { fullPath, relPath } of entries) {
        const sourceText = fs.readFileSync(fullPath, 'utf8');
        const findings = scanSourceText(fullPath, sourceText);
        if (findings.length > 0) {
            findingsByFile.set(relPath, findings);
        }
    }
    return { scannedFileCount: entries.length, findingsByFile };
}

export function buildBaseline(findingsByFile) {
    const files = {};
    const sortedFiles = [...findingsByFile.keys()].sort((a, b) => a.localeCompare(b));
    for (const relPath of sortedFiles) {
        const counts = new Map();
        for (const finding of findingsByFile.get(relPath)) {
            counts.set(finding.normalizedHex, (counts.get(finding.normalizedHex) ?? 0) + 1);
        }
        const sortedCounts = {};
        for (const hex of [...counts.keys()].sort((a, b) => a.localeCompare(b))) {
            sortedCounts[hex] = counts.get(hex);
        }
        files[relPath] = sortedCounts;
    }

    return {
        version: 1,
        description:
            'Recorded legacy hardcoded hex colors in packages/happy-app/sources. Do not add new entries; use theme.colors.* (or add a semantic token in sources/theme.ts and sources/themePacks.ts).',
        files,
    };
}

export function loadBaseline(baselinePath) {
    const raw = fs.readFileSync(baselinePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.files || typeof parsed.files !== 'object') {
        throw new Error(`Invalid baseline file format: ${baselinePath}`);
    }
    return parsed.files;
}

export function compareAgainstBaseline(findingsByFile, baselineFiles, { checkStale = true } = {}) {
    const newViolations = [];
    let staleEntries = 0;

    for (const [relPath, findings] of findingsByFile.entries()) {
        const allowedForFile = baselineFiles[relPath] ?? {};
        const grouped = new Map();
        for (const finding of findings) {
            const list = grouped.get(finding.normalizedHex);
            if (list) list.push(finding);
            else grouped.set(finding.normalizedHex, [finding]);
        }

        for (const [normalizedHex, list] of grouped.entries()) {
            const allowedCount = allowedForFile[normalizedHex] ?? 0;
            if (list.length > allowedCount) {
                // Report the excess occurrences so line/col output stays focused on newly added colors.
                for (const finding of list.slice(allowedCount)) {
                    newViolations.push({
                        file: relPath,
                        line: finding.line,
                        column: finding.column,
                        hex: finding.hex,
                        normalizedHex,
                        foundCount: list.length,
                        allowedCount,
                        lineText: finding.lineText,
                    });
                }
            }
        }
    }

    if (checkStale) {
        for (const [relPath, allowedForFile] of Object.entries(baselineFiles)) {
            const currentFindings = findingsByFile.get(relPath) ?? [];
            const currentCounts = new Map();
            for (const finding of currentFindings) {
                currentCounts.set(finding.normalizedHex, (currentCounts.get(finding.normalizedHex) ?? 0) + 1);
            }
            for (const [hex, allowedCount] of Object.entries(allowedForFile)) {
                if ((currentCounts.get(hex) ?? 0) < allowedCount) {
                    staleEntries++;
                }
            }
        }
    }

    newViolations.sort((a, b) =>
        a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column
    );

    return { newViolations, staleEntries };
}

export function formatViolation(violation) {
    const baselineNote =
        violation.allowedCount > 0
            ? ` (found ${violation.foundCount} in file, baseline allows ${violation.allowedCount})`
            : '';
    return [
        `${violation.file}:${violation.line}:${violation.column}  no-hex-colors  Hardcoded hex color "${violation.hex}" is not allowed${baselineNote}.`,
        '  Use a semantic token from `theme.colors.*` (or add a new semantic token in `sources/theme.ts` and every pack in `sources/themePacks.ts` / `sources/themePacksData.ts`).',
    ].join('\n');
}

function parseArgs(argv) {
    const options = {
        appRoot: DEFAULT_APP_ROOT,
        baselinePath: DEFAULT_BASELINE_PATH,
        updateBaseline: false,
        useBaseline: true,
        targetPaths: [],
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--update-baseline') {
            options.updateBaseline = true;
        } else if (arg === '--no-baseline') {
            options.useBaseline = false;
        } else if (arg === '--baseline') {
            if (!argv[i + 1]) throw new Error('Missing value for --baseline');
            options.baselinePath = path.resolve(argv[++i]);
        } else if (arg === '--root') {
            if (!argv[i + 1]) throw new Error('Missing value for --root');
            options.appRoot = path.resolve(argv[++i]);
        } else if (arg === '--help' || arg === '-h') {
            options.help = true;
        } else if (arg.startsWith('-')) {
            throw new Error(`Unknown option: ${arg}`);
        } else {
            options.targetPaths.push(arg);
        }
    }

    return options;
}

export function runCli(argv = process.argv.slice(2)) {
    const options = parseArgs(argv);
    if (options.help) {
        console.log(
            [
                'Usage: node packages/happy-app/scripts/check-no-hex-colors.mjs [options] [files...]',
                '',
                'Options:',
                '  --update-baseline    Regenerate no-hex-colors-baseline.json from current sources',
                '  --no-baseline        Ignore the baseline and report every hardcoded hex color',
                '  --baseline <path>    Use a custom baseline JSON file',
                '  --root <dir>         App root directory containing sources/ (default: packages/happy-app)',
            ].join('\n')
        );
        return 0;
    }

    const { scannedFileCount, findingsByFile } = scanFiles(
        options.appRoot,
        options.targetPaths.length > 0 ? options.targetPaths : null
    );

    if (options.updateBaseline) {
        if (options.targetPaths.length > 0) {
            throw new Error('--update-baseline cannot be combined with explicit file arguments');
        }
        const baseline = buildBaseline(findingsByFile);
        fs.writeFileSync(options.baselinePath, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8');
        const totalOccurrences = [...findingsByFile.values()].reduce((sum, list) => sum + list.length, 0);
        console.log(
            `Updated baseline at ${options.baselinePath}: ${totalOccurrences} legacy hex color(s) across ${findingsByFile.size} file(s) (${scannedFileCount} files scanned).`
        );
        return 0;
    }

    const baselineFiles = options.useBaseline ? loadBaseline(options.baselinePath) : {};
    const { newViolations, staleEntries } = compareAgainstBaseline(findingsByFile, baselineFiles, {
        checkStale: options.useBaseline && options.targetPaths.length === 0,
    });

    if (newViolations.length > 0) {
        for (const violation of newViolations) {
            console.error(formatViolation(violation));
        }
        const affectedFiles = new Set(newViolations.map((v) => v.file)).size;
        console.error(
            `\nno-hex-colors: found ${newViolations.length} new hardcoded hex color violation(s) in ${affectedFiles} file(s).`
        );
        console.error(
            'Replace hardcoded hex literals with `theme.colors.*` tokens (or add semantic tokens in `sources/theme.ts` and `sources/themePacks.ts`).'
        );
        console.error(
            'For intentional static brand/artwork exceptions only, add `// no-hex-colors-ignore: <reason>`.'
        );
        return 1;
    }

    const totalBaselineOccurrences = [...findingsByFile.values()].reduce((sum, list) => sum + list.length, 0);
    console.log(
        `no-hex-colors: passed (${scannedFileCount} file(s) checked, 0 new violations; ${totalBaselineOccurrences} baselined legacy occurrence(s)).`
    );
    if (staleEntries > 0) {
        console.log(
            `Note: ${staleEntries} baseline entry/entries were reduced or removed; run \`node packages/happy-app/scripts/check-no-hex-colors.mjs --update-baseline\` to tighten the baseline.`
        );
    }
    return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    try {
        process.exitCode = runCli();
    } catch (error) {
        console.error(`no-hex-colors: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
    }
}
