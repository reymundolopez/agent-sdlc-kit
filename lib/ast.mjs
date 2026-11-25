import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, extname, resolve, basename, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';

const IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  '.turbo',
  '.git',
  '.bv',
  '.system_generated',
  'coverage',
  'build',
  'exports',
  'proofs'
]);

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.mjs', '.js', '.cjs', '.prisma']);

// Module-level cache for the TypeScript compiler so loops don't repeatedly await import()
let cachedTs = null;

async function loadTypeScript(repoDir) {
  if (cachedTs) return cachedTs;
  const tsCandidates = [
    join(repoDir, 'node_modules', 'typescript', 'lib', 'typescript.js'),
    join(repoDir, '..', 'bv-ososapp', 'node_modules', 'typescript', 'lib', 'typescript.js')
  ];
  for (const cand of tsCandidates) {
    if (existsSync(cand)) {
      try {
        const mod = await import(cand);
        cachedTs = mod.default || mod;
        return cachedTs;
      } catch {}
    }
  }
  return null;
}

/**
 * Resolves a file path relative to repoDir, normalizing double-prefixed paths
 * (e.g. `bv-ososapp/apps/...` when repoDir ends with `bv-ososapp`).
 */
function resolveRepoFile(filePath, repoDir) {
  const direct = resolve(repoDir, filePath);
  if (existsSync(direct)) return direct;

  const base = basename(repoDir);
  if (base && filePath.startsWith(`${base}/`)) {
    const stripped = filePath.slice(base.length + 1);
    const fromStripped = resolve(repoDir, stripped);
    if (existsSync(fromStripped)) return fromStripped;
  }

  const fromParent = resolve(dirname(repoDir), filePath);
  if (existsSync(fromParent)) return fromParent;

  return null;
}

/**
 * Extracts structured symbol outline with exact L<start>-L<end> line ranges
 * using TypeScript Compiler API when available, falling back to a deterministic brace-tracking AST scanner.
 */
