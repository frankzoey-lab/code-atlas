import { Dirent, readdirSync, readFileSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import picomatch from 'picomatch';
import { FunctionPrint, fnv, printOf } from '../analyze/fingerprint.js';
import type { ResolvedConfig } from '../config.js';
import { cleanComment, LICENSE, fileId } from '../extract/symbols.js';
import { AtlasEdge, AtlasNode } from '../graph.js';
import { cpp } from './cpp.js';
import { csharp } from './csharp.js';
import { createLinker } from './link.js';
import { loadParsers, parse } from './parser.js';
import { python } from './python.js';
import { FileUnit, FnDecl, LanguageSpec, PrintRules, SyntaxNode } from './spec.js';

/** TypeScript · JavaScript 말고 구문 분석으로 읽는 언어 */
export const LANGUAGES: LanguageSpec[] = [cpp, python, csharp];

export interface LanguageStats {
  id: string;
  label: string;
  files: number;
  /** repo 안 대상에 이은 호출 (추정 포함) */
  linked: number;
  guessed: number;
  /** 후보가 여럿이라 잇지 않은 호출 */
  ambiguous: number;
  /** 문법을 다 읽지 못한 파일 */
  broken: number;
  /** 너무 크거나 읽다가 실패해서 뺀 파일 */
  skipped: string[];
}

export interface LanguageResult {
  nodes: AtlasNode[];
  edges: AtlasEdge[];
  prints: FunctionPrint[];
  /** 파일 → 파일 import (순환 찾기) */
  imports: [string, string][];
  stats: LanguageStats[];
  /** 권한이 없어 읽지 못한 폴더 */
  unreadable: string[];
}

const SKIP_DIRS = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', 'site-packages', 'PackageCache']);
/** 이보다 큰 파일은 읽지 않고 개수를 알린다 (디컴파일 결과는 10MB 가 넘기도 한다) */
const MAX_BYTES = 32_000_000;

/** 언어별 파일 (저장소 기준 경로). 설정의 languages · exclude 를 따른다 */
export function findLanguageFiles(repo: string, config: ResolvedConfig, unreadable: string[] = []): { spec: LanguageSpec; files: string[]; projects: string[] }[] {
  const specs = LANGUAGES.filter((s) => config.usesLanguage(s.id));
  const byExt = new Map(specs.flatMap((s) => s.extensions.map((e): [string, LanguageSpec] => [e, s])));
  const excluded = new Map(specs.map((s) => [s, picomatch(s.exclude, { dot: true })]));
  const found = new Map<LanguageSpec, string[]>(specs.map((s) => [s, []]));
  const projects = new Map<LanguageSpec, string[]>(specs.map((s) => [s, []]));
  if (!specs.length) return [];
  const root = resolve(repo);
  const visit = (dir: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(join(root, dir), { withFileTypes: true });
    } catch {
      unreadable.push(dir || '.');
      return;
    }
    for (const e of entries) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) {
        // `data/**` 로 뺀 폴더는 들어가지도 않는다
        if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.') && !config.isExcluded(`${rel}/_`)) visit(rel);
        continue;
      }
      for (const s of specs) if (s.project?.test(e.name)) projects.get(s)!.push(dir);
      const spec = e.isFile() ? byExt.get(extname(e.name).slice(1).toLowerCase()) : undefined;
      if (spec && !config.isExcluded(rel) && !excluded.get(spec)!(rel)) found.get(spec)!.push(rel);
    }
  };
  visit('');
  return [...found].filter(([, files]) => files.length).map(([spec, files]) => ({ spec, files: files.sort(), projects: projects.get(spec)! }));
}

/** 추출(동기) 전에 이 repo 가 쓰는 언어의 파서를 읽어 둔다 */
export async function prepareLanguages(repo: string, config: ResolvedConfig): Promise<void> {
  await loadParsers(findLanguageFiles(repo, config).map((x) => x.spec));
}

