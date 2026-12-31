import type { Node, Tree } from '@vscode/tree-sitter-wasm';
import type { FunctionPrint } from '../analyze/fingerprint.js';

export type SyntaxNode = Node;
export type SyntaxTree = Tree;

/**
 * 값의 타입을 나중에(모든 파일을 읽은 뒤) 풀기 위한 식.
 * undefined 는 "모르는 값" 이다
 */
export type Expr =
  | { k: 'self' }
  /** 부모 class (`super()` · `base`) */
  | { k: 'super' }
  | { k: 'type'; name: string }
  /** 지역 변수가 아닌 이름: 필드 · class · 가져온 이름 */
  | { k: 'name'; name: string }
  | { k: 'member'; of: Expr | undefined; name: string }
  /** 컬렉션의 원소 (`x[0]` · foreach). 컬렉션 타입의 이름은 `Foo[]` 로 적는다 */
  | { k: 'item'; of: Expr }
  /** fallback: repo 밖 함수일 때의 결과 타입 (`GetComponent<Foo>()`) */
  | { k: 'call'; call: CallRef; fallback?: Expr }
  /** `->` · `*p`: 스마트 포인터(타입 이름 `Foo*`)면 안의 값, 아니면 그대로 */
  | { k: 'deref'; of: Expr };

export interface CallRef {
  /** plain: f() · A::f(), member: x.f(), new: 생성 */
  form: 'plain' | 'member' | 'new';
  name: string;
  /** `A::b::f()` 의 ['A', 'b'] */
  path?: string[];
  /** `::f()` — 바깥 이름이 없는 것만 */
  global?: boolean;
  /** member: 점 앞의 값 */
  on?: Expr;
  /** 부르는 것이 아니라 메서드를 값으로 넘긴다. 같은 class 의 메서드일 때만 잇는다 */
  handed?: boolean;
  /** 인자 수. 펼침(...)이 있으면 undefined */
  argc?: number;
}

export interface CallSite extends CallRef {
  /** 호출한 함수 · class. 없으면 파일 */
  from?: FnDecl | ClassDecl;
}

interface Decl {
  name: string;
  /** 바깥 namespace · class 이름 (Python 은 class 만) */
  scope: string[];
  file: string;
  line: number;
  doc?: string;
  /** 노드 id (driver 가 채운다) */
  id?: string;
}

export interface ClassDecl extends Decl {
  /** 화면에 보일 이름 (함수 안의 class 는 name 에 줄 번호가 붙는다) */
  label?: string;
  /** 다른 파일의 같은 이름과 합치지 않는다 (C# 에서 partial 이 아닌 class) */
  solo?: boolean;
  bases: string[];
  fields: Map<string, Expr | undefined>;
  /** 선언만 있는 메서드(순수 가상 · 헤더 선언) → 반환 타입 */
  protos: Map<string, string | undefined>;
}

export interface FnDecl extends Decl {
  lines: number;
  /** 화면에 보일 이름 (class 밖에 정의한 메서드는 `Foo::run`) */
  label: string;
  /** class 본문 안에 정의했으면 그 class */
  owner?: ClassDecl;
  min: number;
  max: number;
  returns?: string;
  /** 이 파일(과 이 파일을 include 한 곳)에서만 보인다 (static · 익명 namespace) */
  local?: boolean;
  /** C# 확장 메서드의 `this` 매개변수 타입. 제네릭이면 빈 문자열 */
  extension?: string;
  signature?: string;
  /** 중복 비교용 지문 (id 는 driver 가 채운다) */
  print?: FunctionPrint;
}

/** 본문 없는 함수 선언 */
export interface FnProto {
  name: string;
  scope: string[];
}

/** 타입 별칭. to 는 타입 이름 (`Foo` · `a::Foo` · 스마트 포인터 `Foo*`) */
export interface Alias {
  name: string;
  scope: string[];
  to: string;
  /** 적은 파일 안에서만 통한다 (C# using) */
  fileOnly?: boolean;
}

/** 이 파일에서 쓰는 이름 → 다른 모듈(의 이름). name 이 없으면 모듈 자체 */
export interface Binding {
  module: string;
  name?: string;
}