export async function extractFileOutline(filePath, repoDir = process.cwd()) {
  const fullPath = resolveRepoFile(filePath, repoDir);
  if (!fullPath) {
    throw new Error(`File not found: ${filePath}`);
  }
  const sourceText = readFileSync(fullPath, 'utf8');
  const lines = sourceText.split('\n');
  const totalLines = lines.length;
  const relPath = relative(repoDir, fullPath);

  const ts = await loadTypeScript(repoDir);

  const symbols = [];

  if (ts && /\.(ts|tsx|js|mjs|cjs)$/.test(fullPath)) {
    const sf = ts.createSourceFile(
      fullPath,
      sourceText,
      ts.ScriptTarget.Latest,
      true,
      fullPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    );

    const getLine = pos => sf.getLineAndCharacterOfPosition(pos).line + 1;

    function visit(node, parentName = '') {
      const startLine = getLine(node.getStart(sf));
      const endLine = getLine(node.getEnd());
      const isExported =
        node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) || Boolean(parentName);

      if (ts.isFunctionDeclaration(node) && node.name) {
        const name = node.name.text;
        const firstLine = lines[startLine - 1]?.trim().replace(/\s*\{$/, '') || name;
        symbols.push({
          kind: 'function',
          name: parentName ? `${parentName}.${name}` : name,
          exported: isExported,
          startLine,
          endLine,
          signature: firstLine.slice(0, 120)
        });
      } else if (ts.isClassDeclaration(node) && node.name) {
        const className = node.name.text;
        symbols.push({
          kind: 'class',
          name: className,
          exported: isExported,
          startLine,
          endLine,
          signature: `class ${className}`
        });
        node.members.forEach(member => {
          if ((ts.isMethodDeclaration(member) || ts.isPropertyDeclaration(member)) && member.name) {
            const mName = member.name.getText(sf);
            const mStart = getLine(member.getStart(sf));
            const mEnd = getLine(member.getEnd());
            const mLine = lines[mStart - 1]?.trim().replace(/\s*\{$/, '') || mName;
            symbols.push({
              kind: ts.isMethodDeclaration(member) ? 'method' : 'property',
              name: `${className}.${mName}`,
              exported: true,
              startLine: mStart,
              endLine: mEnd,
              signature: mLine.slice(0, 120)
            });
          }
        });
        return;
      } else if (ts.isInterfaceDeclaration(node) && node.name) {
        symbols.push({
          kind: 'interface',
          name: node.name.text,
          exported: isExported,
          startLine,
          endLine,
          signature: `interface ${node.name.text}`
        });
      } else if (ts.isTypeAliasDeclaration(node) && node.name) {
        symbols.push({
          kind: 'type',
          name: node.name.text,
          exported: isExported,
          startLine,
          endLine,
          signature: lines[startLine - 1]?.trim().slice(0, 120) || `type ${node.name.text}`
        });
      } else if (ts.isEnumDeclaration(node) && node.name) {
        symbols.push({
          kind: 'enum',
          name: node.name.text,
          exported: isExported,
          startLine,
          endLine,
          signature: `enum ${node.name.text}`
        });
      } else if (ts.isVariableStatement(node)) {
        node.declarationList.declarations.forEach(decl => {
          if (ts.isIdentifier(decl.name)) {
            const vStart = getLine(node.getStart(sf));
            const vEnd = getLine(node.getEnd());
            const isFunc =
              decl.initializer &&
              (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer));
            if (isExported || isFunc || vEnd - vStart >= 3) {
              symbols.push({
                kind: isFunc ? 'function' : 'const',
                name: decl.name.text,
                exported: isExported,
                startLine: vStart,
                endLine: vEnd,
                signature: lines[vStart - 1]?.trim().slice(0, 120) || decl.name.text
              });
            }
          }
        });
      }
      ts.forEachChild(node, child => visit(child, parentName));
    }

    visit(sf);
  } else {
    // Fallback regex + brace counter for .prisma or non-TS files
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      const match = trimmed.match(
        /^(?:export\s+)?(?:async\s+)?(function|class|interface|type|enum|const|model)\s+([A-Za-z0-9_]+)/
      );
      if (match) {
        const kind = match[1];
        const name = match[2];
        const startLine = i + 1;
        let endLine = startLine;
        let braceDepth = 0;
        let startedBraces = false;
        for (let j = i; j < Math.min(lines.length, i + 300); j++) {
          for (const ch of lines[j]) {
            if (ch === '{') {
              braceDepth++;
              startedBraces = true;
            } else if (ch === '}') {
              braceDepth--;
            }
          }
          if (startedBraces && braceDepth <= 0) {
            endLine = j + 1;
            break;
          }
          if (!startedBraces && lines[j].trim().endsWith(';')) {
            endLine = j + 1;
            break;
          }
        }
        symbols.push({
          kind,
          name,
          exported: trimmed.startsWith('export ') || kind === 'model',
          startLine,
          endLine,
          signature: trimmed.slice(0, 120)
        });
      }
    }
  }

  return {
    file: relPath,
    totalLines,
    symbols
  };
}

/**
 * Runs ripgrep (rg --json) and returns compact file:L<start>-L<end> matches (<= 50 matches)
 */
