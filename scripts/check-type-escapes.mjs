import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT_DIR = resolve(SCRIPT_DIR, '..');
const DEFAULT_BASELINE_PATH = resolve(SCRIPT_DIR, 'type-escapes-baseline.json');

export const PRODUCTION_SOURCE_ROOTS = [
    'packages/happy-app/sources',
    'packages/happy-cli/src',
    'packages/happy-server/sources',
];

export const RULES = [
    'as-any',
    'explicit-any',
    'ts-ignore',
    'ts-expect-error-without-reason',
    'ts-nocheck',
];

export const RULE_GUIDANCE = {
    'as-any':
        'Do not cast through `as any` / `<any>`. Narrow from `unknown` with type guards or parse external/IPC/socket/API payloads at the boundary with Zod (check `@slopus/happy-wire` for shared message and wire schemas).',
    'explicit-any':
        'Do not introduce new explicit `any` types. Prefer `unknown` with narrowing or Zod `.parse()`/`.safeParse()` at boundaries (check `@slopus/happy-wire` for shared schemas).',
    'ts-ignore':
        'Do not use `@ts-ignore`. Fix the underlying type; if a third-party/platform typing bug forces suppression, use `@ts-expect-error <reason>` with a concrete explanation so TypeScript reports when it becomes stale.',
    'ts-expect-error-without-reason':
        '`@ts-expect-error` must include a clear explanation (at least 3 characters of text, e.g. `// @ts-expect-error react-native-web omits this prop type`).',
    'ts-nocheck':
        'Do not add `@ts-nocheck`. Fix the type errors or validate boundary payloads with `unknown` + Zod (see `@slopus/happy-wire`).',
};

const EXCLUDED_DIRS = new Set([
    'node_modules',
    'dist',
    '__tests__',
    '__mocks__',
    '__testdata__',
    'trash',
    'test',
    'testing',
]);

const TS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const MIN_EXPECT_ERROR_REASON_LEN = 3;

let cachedTs = null;

function loadTypeScript(rootDir = DEFAULT_ROOT_DIR) {
    if (cachedTs) return cachedTs;
    const req = createRequire(import.meta.url);
    const candidates = [
        resolve(rootDir, 'packages/happy-wire/node_modules/typescript'),
        resolve(rootDir, 'packages/happy-app/node_modules/typescript'),
        resolve(rootDir, 'packages/happy-cli/node_modules/typescript'),
        resolve(rootDir, 'packages/happy-server/node_modules/typescript'),
        resolve(DEFAULT_ROOT_DIR, 'packages/happy-wire/node_modules/typescript'),
        'typescript',
    ];
    for (const candidate of candidates) {
        try {
            const mod = req(candidate);
            if (typeof mod?.createSourceFile === 'function' && mod?.ScriptKind && mod?.SyntaxKind) {
                cachedTs = mod;
                return cachedTs;
            }
        } catch {
            // Try next installed workspace location.
        }
    }
    throw new Error(
        'Unable to resolve the TypeScript compiler API. Run `pnpm install` (or `pnpm install --frozen-lockfile --ignore-scripts --filter @slopus/happy-wire`) first.',
    );
}

function toPosixPath(filePath) {
    return filePath.split(sep).join('/');
}

function compareLex(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}

export function isExcludedProductionPath(relPosixPath) {
    const segments = relPosixPath.split('/');
    for (let i = 0; i < segments.length - 1; i++) {
        if (EXCLUDED_DIRS.has(segments[i])) return true;
    }
    const base = segments[segments.length - 1];
    if (!base) return true;
    if (/\.d\.[cm]?ts$/.test(base)) return true;
    if (/\.(?:test|spec|appspec|testSupport|fixture)\.[^/]+$/.test(base)) return true;
    if (/^(?:testSupport\.[^/]+|testDatabase\.ts|test-setup\.[^/]+|vitest\.config\.[^/]+)$/.test(base)) {
        return true;
    }
    return false;
}