export interface FileUnit {
  rel: string;
  classes: ClassDecl[];
  fns: FnDecl[];
  protos: FnProto[];
  calls: CallSite[];
  /** 적힌 그대로의 include · import · using */
  imports: string[];
  bindings: Map<string, Binding>;
  /** `from x import *` 의 x */
  stars: string[];
  /** 파일 최상위 변수 */
  globals: Map<string, Expr | undefined>;
  /** `class Foo;` 처럼 이름만 알린 class */
  forwards: Set<string>;
  /** 이 파일이 여는 namespace (`a::b`) */
  namespaces: Set<string>;
  /** `using A = Foo;` · `typedef Foo* A;` */
  aliases: Alias[];
  /** `using namespace a::b;` · `using a::f;` */
  usings: string[];
  /** C# `using static A.B;` */
  statics: string[];
  /** 문법을 다 읽지 못했다 */
  broken: boolean;
}

/** self · super 에서 나온 값인지 */
function usesSelf(expr: Expr | undefined): boolean {
  const todo = [expr], seen = new Set<Expr>();
  for (let cur = todo.pop(); todo.length || cur; cur = todo.pop()) {
    if (!cur || seen.has(cur)) continue;
    seen.add(cur);
    if (cur.k === 'self' || cur.k === 'super') return true;
    if (cur.k === 'call') todo.push(cur.call.on, cur.fallback);
    else if (cur.k === 'member' || cur.k === 'item' || cur.k === 'deref') todo.push(cur.of);
  }
  return false;
}

/** 지역 변수. 안쪽 블록은 바깥을 가리고, 블록이 끝나면 바깥 값으로 돌아간다 */
export class Locals {
  private readonly own = new Map<string, Expr | undefined>();
  constructor(private readonly outer?: Locals) {}
  has(name: string): boolean {
    return this.own.has(name) || !!this.outer?.has(name);
  }
  get(name: string): Expr | undefined {
    return this.own.has(name) ? this.own.get(name) : this.outer?.get(name);
  }
  set(name: string, value: Expr | undefined) {
    this.own.set(name, value);
  }
  /** 함수 안에서 만든 class 에 넘길 사본. 바깥의 self 에서 나온 값은 안쪽 class 기준으로 풀리면 안 되므로 모르는 값으로 둔다 */
  forClass(): Locals {
    const out = new Locals(this.outer?.forClass());
    for (const [name, value] of this.own) out.set(name, usesSelf(value) ? undefined : value);
    return out;
  }
}

/** 이항식(`a + b + …`)의 항들. 왼쪽으로 깊게 중첩돼 재귀로 돌면 stack 이 넘친다 */
export function operands(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  let cur = node;
  for (;;) {
    const [left, ...rest] = kids(cur);
    for (let i = rest.length - 1; i >= 0; i--) out.push(rest[i]);
    if (!left) break;
    if (left.type !== node.type) { out.push(left); break; }
    cur = left;
  }
  return out.reverse();
}

/**
 * `a.b().c()…` 처럼 앞으로 길게 이어진 식을 안쪽부터 풀어 둔다. 재귀로 한 번에 내려가면 stack 이 넘친다.
 * inner 는 한 단계 안쪽 식, visit 은 결과를 기억하는 함수여야 한다
 */
export function fromInside(node: SyntaxNode, inner: (n: SyntaxNode) => SyntaxNode | undefined, visit: (n: SyntaxNode) => void) {
  const spine: SyntaxNode[] = [];
  for (let cur: SyntaxNode | undefined = node; cur; cur = inner(cur)) spine.push(cur);
  if (spine.length > 40) for (let i = spine.length - 1; i > 0; i--) visit(spine[i]);
}

export type Reach = 'yes' | 'maybe' | 'no';

/** 모든 파일을 읽은 뒤 파일 사이 관계를 답한다 */
export interface Modules {
  /** from 파일에서 to 파일에 선언한 이름이 보이는지 */
  reach(from: string, to: string, what: 'class' | 'fn'): Reach;
  /** import 한 파일 (파일 간선 · import 순환) */
  imports(rel: string): string[];
  /** 가져온 이름이 가리키는 파일과 이름 */
  binding?(rel: string, name: string): { file: string; name?: string } | undefined;
  /** 이 파일에 열린 `using static` (전역 using 포함) */
  statics?(rel: string): string[];
  /** 전역 별칭이 통하는 범위인지 (C# 은 프로젝트마다 따로다) */
  sameProject?(a: string, b: string): boolean;
  /** 타입을 모르는 값의 메서드를 이름만으로 추정해도 될 만큼 import 로 이어진 파일인지 */
  related?(from: string, to: string): boolean;
}