export function runRipgrepSearch(query, searchPath, repoDir = process.cwd(), opts = {}) {
  const { ignoreCase = false, glob = null, limit = 25 } = opts || {};
  const maxResults = Math.min(Math.max(1, Number(limit) || 25), 50);
  const target = searchPath ? resolve(repoDir, searchPath) : repoDir;
  const rgArgs = [
    '--json',
    '--max-count=10',
    '--glob=!node_modules/**',
    '--glob=!dist/**',
    '--glob=!.git/**',
    '--glob=!.bv/**',
    '--glob=!pnpm-lock.yaml'
  ];
  if (ignoreCase) rgArgs.push('-i');
  if (glob) rgArgs.push(`--glob=${glob}`);
  rgArgs.push(query, target);

  const res = spawnSync('rg', rgArgs, { cwd: repoDir, encoding: 'utf8', timeout: 10000 });
  const matches = [];
  if (!res.error && res.stdout) {
    for (const line of res.stdout.split('\n')) {
      if (!line.trim()) continue;
      try {
        const evt = JSON.parse(line);
        if (evt.type === 'match') {
          const p = relative(repoDir, evt.data.path.text);
          const lineNum = evt.data.line_number;
          const text = (evt.data.lines.text || '').trim().slice(0, 110);
          const startRange = Math.max(1, lineNum - 5);
          const endRange = lineNum + 15;
          matches.push({
            file: p,
            line: lineNum,
            range: `${p}:L${startRange}-L${endRange}`,
            text
          });
          if (matches.length >= maxResults) break;
        }
      } catch {}
    }
  }

  // Fallback to git grep if rg is not installed (e.g. CI runner) or errored
  if (matches.length === 0 && (res.error || res.status !== 0)) {
    try {
      const relTarget = searchPath ? (relative(repoDir, target) || '.') : '.';
      const gitArgs = ['grep', '-n', '-I', '--max-depth=10'];
      if (ignoreCase) gitArgs.push('-i');
      gitArgs.push('-e', query, '--', relTarget);
      const gitRes = spawnSync('git', gitArgs, { cwd: repoDir, encoding: 'utf8', timeout: 10000 });
      if (gitRes.stdout) {
        for (const line of gitRes.stdout.split('\n')) {
          if (!line.trim()) continue;
          const parts = line.split(':');
          if (parts.length >= 3) {
            const p = parts[0];
            const lineNum = parseInt(parts[1], 10);
            if (!isNaN(lineNum)) {
              const text = parts.slice(2).join(':').trim().slice(0, 110);
              const startRange = Math.max(1, lineNum - 5);
              const endRange = lineNum + 15;
              matches.push({
                file: p,
                line: lineNum,
                range: `${p}:L${startRange}-L${endRange}`,
                text
              });
              if (matches.length >= maxResults) break;
            }
          }
        }
      }
    } catch {}
  }
  return matches;
}

/**
 * Deterministically slices the codebase for query keywords or target files,
 * producing both a Markdown AST summary and structured symbol ranges.
 */
