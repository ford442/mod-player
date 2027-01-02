import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Browsers without WebGPU have no `GPU*` globals, and the renderer modules are in the eager graph:
 * one `GPUBufferUsage.X` evaluated at load time blanks the whole app, `?renderer=html` included (#592).
 */
const ROOT = resolve(__dirname, '../..');
const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'archive', 'tests', 'scripts', 'public', 'docs', 'artifacts', 'test-results', 'coverage',
  '_codeql_detected_source_root',
]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.isFile() && /\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [path] : [];
  });
}

/** `line: name` of every `GPU*` value read that runs when the module is evaluated. */
function loadTimeGpuReads(fileName: string, text: string): string[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
    if (ts.isImportDeclaration(node)) return;
    if (ts.isFunctionLike(node)) {
      // The body runs later, unless the function is invoked on the spot.
      let outer: ts.Node = node.parent;
      while (ts.isParenthesizedExpression(outer)) outer = outer.parent;
      const invoked = ts.isCallExpression(outer) && !outer.arguments.some((arg) => arg === node);
      if (!invoked) return;
    }
    // Instance fields run per construction; static ones run at load.
    if (ts.isPropertyDeclaration(node) && !node.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword)) return;
    if (ts.isIdentifier(node) && /^GPU[A-Z][a-z]/.test(node.text)) {
      const isPropertyName = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;
      if (!isPropertyName) {
        found.push(`${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${node.text}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe('modules load without WebGPU globals (#592)', () => {
  it('imports the WebGPU renderer modules with no GPU globals defined', async () => {
    expect(Object.getOwnPropertyNames(globalThis).filter((name) => name.startsWith('GPU'))).toEqual([]);
    await expect(import('../../src/renderers/webgpu/matrixBuffers')).resolves.toBeDefined();
    await expect(import('../../src/renderers/webgpu/WebGPURenderer')).resolves.toBeDefined();
  });

  it('the scan tells load-time reads from deferred ones', () => {
    const scan = (code: string) => loadTimeGpuReads('sample.ts', code).length;
    expect(scan('const A = GPUBufferUsage.STORAGE;')).toBe(1);
    expect(scan('const A = (() => GPUBufferUsage.STORAGE)();')).toBe(1);
    expect(scan('class C { static a = GPUBufferUsage.STORAGE; }')).toBe(1);
    expect(scan('const f = () => GPUBufferUsage.STORAGE; class C { a = GPUBufferUsage.STORAGE; }')).toBe(0);
    expect(scan('let d: GPUDevice | null = null; interface I { b: GPUBuffer }')).toBe(0);
  });

  it('no app module reads a GPU* global at load time', () => {
    const files = sourceFiles(ROOT);
    expect(files.map((f) => relative(ROOT, f))).toContain(join('src', 'renderers', 'webgpu', 'matrixBuffers.ts'));
    const offenders = files.flatMap((file) =>
      loadTimeGpuReads(file, readFileSync(file, 'utf8')).map((hit) => `${relative(ROOT, file)}:${hit}`),
    );
    expect(offenders).toEqual([]);
  });
});