/** 중복 비교 토큰을 만드는 규칙 */
export interface PrintRules {
  /** 건너뛸 노드 (주석 · 타입 표기) */
  skip: Set<string>;
  literal: Set<string>;
  identifier: Set<string>;
  /** 이름을 남기는 자리 (부르는 함수 · 속성) */
  keepsName(type: string, parentType: string, fieldName: string | null): boolean;
}

export interface ReadContext {
  rel: string;
  source: string;
  /** 함수 노드의 지문 (비교하기에 작으면 없다) */
  print(node: SyntaxNode): FunctionPrint | undefined;
  /** 소스 조각을 따로 파싱한다. 다 쓰면 tree.delete() */
  parse(source: string): SyntaxTree;
  /** row(0부터) 위에 붙은 설명 주석 */
  docAbove(row: number): string | undefined;
}

export interface LanguageSpec {
  id: string;
  label: string;
  /** @vscode/tree-sitter-wasm/wasm/tree-sitter-<grammar>.wasm */
  grammar: string;
  extensions: string[];
  /** 이 언어 파일에만 적용하는 기본 제외 경로 */
  exclude: string[];
  /** id · 이름에 쓰는 구분자 */
  separator: string;
  /** false: `f()` 가 같은 class 의 메서드를 뜻하지 않는다 (Python 은 self.f()) */
  implicitSelf?: boolean;
  /** 필드도 repo 안 class 도 아니면 repo 밖 타입으로 볼 이름 (C# 은 타입을 대문자로 시작한다) */
  typeLike?: RegExp;
  /** false: overload 가 없는 언어 (같은 이름이 또 있으면 조건부 정의다) */
  overloads?: boolean;
  print: PrintRules;
  /** 타입을 모르는 값에 흔히 부르는 표준 메서드. 이름만 보고 잇지 않는다 */
  commonMembers: Set<string>;
  /** 파싱 전에 손볼 것 (길이는 그대로여야 한다) */
  prepare?(source: string): string;
  read(root: SyntaxNode, ctx: ReadContext): FileUnit;
  /** 프로젝트 폴더를 나타내는 파일 (C# 의 .csproj) */
  project?: RegExp;
  /** projects: 그 파일이 있는 폴더들 */
  modules(units: Map<string, FileUnit>, projects: string[]): Modules;
}

export function emptyUnit(rel: string, broken: boolean): FileUnit {
  return { rel, classes: [], fns: [], protos: [], calls: [], imports: [], bindings: new Map(), stars: [], globals: new Map(), forwards: new Set(), namespaces: new Set(), aliases: [], usings: [], statics: [], broken };
}

/** null 이 섞이지 않은 자식 목록 */
export const kids = (node: SyntaxNode): SyntaxNode[] => node.namedChildren.filter((c): c is SyntaxNode => !!c && c.type !== 'comment');

/**
 * 파일 · namespace 처럼 자식이 많은 노드를 하나씩 훑는다. namedChildren 은 읽은 노드를 부모에 모두 붙잡아 두어
 * 큰 파일에서 메모리가 수 GB 로 는다
 */
export function* eachKid(node: SyntaxNode): Generator<SyntaxNode> {
  const cursor = node.walk();
  try {
    if (!cursor.gotoFirstChild()) return;
    do {
      if (cursor.nodeIsNamed && cursor.nodeType !== 'comment') yield cursor.currentNode;
    } while (cursor.gotoNextSibling());
  } finally {
    cursor.delete();
  }
}

export const field = (node: SyntaxNode, name: string): SyntaxNode | undefined => node.childForFieldName(name) ?? undefined;

const SIGNATURE_MAX = 160;
export function clipSignature(text: string): string {
  const one = text.replace(/\s+/g, ' ');
  return one.length > SIGNATURE_MAX ? `${one.slice(0, SIGNATURE_MAX)}…` : one;
}