export async function generateRepoSlice({ query = '', files = [], repoDir = process.cwd() }) {
  const matchedPaths = new Set();
  for (const f of files) {
    const full = resolveRepoFile(f, repoDir);
    if (full) matchedPaths.add(full);
  }

  const qLower = query.toLowerCase().trim();
  const keywords = qLower
    .split(/[\s,]+/)
    .map(k => k.trim())
    .filter(k => k.length >= 2);

  // Skip directory walk completely when explicit files are given without a search query
  const shouldWalk = !(files.length > 0 && !qLower);

  let orderedPaths = Array.from(matchedPaths);

  if (shouldWalk) {
    const searchRoots = [
      repoDir,
      join(repoDir, 'apps/backend/src'),
      join(repoDir, 'apps/spirit/src'),
      join(repoDir, 'apps/storefront/src'),
      join(repoDir, 'packages')
    ].filter(existsSync);

    const scored = []; // { fullPath, score }

    function walk(dir, depth = 0) {
      if (depth > 6) return;
      if (keywords.length === 0 && matchedPaths.size >= 40) return;
      let entries = [];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (
            dir === repoDir &&
            ['apps', 'packages', 'tools', '.context'].includes(entry.name) &&
            searchRoots.length > 1
          ) {
            continue;
          }
          walk(fullPath, depth + 1);
        } else if (entry.isFile()) {
          const ext = extname(entry.name);
          if (['.ts', '.tsx', '.mjs', '.js', '.prisma'].includes(ext) || entry.name === '.env.schema') {
            if (matchedPaths.has(fullPath)) continue;
            if (keywords.length === 0) {
              matchedPaths.add(fullPath);
              if (matchedPaths.size >= 40) return;
              continue;
            }
            const rel = relative(repoDir, fullPath).toLowerCase();
            let relHits = 0;
            const missingKws = [];
            for (const kw of keywords) {
              if (rel.includes(kw)) relHits++;
              else missingKws.push(kw);
            }
            let contentHits = 0;
            if (missingKws.length > 0) {
              try {
                const snippet = readFileSync(fullPath, 'utf8').slice(0, 8000).toLowerCase();
                for (const kw of missingKws) {
                  if (snippet.includes(kw)) contentHits++;
                }
              } catch {}
            }
            const totalHits = relHits + contentHits;
            if (totalHits > 0) {
              // Primary key: unique keyword matches (AND > OR); tie-breaker: path matches
              scored.push({ fullPath, score: totalHits * 10 + relHits });
            }
          }
        }
      }
    }

    for (const root of searchRoots) {
      walk(root);
    }

    if (keywords.length > 0) {
      scored.sort((a, b) => b.score - a.score);
      for (const item of scored.slice(0, 40)) {
        matchedPaths.add(item.fullPath);
      }
    }
    orderedPaths = Array.from(matchedPaths);
  }

  const slices = [];
  for (const fullPath of orderedPaths.slice(0, 20)) {
    try {
      const outline = await extractFileOutline(fullPath, repoDir);
      slices.push({
        path: outline.file,
        totalLines: outline.totalLines,
        symbols: outline.symbols.slice(0, 10)
      });
    } catch {}
  }

  const markdown = [
    `# 🗺️ Deterministic Repository AST Slice`,
    `**Query:** \`${query || '*'}\` | **Matched Files:** ${matchedPaths.size} | Generated in <100ms`,
    ``,
    `### 🎯 Relevant Target Files & Exported Symbols:`,
    ...slices.map(f => {
      const symList =
        f.symbols.length > 0
          ? f.symbols
              .map(s => `  - \`L${s.startLine}-L${s.endLine}\`: \`${s.signature}\``)
              .join('\n')
          : `  - *(Internal module / ${f.totalLines} lines)*`;
      return `- **[\`${f.path}\`](file:///${join(repoDir, f.path)})** (${f.totalLines} lines):\n${symList}`;
    }),
    ``,
    `*Note: Subagents should directly view and edit these target line ranges without running exploratory \`find\`, \`grep\`, or whole-file reads > 200 lines.*`
  ].join('\n');

  return {
    matchedCount: matchedPaths.size,
    slices,
    markdown
  };
}

/**
 * Builds a fast directory + exported-symbol map of the repository or a subdirectory.
 */
export async function buildRepoMap({ dir = '', repoDir = process.cwd(), maxFiles = 60, includeMethods = false } = {}) {
  const targetDir = dir ? resolveRepoFile(dir, repoDir) : repoDir;
  if (dir && !targetDir) {
    throw new Error(`Directory not found: ${dir} (codeDir: ${repoDir})`);
  }
  const root = relative(repoDir, targetDir) || '.';
  if (!existsSync(targetDir)) {
    return { root, totalFiles: 0, entries: [] };
  }

  const discovered = [];
  function walk(currentDir, depth = 0) {
    if (depth > 8) return;
    let entries = [];
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile() && CODE_EXTENSIONS.has(extname(entry.name))) {
        discovered.push(fullPath);
      }
    }
  }

  walk(targetDir);

  const cap = Math.max(1, Number(maxFiles) || 60);
  const entries = [];
  for (const fullPath of discovered.slice(0, cap)) {
    try {
      const outline = await extractFileOutline(fullPath, repoDir);
      entries.push({
        file: outline.file,
        lines: outline.totalLines,
        exports: outline.symbols
        .filter(
          s =>
            s.exported &&
            (includeMethods || (s.kind !== 'method' && s.kind !== 'property' && !s.name.includes('.')))
        )
        .map(s => s.name)
      });
    } catch {}
  }

  return {
    root,
    totalFiles: discovered.length,
    entries
  };
}

