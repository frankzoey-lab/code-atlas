import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Parser as TsParser } from '@vscode/tree-sitter-wasm';
import { LanguageSpec, SyntaxTree } from './spec.js';

const require = createRequire(import.meta.url);
const parsers = new Map<string, TsParser>();

/** 쓸 언어의 grammar(WASM)를 한 번만 읽어 둔다. 그 뒤 parse 는 동기다 */
export async function loadParsers(specs: LanguageSpec[]): Promise<void> {
  const missing = specs.filter((s) => !parsers.has(s.grammar));
  if (!missing.length) return;
  const { Parser, Language } = require('@vscode/tree-sitter-wasm') as typeof import('@vscode/tree-sitter-wasm');
  await Parser.init();
  for (const spec of missing) {
    const wasm = require.resolve(`@vscode/tree-sitter-wasm/wasm/tree-sitter-${spec.grammar}.wasm`);
    const parser = new Parser();
    parser.setLanguage(await Language.load(readFileSync(wasm)));
    parsers.set(spec.grammar, parser);
  }
}

export function parse(spec: LanguageSpec, source: string): SyntaxTree {
  const parser = parsers.get(spec.grammar);
  if (!parser) throw new Error(`${spec.label} parser is not loaded. Call prepareLanguages() first.`);
  return parser.parse(source)!;
}