/** 토큰열: TypeScript 지문과 같은 기준 (지역 이름 · 값은 뭉개고, 부르는 이름 · 구조만 남긴다) */
function tokensOf(root: SyntaxNode, rules: PrintRules, seed: number): number[] {
  const out: number[] = [];
  const hashes = new Map<string, number>();
  const token = (text: string) => {
    let h = hashes.get(text);
    if (h === undefined) hashes.set(text, (h = fnv(text, seed)));
    return h;
  };
  const cursor = root.walk();
  // 깊은 식에서도 stack 이 넘치지 않게 재귀 없이 돈다
  const parents: string[] = [];
  for (let more = true; more;) {
    const type = cursor.nodeType;
    let inside = false;
    if (rules.skip.has(type) || type === ';' || type === ',' || type === ':') { /* 표기만 다른 것 */ }
    else if (rules.literal.has(type)) out.push(token('literal'));
    else if (rules.identifier.has(type)) out.push(token(rules.keepsName(type, parents.at(-1) ?? '', cursor.currentFieldName) ? `=${cursor.nodeText}` : 'identifier'));
    else {
      out.push(token(type));
      inside = cursor.gotoFirstChild();
      if (inside) parents.push(type);
    }
    while (!inside) {
      if (!parents.length) { more = false; break; }
      if (cursor.gotoNextSibling()) break;
      cursor.gotoParent();
      parents.pop();
    }
  }
  cursor.delete();
  return out;
}