/**
 * Finds exact symbol definitions using ripgrep candidate narrowing + AST outline matching.
 */
export async function findSymbol({ name, searchPath = '', repoDir = process.cwd(), limit = 25 } = {}) {
  if (!name) return { name: name || '', definitions: [] };
  const maxDefs = Math.max(1, Number(limit) || 25);
  const target = searchPath ? resolve(repoDir, searchPath) : repoDir;

  const candidateFiles = [];
  const rgArgs = [
    '--files-with-matches',
    '-w',
    '--glob=!node_modules/**',
    '--glob=!dist/**',
    '--glob=!.git/**',
    '--glob=!.bv/**',
    '--glob=!pnpm-lock.yaml',
    '--',
    name,
    target
  ];
  const res = spawnSync('rg', rgArgs, { cwd: repoDir, encoding: 'utf8', timeout: 10000 });
  if (!res.error && res.stdout) {
    for (const line of res.stdout.split('\n')) {
      const trimmed = line.trim();
      if (trimmed) candidateFiles.push(trimmed);
    }
  } else if (res.error || res.status !== 0) {
    try {
      const relTarget = searchPath ? (relative(repoDir, target) || '.') : '.';
      const gitRes = spawnSync(
        'git',
        ['grep', '-l', '-I', '-w', '-e', name, '--', relTarget],
        { cwd: repoDir, encoding: 'utf8', timeout: 10000 }
      );
      if (gitRes.stdout) {
        for (const line of gitRes.stdout.split('\n')) {
          const trimmed = line.trim();
          if (trimmed) candidateFiles.push(resolve(repoDir, trimmed));
        }
      }
    } catch {}
  }

  const definitions = [];
  for (const cand of candidateFiles) {
    if (definitions.length >= maxDefs) break;
    try {
      const outline = await extractFileOutline(cand, repoDir);
      for (const sym of outline.symbols) {
        if (sym.name === name || sym.name.endsWith(`.${name}`)) {
          definitions.push({
            file: outline.file,
            line: sym.startLine,
            endLine: sym.endLine,
            kind: sym.kind,
            signature: sym.signature
          });
          if (definitions.length >= maxDefs) break;
        }
      }
    } catch {}
  }

  return { name, definitions };
}

/**
 * Finds word-boundary references to a symbol across the repo.
 */
export function findSymbolRefs({ name, searchPath = '', repoDir = process.cwd(), limit = 30 } = {}) {
  if (!name) return { name: name || '', refs: [] };
  const maxRefs = Math.max(1, Number(limit) || 30);
  const target = searchPath ? resolve(repoDir, searchPath) : repoDir;

  const rgArgs = [
    '--json',
    '-w',
    '--max-count=15',
    '--glob=!node_modules/**',
    '--glob=!dist/**',
    '--glob=!.git/**',
    '--glob=!.bv/**',
    '--glob=!pnpm-lock.yaml',
    '--',
    name,
    target
  ];
  const res = spawnSync('rg', rgArgs, { cwd: repoDir, encoding: 'utf8', timeout: 10000 });
  const refs = [];
  if (!res.error && res.stdout) {
    for (const line of res.stdout.split('\n')) {
      if (!line.trim()) continue;
      try {
        const evt = JSON.parse(line);
        if (evt.type === 'match') {
          const p = relative(repoDir, evt.data.path.text);
          const lineNum = evt.data.line_number;
          refs.push({
            file: p,
            line: lineNum,
            range: `${p}:L${lineNum}-L${lineNum}`,
            text: (evt.data.lines.text || '').trim().slice(0, 120)
          });
          if (refs.length >= maxRefs) break;
        }
      } catch {}
    }
  }

  if (refs.length === 0 && (res.error || res.status !== 0)) {
    try {
      const relTarget = searchPath ? (relative(repoDir, target) || '.') : '.';
      const gitRes = spawnSync(
        'git',
        ['grep', '-n', '-I', '-w', '-e', name, '--', relTarget],
        { cwd: repoDir, encoding: 'utf8', timeout: 10000 }
      );
      if (gitRes.stdout) {
        for (const line of gitRes.stdout.split('\n')) {
          if (!line.trim()) continue;
          const parts = line.split(':');
          if (parts.length >= 3) {
            const p = parts[0];
            const lineNum = parseInt(parts[1], 10);
            if (!isNaN(lineNum)) {
              refs.push({
                file: p,
                line: lineNum,
                range: `${p}:L${lineNum}-L${lineNum}`,
                text: parts.slice(2).join(':').trim().slice(0, 120)
              });
              if (refs.length >= maxRefs) break;
            }
          }
        }
      }
    } catch {}
  }

  return { name, refs };
}

