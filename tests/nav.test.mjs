import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, symlinkSync } from 'node:fs';
import { join, basename, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  extractFileOutline,
  runRipgrepSearch,
  generateRepoSlice,
  buildRepoMap,
  findSymbol,
  findSymbolRefs,
  readSymbolBodies
} from '../lib/ast.mjs';
import { generatePhasePacket } from '../lib/packets.mjs';

describe('agent-sdlc-kit Navigation & AST Primitives Suite', () => {
  let rootTmp;
  let repoDir;
  let repoBaseName;
  let siblingDir;

  before(() => {
    rootTmp = mkdtempSync(join(tmpdir(), 'bv-nav-test-'));
    repoBaseName = 'bv-ososapp';
    repoDir = join(rootTmp, repoBaseName);
    siblingDir = join(rootTmp, 'shared-lib');

    mkdirSync(join(repoDir, 'apps/backend/src'), { recursive: true });
    mkdirSync(join(repoDir, 'apps/storefront/src'), { recursive: true });
    mkdirSync(join(repoDir, 'packages/core'), { recursive: true });
    mkdirSync(join(repoDir, 'node_modules/fake-pkg'), { recursive: true });
    mkdirSync(join(repoDir, 'dist'), { recursive: true });
    mkdirSync(join(repoDir, '.bv'), { recursive: true });
    mkdirSync(join(repoDir, 'coverage'), { recursive: true });
    mkdirSync(siblingDir, { recursive: true });

    // Backend target file
    writeFileSync(
      join(repoDir, 'apps/backend/src/orders.ts'),
      [
        'export class OrderService {',
        '  createOrder(id: string) {',
        '    return { id, status: "created" };',
        '  }',
        '}',
        '',
        'export function calculateTotal(items: number[]) {',
        '  return items.reduce((a, b) => a + b, 0);',
        '}',
        '',
        'export function calculateTotalWithTax(items: number[]) {',
        '  return calculateTotal(items) * 1.16;',
        '}'
      ].join('\n'),
      'utf8'
    );

    // Storefront file (tests apps/storefront/src searchRoot)
    writeFileSync(
      join(repoDir, 'apps/storefront/src/CartDrawer.tsx'),
      [
        'export function CartDrawer() {',
        '  const discount = true;',
        '  return "CartDrawer";',
        '}',
        '',
        'export const cartBanner = () => "promo";'
      ].join('\n'),
      'utf8'
    );

    // Reference caller file
    writeFileSync(
      join(repoDir, 'packages/core/checkout.ts'),
      [
        'import { calculateTotal } from "../../apps/backend/src/orders";',
        '',
        'export function runCheckout() {',
        '  const total = calculateTotal([10, 20]);',
        '  const calculateTotalExtended = total + 5;',
        '  return calculateTotalExtended;',
        '}'
      ].join('\n'),
      'utf8'
    );

    // Ignored directories (must be excluded from buildRepoMap)
    writeFileSync(join(repoDir, 'node_modules/fake-pkg/index.ts'), 'export function ignoredNm() {}\n', 'utf8');
    writeFileSync(join(repoDir, 'dist/bundle.js'), 'export function ignoredDist() {}\n', 'utf8');
    writeFileSync(join(repoDir, '.bv/state.js'), 'export function ignoredBv() {}\n', 'utf8');
    writeFileSync(join(repoDir, 'coverage/cov.js'), 'export function ignoredCov() {}\n', 'utf8');

    // Sibling file (tests resolve(dirname(repoDir), filePath))
    writeFileSync(
      join(siblingDir, 'helper.ts'),
      'export function siblingHelper() {\n  return 42;\n}\n',
      'utf8'
    );

    // 45 alphabetical OR-matching files + 1 AND-matching file at the end ('zzz_and_match.ts')
    for (let i = 0; i < 45; i++) {
      const idx = String(i).padStart(2, '0');
      writeFileSync(
        join(repoDir, `apps/backend/src/aaa_only_${idx}.ts`),
        `export function onlyAlpha${idx}() { return "alpha"; }\n`,
        'utf8'
      );
    }
    writeFileSync(
      join(repoDir, 'apps/backend/src/zzz_both_match.ts'),
      'export function alphaOmegaMatch() { return "alpha omega"; }\n',
      'utf8'
    );

    // Long file for maxLinesPerSymbol truncation test
    const longLines = ['export function longFn() {'];
    for (let i = 1; i <= 30; i++) {
      longLines.push(`  const line${i} = ${i};`);
    }
    longLines.push('}');
    writeFileSync(join(repoDir, 'apps/backend/src/long.ts'), longLines.join('\n'), 'utf8');
  });

  after(() => {
    rmSync(rootTmp, { recursive: true, force: true });
  });

  it('extractFileOutline resolves double-prefixed and parent-relative paths', async () => {
    const doublePrefixed = `${repoBaseName}/apps/backend/src/orders.ts`;
    const outline = await extractFileOutline(doublePrefixed, repoDir);
    assert.strictEqual(outline.file, 'apps/backend/src/orders.ts');
    assert.ok(outline.symbols.some(s => s.name === 'OrderService'));
    assert.ok(outline.symbols.some(s => s.name === 'calculateTotal'));

    const siblingOutline = await extractFileOutline('shared-lib/helper.ts', repoDir);
    assert.ok(siblingOutline.symbols.some(s => s.name === 'siblingHelper'));
  });

  it('generateRepoSlice skips walk() when files are provided without query', async () => {
    const slice = await generateRepoSlice({
      files: ['apps/backend/src/orders.ts'],
      repoDir
    });
    assert.strictEqual(slice.matchedCount, 1);
    assert.strictEqual(slice.slices.length, 1);
    assert.strictEqual(slice.slices[0].path, 'apps/backend/src/orders.ts');
  });

  it('generateRepoSlice includes apps/storefront/src and ranks AND matches above OR matches', async () => {
    const storefrontSlice = await generateRepoSlice({
      query: 'CartDrawer',
      repoDir
    });
    assert.ok(storefrontSlice.slices.some(s => s.path.includes('apps/storefront/src/CartDrawer.tsx')));

    const scoredSlice = await generateRepoSlice({
      query: 'alpha omega',
      repoDir
    });
    assert.ok(scoredSlice.slices.length > 0);
    assert.strictEqual(scoredSlice.slices[0].path, 'apps/backend/src/zzz_both_match.ts');
  });

  it('runRipgrepSearch supports ignoreCase, glob, and limit options', () => {
    const sensitive = runRipgrepSearch('cartdrawer', '', repoDir);
    assert.strictEqual(sensitive.length, 0);

    const insensitive = runRipgrepSearch('cartdrawer', '', repoDir, { ignoreCase: true });
    assert.ok(insensitive.length >= 1);
    assert.ok(insensitive.some(m => m.file.includes('CartDrawer.tsx')));

    const globbed = runRipgrepSearch('alpha', '', repoDir, { glob: '*zzz*', limit: 5 });
    assert.strictEqual(globbed.length, 1);
    assert.ok(globbed[0].file.includes('zzz_both_match.ts'));

    const limited = runRipgrepSearch('alpha', '', repoDir, { limit: 3 });
    assert.strictEqual(limited.length, 3);
  });

  it('buildRepoMap returns directory + exported symbols and skips ignored dirs', async () => {
    const map = await buildRepoMap({ repoDir, maxFiles: 100 });
    assert.strictEqual(map.root, '.');
    assert.ok(map.totalFiles >= 4);
    assert.ok(map.entries.some(e => e.file === 'apps/backend/src/orders.ts' && e.exports.includes('calculateTotal')));
    assert.ok(!map.entries.some(e => e.file.includes('node_modules')));
    assert.ok(!map.entries.some(e => e.file.includes('dist/')));
    assert.ok(!map.entries.some(e => e.file.includes('.bv/')));
    assert.ok(!map.entries.some(e => e.file.includes('coverage/')));

    const subMap = await buildRepoMap({ dir: 'apps/storefront/src', repoDir, maxFiles: 10 });
    assert.strictEqual(subMap.root, 'apps/storefront/src');
    assert.strictEqual(subMap.totalFiles, 1);
    assert.strictEqual(subMap.entries[0].file, 'apps/storefront/src/CartDrawer.tsx');
  });

  it('buildRepoMap throws Directory not found for nonexistent dir and supports includeMethods', async () => {
    await assert.rejects(
      () => buildRepoMap({ dir: 'apps/does-not-exist', repoDir }),
      /Directory not found/
    );

    const tsSource = resolve(process.cwd(), '../bv-ososapp/node_modules/typescript');
    const tsTarget = join(repoDir, 'node_modules/typescript');
    if (existsSync(tsSource) && !existsSync(tsTarget)) {
      symlinkSync(tsSource, tsTarget, 'dir');
    }

    const compactMap = await buildRepoMap({ dir: 'apps/backend/src', repoDir, maxFiles: 100 });
    const ordersCompact = compactMap.entries.find(e => e.file === 'apps/backend/src/orders.ts');
    assert.ok(ordersCompact);
    assert.ok(ordersCompact.exports.includes('OrderService'));
    assert.ok(!ordersCompact.exports.includes('OrderService.createOrder'));

    const fullMap = await buildRepoMap({ dir: 'apps/backend/src', repoDir, maxFiles: 100, includeMethods: true });
    const ordersFull = fullMap.entries.find(e => e.file === 'apps/backend/src/orders.ts');
    assert.ok(ordersFull);
    assert.ok(ordersFull.exports.includes('OrderService'));
    if (existsSync(tsTarget)) {
      assert.ok(ordersFull.exports.includes('OrderService.createOrder'));
    }
  });

  it('findSymbol locates exact symbol definitions', async () => {
    const res = await findSymbol({ name: 'calculateTotal', repoDir });
    assert.strictEqual(res.name, 'calculateTotal');
    assert.strictEqual(res.definitions.length, 1);
    assert.strictEqual(res.definitions[0].file, 'apps/backend/src/orders.ts');
    assert.strictEqual(res.definitions[0].kind, 'function');
    assert.ok(res.definitions[0].line >= 7);

    const classRes = await findSymbol({ name: 'OrderService', repoDir });
    assert.strictEqual(classRes.definitions.length, 1);
    assert.strictEqual(classRes.definitions[0].kind, 'class');
  });

  it('findSymbolRefs finds word-boundary references only', () => {
    const res = findSymbolRefs({ name: 'calculateTotal', repoDir });
    assert.strictEqual(res.name, 'calculateTotal');
    assert.ok(res.refs.length >= 2);
    // Should NOT match calculateTotalWithTax or calculateTotalExtended
    assert.ok(!res.refs.some(r => r.text.includes('calculateTotalWithTax')));
    assert.ok(!res.refs.some(r => r.text.includes('calculateTotalExtended')));
    assert.ok(res.refs.every(r => r.range.startsWith(`${r.file}:L`)));
  });

  it('readSymbolBodies extracts symbol bodies, line ranges, normalizes paths, and clamps maxLinesPerSymbol', async () => {
    const res = await readSymbolBodies({
      targets: [
        `${repoBaseName}/apps/backend/src/orders.ts:calculateTotal`,
        'apps/backend/src/orders.ts:L1-L3',
        'apps/backend/src/long.ts:longFn',
        'apps/backend/src/orders.ts:MissingSymbol',
        'apps/backend/src/does-not-exist.ts:Foo'
      ],
      repoDir,
      maxLinesPerSymbol: 5
    });

    assert.strictEqual(res.items.length, 5);

    const [symItem, rangeItem, truncItem, missingSym, missingFile] = res.items;
    assert.strictEqual(symItem.ok, true);
    assert.strictEqual(symItem.file, 'apps/backend/src/orders.ts');
    assert.strictEqual(symItem.symbol, 'calculateTotal');
    assert.strictEqual(symItem.truncated, false);
    assert.ok(symItem.code.includes('L7: export function calculateTotal'));

    assert.strictEqual(rangeItem.ok, true);
    assert.strictEqual(rangeItem.symbol, null);
    assert.strictEqual(rangeItem.startLine, 1);
    assert.strictEqual(rangeItem.endLine, 3);
    assert.ok(rangeItem.code.includes('L1: export class OrderService'));

    assert.strictEqual(truncItem.ok, true);
    assert.strictEqual(truncItem.truncated, true);
    assert.strictEqual(truncItem.endLine - truncItem.startLine + 1, 5);

    assert.strictEqual(missingSym.ok, false);
    assert.ok(missingSym.error.includes('Symbol not found'));

    assert.strictEqual(missingFile.ok, false);
    assert.ok(missingFile.error.includes('File not found'));
  });

  it('generatePhasePacket works with double-prefixed targetFiles without walking repo', async () => {
    const bvDir = join(repoDir, '.bv');
    const packet = await generatePhasePacket({
      ctx: { bvDir, codeDir: repoDir },
      ledger: { issue: 99, id: 'ISSUE-099', branch: 'feat/test' },
      phase: 'plan',
      issueData: {
        title: 'Test Packet',
        acceptanceCriteria: ['AC-1'],
        targetFiles: [`${repoBaseName}/apps/backend/src/orders.ts`]
      }
    });
    assert.ok(packet.content.includes('apps/backend/src/orders.ts'));
    assert.ok(packet.content.includes('OrderService'));
  });
});