const DOC_LINES = 60;
/** 선언 위에 붙은 주석. 줄 단위로 거슬러 올라간다 (`//` 묶음 · 블록 주석 하나) */
function docAbove(lines: string[], row: number): string | undefined {
  let top = row;
  if (/\*\/\s*$/.test(lines[row - 1] ?? '')) {
    top = row - 1;
    while (top >= 0 && row - top < DOC_LINES && !lines[top].includes('/*')) top--;
    // 코드 뒤에 붙은 블록 주석은 그 줄의 설명이다
    if (top < 0 || !/^\s*\/\*/.test(lines[top])) return undefined;
  } else while (top > 0 && row - top < DOC_LINES && /^\s*\/\//.test(lines[top - 1])) top--;
  if (top === row) return undefined;
  const raw = lines.slice(top, row).join('\n');
  if (LICENSE.test(raw)) return undefined;
  return cleanComment(raw.replace(/^(\s*)\/\/[/!]/gm, '$1//')
    // C# XML 주석은 summary 만
    .replace(/<\/summary>[\s\S]*$/, '').replace(/<summary>/g, '').replace(/<\w+ \w+="([^"]*)"\s*\/>/g, '$1'));
}

/** 한 repo 에서 TypeScript 말고 다른 언어 파일을 모두 읽어 노드 · 간선으로 만든다 */
export function extractLanguages(repo: string, config: ResolvedConfig, analysis = true): LanguageResult {
  const result: LanguageResult = { nodes: [], edges: [], prints: [], imports: [], stats: [], unreadable: [] };
  for (const { spec, files, projects } of findLanguageFiles(repo, config, result.unreadable)) extractOne(spec, files, projects, repo, config, analysis, result);
  return result;
}

function readUnit(spec: LanguageSpec, rel: string, original: string, minTokens: number, seed: number): FileUnit {
  const source = spec.prepare?.(original) ?? original;
  const lines = original.split(/\r?\n/);
  const tree = parse(spec, source);
  try {
    return spec.read(tree.rootNode, {
      rel, source,
      parse: (part) => parse(spec, part),
      docAbove: (row) => docAbove(lines, row),
      print: (node) => (minTokens === Infinity ? undefined : printOf('', tokensOf(node, spec.print, seed), node.text, minTokens)),
    });
  } finally {
    tree.delete();
  }
}

/** 바깥 이름이 namespace 가 아니라 class 인지: 생성자 · 소멸자이거나 `Foo *this` 를 받는다 */
function looksLikeMethod(f: FnDecl): boolean {
  const cls = f.scope.at(-1)!;
  return f.name === cls || f.name === `~${cls}` || new RegExp(`\\b${cls.replace(/\W/g, '\\$&')}\\s*\\*\\s*this\\b`).test(f.signature ?? '');
}

function extractOne(spec: LanguageSpec, files: string[], projects: string[], repo: string, config: ResolvedConfig, analysis: boolean, result: LanguageResult) {
  const { minTokens } = config.analysis;
  const seed = fnv(spec.id);
  const units = new Map<string, FileUnit>();
  const skipped: string[] = [];
  for (const rel of files) {
    try {
      const bytes = readFileSync(join(repo, rel));
      if (bytes.length <= MAX_BYTES) units.set(rel, readUnit(spec, rel, bytes.toString('utf8'), analysis ? minTokens : Infinity, seed));
      else skipped.push(rel);
    } catch {
      // 파일 하나(권한 · 지나치게 깊은 생성 코드) 때문에 지도 전체를 잃지 않는다. 뺀 파일은 알린다
      skipped.push(rel);
    }
  }

  const ids = new Set<string>();
  const add = (rel: string, base: string, line: number, node: Omit<AtlasNode, 'id' | 'path' | 'line' | 'feature'>) => {
    let id = ids.has(base) ? `${base}~${line}` : base;
    // 한 줄에 같은 이름이 둘 (매크로로 만든 선언)
    for (let i = 2; ids.has(id); i++) id = `${base}~${line}.${i}`;
    ids.add(id);
    result.nodes.push({ id, path: rel, line, feature: config.featureOf(rel), ...node });
    return id;
  };
  const declared = new Set([...units.values()].flatMap((u) => u.classes.map((c) => [...c.scope, c.name].join('\n'))));
  for (const [rel, u] of units) {
    result.nodes.push({ id: fileId(rel), kind: 'file', name: basename(rel), path: rel, feature: config.featureOf(rel) });
    for (const c of u.classes) {
      c.id = add(rel, `s:${rel}#${[...c.scope, c.label ?? c.name].join(spec.separator)}`, c.line, { kind: 'class', name: c.label ?? c.name, parent: fileId(rel), exported: true, doc: c.doc });
    }
    // class 선언이 repo 에 없는 정의(디컴파일 결과 등)는 메서드 이름에서 class 를 만들어 묶는다
    const implied = new Map<string, string>();
    for (const f of u.fns) {
      const key = f.scope.join('\n');
      if (f.owner || !f.scope.length || declared.has(key) || implied.has(key) || !looksLikeMethod(f)) continue;
      implied.set(key, add(rel, `s:${rel}#${f.scope.join(spec.separator)}`, f.line, { kind: 'class', name: f.scope.at(-1)!, parent: fileId(rel), exported: true }));
    }
    for (const f of u.fns) {
      const owner = f.owner?.id ?? implied.get(f.scope.join('\n'));
      const base = owner ? `${owner}.${f.name}` : `s:${rel}#${[...f.scope, f.name].join(spec.separator)}`;
      f.id = add(rel, base, f.line, {
        kind: owner ? 'method' : 'function', name: owner ? f.name : f.label, parent: owner ?? fileId(rel), exported: !f.local, doc: f.doc, signature: f.signature, lines: f.lines,
      });
      if (f.print) result.prints.push({ ...f.print, id: f.id });
    }
  }

  const modules = spec.modules(units, projects);
  const { resolve: link } = createLinker(spec, units, modules);
  const stats: LanguageStats = { id: spec.id, label: spec.label, files: units.size, linked: 0, guessed: 0, ambiguous: 0, broken: 0, skipped };
  const edges = new Map<string, AtlasEdge>();
  const calledFiles = new Set<string>();
  for (const [rel, u] of units) {
    if (u.broken) stats.broken++;
    for (const call of u.calls) {
      const to = link(call, rel);
      if (to === 'ambiguous') stats.ambiguous++;
      if (typeof to === 'string') continue;
      stats.linked++;
      if (to.guesses.length) stats.guessed++;
      const source = call.from?.id ?? fileId(rel);
      if (source === to.id) continue;
      calledFiles.add(`${rel}|${to.file}`);
      const key = `${source}|${to.id}`;
      const edge = edges.get(key);
      if (!edge) edges.set(key, { source, target: to.id, kind: 'call', count: 1, ...(to.guesses.length ? { guesses: [...new Set(to.guesses)] } : {}) });
      else {
        edge.count++;
        // 확정 호출이 하나라도 있으면 확정이다
        if (!to.guesses.length) delete edge.guesses;
        else if (edge.guesses) edge.guesses = [...new Set([...edge.guesses, ...to.guesses])];
      }
    }
  }
  for (const edge of edges.values()) result.edges.push(edge);
  for (const rel of units.keys()) for (const to of modules.imports(rel)) {
    result.imports.push([fileId(rel), fileId(to)]);
    // 이미 부르는 파일이면 import 간선은 중복이다
    if (!calledFiles.has(`${rel}|${to}`)) result.edges.push({ source: fileId(rel), target: fileId(to), kind: 'import', count: 1 });
  }
  result.stats.push(stats);
}