/**
 * Reads exact numbered source lines for symbol targets (`file:SymbolName` or `file:L10-L40`).
 */
export async function readSymbolBodies({ targets = [], repoDir = process.cwd(), maxLinesPerSymbol = 200 } = {}) {
  const maxLines = Math.max(1, Number(maxLinesPerSymbol) || 200);
  const items = [];

  for (const target of targets) {
    const colonIdx = typeof target === 'string' ? target.lastIndexOf(':') : -1;
    if (colonIdx <= 0) {
      items.push({
        target,
        ok: false,
        file: target || '',
        symbol: null,
        startLine: 0,
        endLine: 0,
        truncated: false,
        code: '',
        error: 'Invalid target format; expected file:SymbolName or file:Lstart-Lend'
      });
      continue;
    }

    const filePart = target.slice(0, colonIdx);
    const specPart = target.slice(colonIdx + 1);
    const fullPath = resolveRepoFile(filePart, repoDir);
    if (!fullPath) {
      items.push({
        target,
        ok: false,
        file: filePart,
        symbol: specPart,
        startLine: 0,
        endLine: 0,
        truncated: false,
        code: '',
        error: `File not found: ${filePart}`
      });
      continue;
    }

    const relFile = relative(repoDir, fullPath);
    const lines = readFileSync(fullPath, 'utf8').split('\n');
    const rangeMatch = specPart.match(/^L?(\d+)(?:-L?(\d+))?$/);

    let startLine = 0;
    let rawEnd = 0;
    let symbolName = null;

    if (rangeMatch) {
      startLine = Math.max(1, parseInt(rangeMatch[1], 10));
      rawEnd = rangeMatch[2] ? parseInt(rangeMatch[2], 10) : startLine;
    } else {
      symbolName = specPart;
      try {
        const outline = await extractFileOutline(fullPath, repoDir);
        const sym =
          outline.symbols.find(s => s.name === specPart) ||
          outline.symbols.find(s => s.name.endsWith(`.${specPart}`));
        if (!sym) {
          items.push({
            target,
            ok: false,
            file: relFile,
            symbol: specPart,
            startLine: 0,
            endLine: 0,
            truncated: false,
            code: '',
            error: `Symbol not found: ${specPart}`
          });
          continue;
        }
        startLine = sym.startLine;
        rawEnd = sym.endLine;
        symbolName = sym.name;
      } catch (err) {
        items.push({
          target,
          ok: false,
          file: relFile,
          symbol: specPart,
          startLine: 0,
          endLine: 0,
          truncated: false,
          code: '',
          error: err.message
        });
        continue;
      }
    }

    const effectiveEnd = Math.min(rawEnd, lines.length);
    const clampedEnd = Math.min(effectiveEnd, startLine + maxLines - 1);
    const truncated = effectiveEnd > clampedEnd;
    const code = lines
      .slice(startLine - 1, clampedEnd)
      .map((l, idx) => `L${startLine + idx}: ${l}`)
      .join('\n');

    items.push({
      target,
      ok: true,
      file: relFile,
      symbol: symbolName,
      startLine,
      endLine: clampedEnd,
      truncated,
      code,
      error: null
    });
  }

  return { items };
}