export function isTrackedProductionFile(relPosixPath) {
    const normalized = posix.normalize(relPosixPath).replace(/^\.\//, '');
    const inRoot = PRODUCTION_SOURCE_ROOTS.some(
        (root) => normalized === root || normalized.startsWith(`${root}/`),
    );
    if (!inRoot) return false;
    if (!TS_EXTENSIONS.has(extname(normalized))) return false;
    return !isExcludedProductionPath(normalized);
}

export function collectProductionFiles(rootDir = DEFAULT_ROOT_DIR) {
    const files = [];

    function walk(absDir) {
        if (!existsSync(absDir)) return;
        for (const entry of readdirSync(absDir, { withFileTypes: true })) {
            if (entry.isDirectory()) {
                if (EXCLUDED_DIRS.has(entry.name)) continue;
                walk(resolve(absDir, entry.name));
            } else if (entry.isFile() && TS_EXTENSIONS.has(extname(entry.name))) {
                const relPath = toPosixPath(relative(rootDir, resolve(absDir, entry.name)));
                if (!isExcludedProductionPath(relPath)) {
                    files.push(relPath);
                }
            }
        }
    }

    for (const sourceRoot of PRODUCTION_SOURCE_ROOTS) {
        walk(resolve(rootDir, sourceRoot));
    }

    files.sort(compareLex);
    return files;
}

function extractExpectErrorReason(rawComment) {
    const withoutDelimiters = rawComment
        .replace(/^\/+\s*/, '')
        .replace(/^\/\*+\s*/, '')
        .replace(/\*+\/\s*$/, '')
        .replace(/^\*+\s*/, '')
        .trim();
    const afterTag = withoutDelimiters
        .replace(/^@ts-expect-error\b/i, '')
        .replace(/^[\s:\-\u2013\u2014]+/, '')
        .trim();
    return afterTag;
}

function hasValidExpectErrorReason(rawComment) {
    const reason = extractExpectErrorReason(rawComment);
    return reason.length >= MIN_EXPECT_ERROR_REASON_LEN && /[\p{L}\p{N}]/u.test(reason);
}

export function analyzeSource(filePath, sourceText, rootDir = DEFAULT_ROOT_DIR) {
    const ts = loadTypeScript(rootDir);
    const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sourceFile = ts.createSourceFile(
        filePath,
        sourceText,
        ts.ScriptTarget.Latest,
        true,
        scriptKind,
    );

    const lines = sourceText.split(/\r?\n/);
    const findings = [];

    function addFinding(rule, pos) {
        const { line, character } = sourceFile.getLineAndCharacterOfPosition(pos);
        findings.push({
            rule,
            line: line + 1,
            column: character + 1,
            snippet: (lines[line] ?? '').trim(),
        });
    }

    function visit(node) {
        if (node.kind === ts.SyntaxKind.AnyKeyword) {
            const parent = node.parent;
            const isDirectAssertion =
                parent &&
                (parent.kind === ts.SyntaxKind.AsExpression ||
                    parent.kind === ts.SyntaxKind.TypeAssertionExpression) &&
                parent.type === node;
            addFinding(isDirectAssertion ? 'as-any' : 'explicit-any', node.getStart(sourceFile));
        }
        ts.forEachChild(node, visit);
    }
    visit(sourceFile);

    // TypeScript's own parser populates `commentDirectives` with exact JSX-aware
    // locations (skipping string literals and inactive block comments).
    // Parser lookahead can record the same directive offset twice; deduplicate by pos.
    const seenDirectivePos = new Set();
    const commentDirectives = sourceFile.commentDirectives ?? [];
    for (const directive of commentDirectives) {
        const pos = directive.range.pos;
        if (seenDirectivePos.has(pos)) continue;
        seenDirectivePos.add(pos);

        if (directive.type === ts.CommentDirectiveType.Ignore) {
            addFinding('ts-ignore', pos);
        } else if (directive.type === ts.CommentDirectiveType.ExpectError) {
            const raw = sourceText.slice(directive.range.pos, directive.range.end);
            if (!hasValidExpectErrorReason(raw)) {
                addFinding('ts-expect-error-without-reason', pos);
            }
        }
    }

    if (sourceFile.checkJsDirective && sourceFile.checkJsDirective.enabled === false) {
        addFinding('ts-nocheck', sourceFile.checkJsDirective.pos);
    }

    findings.sort((a, b) => a.line - b.line || a.column - b.column || compareLex(a.rule, b.rule));

    const counts = {};
    for (const finding of findings) {
        counts[finding.rule] = (counts[finding.rule] ?? 0) + 1;
    }

    return { counts, findings };
}

export function scanFiles(relPaths, rootDir = DEFAULT_ROOT_DIR) {
    const results = new Map();
    for (const relPath of relPaths) {
        const absPath = resolve(rootDir, relPath);
        const sourceText = readFileSync(absPath, 'utf8');
        results.set(relPath, analyzeSource(relPath, sourceText, rootDir));
    }
    return results;
}

export function buildBaseline(scanResults) {
    const files = {};
    const sortedPaths = [...scanResults.keys()].sort(compareLex);
    for (const relPath of sortedPaths) {
        const { counts } = scanResults.get(relPath);
        const ordered = {};
        let total = 0;
        for (const rule of RULES) {
            const value = counts[rule] ?? 0;
            if (value > 0) {
                ordered[rule] = value;
                total += value;
            }
        }
        if (total > 0) {
            files[relPath] = ordered;
        }
    }
    return {
        version: 1,
        rules: [...RULES],
        files,
    };
}

export function readBaseline(baselinePath = DEFAULT_BASELINE_PATH) {
    if (!existsSync(baselinePath)) {
        throw new Error(
            `Type-escape baseline not found at ${baselinePath}. Run \`pnpm run check:type-escapes:update\` to generate it.`,
        );
    }
    const parsed = JSON.parse(readFileSync(baselinePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.files !== 'object' || parsed.files === null) {
        throw new Error(`Invalid baseline JSON at ${baselinePath}: expected { version, rules, files }.`);
    }
    return parsed;
}

export function compareAgainstBaseline(scanResults, baseline, { partial = false } = {}) {
    const baselineFiles = baseline.files ?? {};
    const regressions = [];
    const improvements = [];
    const totals = Object.fromEntries(RULES.map((rule) => [rule, 0]));

    for (const [relPath, { counts, findings }] of scanResults.entries()) {
        const allowed = baselineFiles[relPath] ?? {};
        for (const rule of RULES) {
            const actual = counts[rule] ?? 0;
            const expected = allowed[rule] ?? 0;
            totals[rule] += actual;
            if (actual > expected) {
                regressions.push({
                    file: relPath,
                    rule,
                    baseline: expected,
                    actual,
                    delta: actual - expected,
                    findings: findings.filter((f) => f.rule === rule),
                });
            } else if (actual < expected) {
                improvements.push({
                    file: relPath,
                    rule,
                    baseline: expected,
                    actual,
                    delta: expected - actual,
                });
            }
        }
    }

    if (!partial) {
        for (const relPath of Object.keys(baselineFiles).sort(compareLex)) {
            if (scanResults.has(relPath)) continue;
            const allowed = baselineFiles[relPath] ?? {};
            for (const rule of RULES) {
                const expected = allowed[rule] ?? 0;
                if (expected > 0) {
                    improvements.push({
                        file: relPath,
                        rule,
                        baseline: expected,
                        actual: 0,
                        delta: expected,
                    });
                }
            }
        }
    }

    regressions.sort((a, b) => compareLex(a.file, b.file) || compareLex(a.rule, b.rule));
    improvements.sort((a, b) => compareLex(a.file, b.file) || compareLex(a.rule, b.rule));

    return {
        ok: regressions.length === 0,
        scannedFileCount: scanResults.size,
        totals,
        regressions,
        improvements,
    };
}

export function formatReport(comparison) {
    const lines = [];
    if (comparison.ok) {
        const summaryParts = RULES.map((rule) => `${rule}=${comparison.totals[rule]}`);
        lines.push(
            `Type-escape check passed (${comparison.scannedFileCount} production files scanned; ${summaryParts.join(', ')}).`,
        );
        if (comparison.improvements.length > 0) {
            const reduced = comparison.improvements.reduce((acc, item) => acc + item.delta, 0);
            lines.push(
                `Nice! ${reduced} existing type escape(s) removed below baseline. Run \`pnpm run check:type-escapes:update\` to ratchet down scripts/type-escapes-baseline.json.`,
            );
        }
        return lines.join('\n');
    }

    const totalAdded = comparison.regressions.reduce((acc, item) => acc + item.delta, 0);
    lines.push(
        `Type-escape check FAILED: +${totalAdded} new violation(s) above baseline across ${new Set(comparison.regressions.map((r) => r.file)).size} file(s).`,
    );
    lines.push('');

    const triggeredRules = new Set();
    for (const reg of comparison.regressions) {
        triggeredRules.add(reg.rule);
        lines.push(
            `  ${reg.file} [${reg.rule}] baseline=${reg.baseline} -> actual=${reg.actual} (+${reg.delta})`,
        );
        for (const finding of reg.findings) {
            const snippet = finding.snippet.length > 140 ? `${finding.snippet.slice(0, 137)}...` : finding.snippet;
            lines.push(`    line ${finding.line}:${finding.column}  ${snippet}`);
        }
    }

    lines.push('');
    lines.push('What to do instead:');
    for (const rule of RULES) {
        if (!triggeredRules.has(rule)) continue;
        lines.push(`  - ${rule}: ${RULE_GUIDANCE[rule]}`);
    }
    lines.push(
        '  - Shared wire contracts live in `packages/happy-wire` (`@slopus/happy-wire`); prefer Zod parsing over `any` casts at API/socket/RPC boundaries.',
    );
    lines.push(
        '  - Do not bump `scripts/type-escapes-baseline.json` to silence new violations; only run `pnpm run check:type-escapes:update` to ratchet counts downward after cleanups.',
    );

    return lines.join('\n');
}

function parseArgs(argv) {
    const options = {
        update: false,
        rootDir: DEFAULT_ROOT_DIR,
        baselinePath: DEFAULT_BASELINE_PATH,
        files: [],
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--update') {
            options.update = true;
        } else if (arg === '--root') {
            const value = argv[++i];
            if (!value) throw new Error('Missing value for --root');
            options.rootDir = resolve(value);
        } else if (arg === '--baseline') {
            const value = argv[++i];
            if (!value) throw new Error('Missing value for --baseline');
            options.baselinePath = resolve(value);
        } else if (arg === '--help' || arg === '-h') {
            options.help = true;
        } else if (arg.startsWith('-')) {
            throw new Error(`Unknown option: ${arg}`);
        } else {
            options.files.push(arg);
        }
    }
    return options;
}

export function runCli(argv, io = { stdout: process.stdout, stderr: process.stderr }) {
    const options = parseArgs(argv);
    if (options.help) {
        io.stdout.write(
            [
                'Usage: node scripts/check-type-escapes.mjs [--update] [--baseline <path>] [--root <dir>] [file ...]',
                '',
                'Checks happy-app, happy-cli, and happy-server production TypeScript files for new type escapes',
                '(as-any, explicit-any, ts-ignore, ts-expect-error without reason, ts-nocheck) against a per-file baseline.',
            ].join('\n') + '\n',
        );
        return 0;
    }

    if (options.update) {
        if (options.files.length > 0) {
            throw new Error('--update cannot be combined with explicit file arguments; regenerate the full baseline.');
        }
        const files = collectProductionFiles(options.rootDir);
        const scanResults = scanFiles(files, options.rootDir);
        const baseline = buildBaseline(scanResults);
        writeFileSync(options.baselinePath, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8');
        const totals = Object.fromEntries(RULES.map((rule) => [rule, 0]));
        for (const counts of Object.values(baseline.files)) {
            for (const rule of RULES) totals[rule] += counts[rule] ?? 0;
        }
        const summary = RULES.map((rule) => `${rule}=${totals[rule]}`).join(', ');
        io.stdout.write(
            `Updated ${toPosixPath(relative(options.rootDir, options.baselinePath))} (${Object.keys(baseline.files).length} files with baseline counts; ${summary}).\n`,
        );
        return 0;
    }

    const partial = options.files.length > 0;
    const targetFiles = partial
        ? options.files.map((f) => toPosixPath(relative(options.rootDir, resolve(options.rootDir, f))))
        : collectProductionFiles(options.rootDir);

    const baseline = readBaseline(options.baselinePath);
    const scanResults = scanFiles(targetFiles, options.rootDir);
    const comparison = compareAgainstBaseline(scanResults, baseline, { partial });
    const report = formatReport(comparison);
    (comparison.ok ? io.stdout : io.stderr).write(`${report}\n`);
    return comparison.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        process.exitCode = runCli(process.argv.slice(2));
    } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    }
}
