import { posix } from 'node:path';
import { CallRef, ClassDecl, clipSignature, eachKid, emptyUnit, Expr, field, FileUnit, FnDecl, kids, LanguageSpec, Locals, Modules, operands, ReadContext, SyntaxNode } from './spec.js';

const HEADER = /\.(h|hh|hpp|hxx|inl|ipp|tpp)$/i;

/** 전처리 줄 (`\\` 로 이어진 줄까지). 매크로를 정의하는 줄은 건드리지 않는다 */
const DIRECTIVE = String.raw`^[ \t]*#(?:[^\n\\]|\\[^\n]|\\\r?\n)*`;
/** 선언 앞에 붙는 export 매크로: `MYLIB_API int f();`. 값으로 쓴 이름(`= VULKAN_API;`)은 뒤에 선언이 오지 않는다 */
const EXPORT_MACRO = String.raw`\b[A-Z][A-Z0-9_]*_(?:EXPORT|API|PUBLIC|DLL|INLINE|NOINLINE)\b(?=\s+[A-Za-z_~:])`;
/** 선언 뒤에 붙는 clang thread-safety 표기: `void f() REQUIRES(mu_);` */
const THREAD_MACRO = String.raw`\b(?:(?:NO_)?(?:EXCLUSIVE|SHARED|UN)?_?(?:TRY)?LOCKS?_(?:FUNCTION|REQUIRED|EXCLUDED|RETURNED)|REQUIRES(?:_SHARED)?|EXCLUDES|ACQUIRED?(?:_SHARED|_BEFORE|_AFTER)?|ASSERT_(?:EXCLUSIVE|SHARED)_LOCK|RELEASE(?:_SHARED)?|TRY_ACQUIRE|ASSERT_CAPABILITY)[ \t]*\([^()\n]*\)`;
const GUARD_MACRO = String.raw`\b(?:(?:PT_)?GUARDED_(?:BY|VAR)\b[ \t]*(?:\([^()\n]*\))?|NO_THREAD_SAFETY_ANALYSIS\b)`;
const MACROS = new RegExp(`(${DIRECTIVE})|(${THREAD_MACRO})|(${EXPORT_MACRO})|${GUARD_MACRO}`, 'gm');

function blankMacros(source: string): string {
  return source.replace(MACROS, (m: string, directive: string | undefined, thread: string | undefined, _: string | undefined, at: number) => {
    if (directive !== undefined) return m;
    if (thread !== undefined) {
      // 매개변수 목록(과 const · override) 뒤에 있을 때만 표기다. `void REQUIRES(int x)` 는 함수 이름이다
      let i = at - 1;
      while (i >= 0 && at - i < 400 && /\s/.test(source[i])) i--;
      if (source[i] !== ')' && !/\b(?:const|override|final|noexcept)$/.test(source.slice(Math.max(0, i - 9), i + 1))) return m;
    }
    return blank(m);
  });
}

/** 포인터 반환 타입 뒤에 오면(`Foo* __thiscall Foo::f()`) 파서가 읽지 못하는 호출 규약 표기 */
const CALL_CONVENTION = /\b(?:__(?:thiscall|cdecl|stdcall|fastcall|vectorcall|regcall|forceinline)|WINAPI|APIENTRY|STDMETHODCALLTYPE)\b/g;

/** 안에 선언 여럿을 담는 노드 */
const CONTAINER = /^(namespace_definition|declaration_list|linkage_specification|preproc_(if|ifdef|else|elif|elifdef)|class_specifier|struct_specifier)$/;

/** Ghidra 디컴파일 결과의 이름: `ns::(anonymous_namespace)::f` · `main::{lambda(int)#1}::operator()` */
const ANONYMOUS = '_anonymous_namespace_';
const DECOMPILED_NAME = /\(anonymous[_ ]namespace\)(?=::)|\{lambda\([^{}\n]*\)#\d+\}/g;

const BLOCK = /^(compound_statement|for_statement|for_range_loop|if_statement|while_statement|switch_statement|catch_clause)$/;

/** 줄 맨 앞에서 닫는 정의가 하나 이상 */
const CLOSING = /^\}/m;

interface Ctx {
  scope: string[];
  cls?: ClassDecl;
  fn?: FnDecl;
  /** 지역 변수 · 매개변수 → 값의 타입 식 */
  locals?: Locals;
  /** 익명 namespace 안 */
  local?: boolean;
}

/** `->` 로 안의 값에 닿는 포인터 · 래퍼 */
const WRAPPERS = new Set(['unique_ptr', 'shared_ptr', 'weak_ptr', 'scoped_ptr', 'scoped_refptr', 'optional', 'reference_wrapper', 'atomic', 'TObjectPtr', 'QPointer', 'QSharedPointer', 'QScopedPointer']);
const UNWRAP = new Set(['get', 'value', 'lock', 'load', 'Get', 'data']);
const MAKERS = new Set(['make_unique', 'make_shared']);
const CASTS = new Set(['static_cast', 'dynamic_cast', 'reinterpret_cast', 'const_cast']);

/** 타입 노드 → 타입 이름 (`Foo` · `a::Foo`). 스마트 포인터는 `Foo*` 로 적어 자기 메서드(`.reset()`)와 안의 것(`->run()`)을 가른다 */
function typeName(node: SyntaxNode | undefined): string | undefined {
  if (!node) return undefined;
  switch (node.type) {
    case 'type_identifier': case 'identifier': case 'namespace_identifier': return node.text;
    case 'primitive_type': case 'sized_type_specifier': return `std::${node.text}`;
    case 'qualified_identifier': {
      const inner = typeName(field(node, 'name'));
      const scope = field(node, 'scope');
      if (!inner || inner.endsWith('*') || !scope) return inner;
      return `${scope.type === 'template_type' ? field(scope, 'name')!.text : scope.text}::${inner}`;
    }
    case 'template_type': {
      const name = field(node, 'name')?.text;
      if (!name || !WRAPPERS.has(name)) return name;
      const inner = firstTypeArg(node);
      return inner && `${inner.replace(/\*$/, '')}*`;
    }
    case 'type_descriptor': case 'class_specifier': case 'struct_specifier': case 'dependent_type':
      return typeName(field(node, 'type') ?? field(node, 'name') ?? kids(node)[0]);
    default: return undefined;
  }
}

const firstTypeArg = (node: SyntaxNode) => {
  const args = field(node, 'arguments');
  return args && typeName(kids(args)[0]);
};

/** 포인터 · 참조 · 괄호를 벗긴 선언자 */
function unwrap(node: SyntaxNode | undefined): SyntaxNode | undefined {
  let cur = node;
  while (cur && ['pointer_declarator', 'reference_declarator', 'parenthesized_declarator', 'attributed_declarator', 'array_declarator', 'init_declarator'].includes(cur.type)) {
    cur = field(cur, 'declarator') ?? kids(cur)[0];
  }
  return cur;
}

/** `a::Foo<T>::run` → { path: ['a', 'Foo'], name: 'run' } */
function qualified(node: SyntaxNode | undefined): { path: string[]; name: string; global?: boolean } | undefined {
  const path: string[] = [];
  let cur = node;
  // ::send() 는 전역 함수다
  const global = cur?.type === 'qualified_identifier' && !field(cur, 'scope');
  while (cur?.type === 'qualified_identifier') {
    const scope = field(cur, 'scope');
    if (scope) path.push(scope.type === 'template_type' ? field(scope, 'name')!.text : scope.text);
    cur = field(cur, 'name');
  }
  if (cur?.type === 'template_function' || cur?.type === 'template_method') cur = field(cur, 'name');
  if (!cur) return undefined;
  return { path, name: cur.text.replace(/\s+/g, ' '), ...(global ? { global } : {}) };
}

function paramsOf(fn: SyntaxNode): { list: SyntaxNode[]; min: number; max: number } {
  const list = field(fn, 'parameters') ? kids(field(fn, 'parameters')!) : [];
  if (list.length === 1 && list[0].text === 'void') return { list: [], min: 0, max: 0 };
  const variadic = list.some((p) => p.type === 'variadic_parameter_declaration' || p.type === 'variadic_parameter') || /\.\.\.\s*\)$/.test(field(fn, 'parameters')?.text ?? '');
  const fixed = list.filter((p) => p.type === 'parameter_declaration' || p.type === 'optional_parameter_declaration');
  return { list, min: fixed.filter((p) => p.type === 'parameter_declaration').length, max: variadic ? Infinity : fixed.length };
}

function read(root: SyntaxNode, rc: ReadContext): FileUnit {
  const unit = emptyUnit(rc.rel, root.hasError);
  /** 조각을 따로 읽을 때 그 조각이 시작하는 줄 */
  let base = 0;
  const rowOf = (node: SyntaxNode) => node.startPosition.row + base;

  /** 자식을 차례로 읽는다. 문법 오류 하나가 뒤의 함수까지 삼킨 구간은 조각내어 다시 읽는다 */
  function walkAll(node: SyntaxNode, ctx: Ctx) {
    for (const c of eachKid(node)) {
      if (c.hasError && !CONTAINER.test(c.type) && CLOSING.test(c.text)) walkParts(c.text, rowOf(c), ctx);
      else walk(c, ctx);
    }
  }

  /** 줄 맨 앞의 `}` 마다 잘라 하나씩 읽는다 */
  function walkParts(text: string, row: number, ctx: Ctx) {
    const outer = base;
    base = row;
    for (const part of text.split(/(?<=^\}.*\n)/m)) {
      const tree = rc.parse(part);
      const top = tree.rootNode;
      if (!top.hasError || !rescue(top, part, ctx)) for (const k of eachKid(top)) walk(k, ctx);
      tree.delete();
      base += part.split('\n').length - 1;
    }
    base = outer;
  }

  /** 본문의 문법 오류로 함수 껍질까지 깨졌으면 머리만 따로 읽어 살린다. 본문 조각의 호출은 그 함수의 것이다 */
  function rescue(broken: SyntaxNode, text: string, ctx: Ctx): boolean {
    if (ctx.fn || ctx.cls || kids(broken).some((c) => c.type === 'function_definition' && field(c, 'body') && c.endPosition.row === broken.endPosition.row)) return false;
    const head = /^([\s\S]*?\)[^;{}]*?)^\{/m.exec(text)?.[1];
    if (!head) return false;
    const tree = rc.parse(`${head}{}`);
    const fn = kids(tree.rootNode).find((c) => c.type === 'function_definition');
    if (fn) addFunction(fn, ctx, fn, broken);
    tree.delete();
    return !!fn;
  }

  /** `namespace al = app::x;` */
  const spaces = new Map<string, string>();
  for (const m of rc.source.matchAll(/\bnamespace\s+(\w+)\s*=\s*(?:::)?([\w:]+)\s*;/g)) spaces.set(m[1], m[2]);
  const typeOf = (node: SyntaxNode | undefined) => {
    const name = typeName(node);
    const cut = name?.indexOf('::') ?? -1;
    return cut > 0 && spaces.has(name!.slice(0, cut)) ? spaces.get(name!.slice(0, cut)) + name!.slice(cut) : name;
  };

  /** 지금 안에 있는 template 의 타입 매개변수 (T 는 어떤 타입인지 모른다) */
  const generics: string[] = [];

  const argc = (args: SyntaxNode | undefined) => {
    if (!args) return 0;
    const list = kids(args);
    return list.some((a) => a.type === 'parameter_pack_expansion') ? undefined : list.length;
  };

  function callRef(node: SyntaxNode, ctx: Ctx): CallRef | undefined {
    const fn = field(node, 'function');
    if (!fn) return undefined;
    const count = argc(field(node, 'arguments'));
    if (fn.type === 'field_expression') {
      const name = qualified(field(fn, 'field'))?.name;
      return name ? { form: 'member', name, on: pointee(fn, ctx), argc: count } : undefined;
    }
    const q = qualified(fn);
    if (!q || !['identifier', 'qualified_identifier', 'template_function'].includes(fn.type)) return undefined;
    q.path = q.path.filter((p) => p !== ANONYMOUS);
    if (spaces.has(q.path[0])) q.path.splice(0, 1, ...spaces.get(q.path[0])!.split('::'));
    if (!q.path.length && !q.global && ctx.locals?.has(q.name)) return undefined;
    if (MAKERS.has(q.name)) {
      const inner = fn.type === 'qualified_identifier' ? field(fn, 'name') : fn;
      const made = inner?.type === 'template_function' ? firstTypeArg(inner) : undefined;
      if (made) return { form: 'new', name: made, argc: count };
    }
    return { form: 'plain', name: q.name, ...(q.path.length ? { path: q.path } : {}), ...(q.global ? { global: true } : {}), argc: count };
  }

  /** `x.f` · `p->f` 의 앞쪽 값 */
  function pointee(access: SyntaxNode, ctx: Ctx): Expr | undefined {
    const of = exprOf(field(access, 'argument'), ctx);
    return of && field(access, 'operator')?.type === '->' ? { k: 'deref', of } : of;
  }

  function exprOf(node: SyntaxNode | undefined, ctx: Ctx): Expr | undefined {
    if (!node) return undefined;
    switch (node.type) {
      case 'this': return { k: 'self' };
      case 'identifier': return ctx.locals?.has(node.text) ? ctx.locals.get(node.text) : { k: 'name', name: node.text };
      case 'parenthesized_expression': return exprOf(kids(node)[0], ctx);
      case 'pointer_expression': {
        const of = exprOf(field(node, 'argument'), ctx);
        return of && field(node, 'operator')?.type === '*' ? { k: 'deref', of } : of;
      }
      case 'field_expression': {
        const name = field(node, 'field')?.text;
        return name ? { k: 'member', of: pointee(node, ctx), name } : undefined;
      }
      case 'new_expression': case 'compound_literal_expression': case 'cast_expression': return typed(field(node, 'type'));
      case 'string_literal': case 'number_literal': case 'char_literal': case 'true': case 'false': return { k: 'type', name: 'std::literal' };
      case 'call_expression': {
        const fn = field(node, 'function');
        if (fn?.type === 'template_function' && CASTS.has(field(fn, 'name')?.text ?? '')) {
          const to = firstTypeArg(fn);
          return to ? { k: 'type', name: to } : undefined;
        }
        const call = callRef(node, ctx);
        if (!call) return undefined;
        if (call.form === 'new') return { k: 'type', name: `${call.name}*` };
        // p.get() · wk.lock(): 스마트 포인터 안의 값
        return { k: 'call', call, ...(call.form === 'member' && call.on && UNWRAP.has(call.name) ? { fallback: { k: 'deref' as const, of: call.on } } : {}) };
      }
      default: return undefined;
    }
  }

  const typed = (type: SyntaxNode | undefined): Expr | undefined => {
    const name = typeOf(type);
    return name && !generics.includes(name.split('::')[0].replace(/\*$/, '')) ? { k: 'type', name } : undefined;
  };

  const emit = (call: CallRef | undefined, ctx: Ctx) => {
    if (call) unit.calls.push({ ...call, from: ctx.fn ?? ctx.cls });
  };

  /** 선언 하나의 변수들을 지역 변수로. auto 는 초기값에서 짐작한다 */
  function declareLocals(node: SyntaxNode, ctx: Ctx) {
    const type = field(node, 'type');
    for (const d of node.childrenForFieldName('declarator')) {
      if (!d) continue;
      let name = unwrap(d);
      if (name?.type === 'function_declarator') name = unwrap(field(name, 'declarator'));
      if (!name || name.type !== 'identifier') continue;
      const value = field(d, 'value');
      ctx.locals!.set(name.text, type?.type === 'placeholder_type_specifier' ? exprOf(value, ctx) : typed(type));
      // Foo f(1) · Foo f{1}
      if (value && (value.type === 'argument_list' || value.type === 'initializer_list')) {
        const made = typeOf(type);
        if (made) emit({ form: 'new', name: made, argc: argc(value) }, ctx);
      }
    }
  }

  function addClass(node: SyntaxNode, name: string, ctx: Ctx, at: SyntaxNode) {
    const bases = kids(node).filter((c) => c.type === 'base_class_clause').flatMap(kids).map(typeOf).filter((b): b is string => !!b);
    const cls: ClassDecl = {
      name, scope: ctx.scope, file: rc.rel, line: rowOf(node) + 1, doc: rc.docAbove(rowOf(at)),
      bases, fields: new Map(), protos: new Map(),
    };
    unit.classes.push(cls);
    const inner: Ctx = { scope: [...ctx.scope, name], cls, local: ctx.local };
    // 기본값의 호출을 읽기 전에 필드 타입부터 모은다
    for (const m of kids(field(node, 'body')!)) collectMember(m, cls);
    for (const m of kids(field(node, 'body')!)) walk(m, inner);
  }

  function collectMember(node: SyntaxNode, cls: ClassDecl) {
    if (node.type.startsWith('preproc_') || node.type === 'template_declaration') {
      for (const c of kids(node)) collectMember(c, cls);
      return;
    }
    if (node.type !== 'field_declaration' && node.type !== 'declaration') return;
    const type = field(node, 'type');
    for (const d of node.childrenForFieldName('declarator')) {
      const target = unwrap(d ?? undefined);
      if (target?.type === 'function_declarator') {
        const name = qualified(field(target, 'declarator'))?.name;
        if (name) cls.protos.set(name, typeOf(type));
      } else if (target) cls.fields.set(target.text, typed(type));
    }
  }

  /** rest: 본문을 못 읽어 머리만 다시 파싱했을 때, 본문 조각이 든 노드 */
  function addFunction(node: SyntaxNode, ctx: Ctx, at: SyntaxNode, rest?: SyntaxNode) {
    const decl = unwrap(field(node, 'declarator'));
    const body = field(node, 'body') ?? kids(node).find((c) => c.type === 'try_statement');
    const q = decl?.type === 'function_declarator' ? qualified(unwrap(field(decl, 'declarator')) ?? undefined) : decl?.type === 'operator_cast' ? { path: [], name: decl.text.replace(/\s*\(.*$/s, '') } : undefined;
    if (!decl || !q || !body) {
      for (const c of kids(node)) walk(c, ctx);
      return;
    }
    const { list, min, max } = paramsOf(decl);
    const type = field(node, 'type');
    const isStatic = kids(node).some((c) => c.type === 'storage_class_specifier' && c.text === 'static');
    const params = field(decl, 'parameters')?.text ?? '()';
    // gtest 의 TEST(Suite, Name) { … }: 매크로 이름으로는 구분이 안 되니 인자까지 이름으로 쓴다
    const macro = !type && !q.path.length && !ctx.cls && /^[A-Z][A-Z0-9_]+$/.test(q.name);
    if (macro) {
      // TEST_F · TEST_P 의 본문은 첫 인자 class 를 상속한 메서드다
      if (/_[FP]$/.test(q.name) && list[0]) q.path.push(list[0].text);
      q.name += params.replace(/\s+/g, ' ');
    }
    const fn: FnDecl = {
      name: q.name, label: macro ? q.name : [...q.path, q.name].join('::'), scope: [...ctx.scope, ...q.path.filter((p) => p !== ANONYMOUS)], file: rc.rel,
      line: rowOf(node) + 1, doc: rc.docAbove(rowOf(at)), min, max, returns: typeOf(type),
      ...(ctx.cls && !q.path.length ? { owner: ctx.cls } : {}),
      ...(ctx.local || (isStatic && !ctx.cls) ? { local: true } : {}),
      ...(macro ? {} : { signature: clipSignature(`${params}${type ? `: ${type.text}` : ''}`) }),
      print: rc.print(node), lines: node.endPosition.row - node.startPosition.row + 1,
    };
    unit.fns.push(fn);
    const inner: Ctx = { ...ctx, fn, locals: new Locals() };
    for (const p of list) declareLocals(p, inner);
    for (const c of kids(node)) if (c.type === 'field_initializer_list' || c.type === 'compound_statement' || c.type === 'try_statement') walk(c, inner);
    if (rest) for (const c of kids(rest)) walk(c, inner);
  }

  function walk(node: SyntaxNode, ctx: Ctx, at: SyntaxNode = node) {
    switch (node.type) {
      case 'preproc_include': {
        const path = field(node, 'path')?.text.replace(/^["<]|[">]$/g, '');
        if (path) unit.imports.push(path);
        return;
      }
      case 'preproc_def': case 'preproc_function_def': case 'enum_specifier': return;
      case 'alias_declaration': {
        const to = typeOf(field(node, 'type'));
        if (to) unit.aliases.push({ name: field(node, 'name')!.text, scope: ctx.scope, to });
        return;
      }
      case 'using_declaration': {
        const ns = /^using\s+(?:namespace\s+)?([\w:]+)/.exec(node.text)?.[1];
        if (ns) unit.usings.push(ns.replace(/^::/, ''));
        return;
      }
      case 'template_declaration': {
        const depth = generics.length;
        for (const p of kids(field(node, 'parameters')!)) {
          const name = field(p, 'name') ?? kids(p)[0];
          if (name) generics.push(name.text);
        }
        for (const c of kids(node)) if (c.type !== 'template_parameter_list') walk(c, ctx, node);
        generics.length = depth;
        return;
      }
      case 'namespace_definition': {
        const name = field(node, 'name');
        const body = field(node, 'body');
        const inner = { ...ctx, scope: name ? [...ctx.scope, ...name.text.split('::')] : ctx.scope, local: ctx.local || !name };
        inner.scope.forEach((_, i) => unit.namespaces.add(inner.scope.slice(0, i + 1).join('::')));
        if (body) walkAll(body, inner);
        return;
      }
      case 'type_definition': {
        const type = field(node, 'type');
        const names = node.childrenForFieldName('declarator').map((d) => unwrap(d ?? undefined)).filter((d) => d?.type === 'type_identifier').map((d) => d!.text);
        let to = typeOf(type);
        // typedef struct { … } Name;
        if (type && field(type, 'body') && ['struct_specifier', 'class_specifier'].includes(type.type)) {
          to = field(type, 'name')?.text ?? names[0] ?? 'struct';
          addClass(type, to, ctx, node);
        }
        for (const name of names) if (to && name !== to) unit.aliases.push({ name, scope: ctx.scope, to });
        return;
      }
      case 'class_specifier': case 'struct_specifier': {
        const name = field(node, 'name');
        if (!field(node, 'body')) {
          if (name?.type === 'type_identifier') unit.forwards.add(name.text);
          return;
        }
        if (name) addClass(node, qualified(name)?.name ?? name.text, name.type === 'qualified_identifier' ? { ...ctx, scope: [...ctx.scope, ...qualified(name)!.path] } : ctx, at);
        else for (const c of kids(field(node, 'body')!)) walk(c, ctx);
        return;
      }
      // 함수 안의 함수 정의는 깨진 본문을 잘못 읽은 것이다
      case 'function_definition':
        if (!ctx.fn) return addFunction(node, ctx, at);
        break;
      case 'declaration': case 'for_range_loop': case 'parameter_declaration': case 'optional_parameter_declaration': {
        if (ctx.fn) declareLocals(node, ctx);
        else for (const d of node.childrenForFieldName('declarator')) {
          const target = unwrap(d ?? undefined);
          const q = target?.type === 'function_declarator' ? qualified(field(target, 'declarator')) : undefined;
          if (q && !ctx.cls) unit.protos.push({ name: q.name, scope: [...ctx.scope, ...q.path] });
          else if (target?.type === 'identifier' && !ctx.cls) unit.globals.set(target.text, typed(field(node, 'type')));
        }
        break;
      }
      case 'binary_expression': for (const c of operands(node)) walk(c, ctx); return;
      case 'lambda_expression': {
        const inner = { ...ctx, locals: new Locals(ctx.locals) };
        const params = field(node, 'declarator') && field(field(node, 'declarator')!, 'parameters');
        if (params && inner.locals) for (const p of kids(params)) declareLocals(p, inner);
        for (const c of kids(node)) walk(c, inner);
        return;
      }
      case 'call_expression': emit(callRef(node, ctx), ctx); break;
      case 'new_expression': case 'compound_literal_expression': {
        const made = typeOf(field(node, 'type'));
        if (made) emit({ form: 'new', name: made, argc: argc(field(node, 'arguments')) }, ctx);
        break;
      }
    }
    if (!ctx.fn && !ctx.cls && CONTAINER.test(node.type)) walkAll(node, ctx);
    else {
      // 블록 · 반복문 안에서 만든 변수는 그 안에서만 산다
      const inside = ctx.locals && BLOCK.test(node.type) ? { ...ctx, locals: new Locals(ctx.locals) } : ctx;
      for (const c of kids(node)) walk(c, inside);
    }
  }

  // 파일 전체가 깨졌으면 처음부터 조각으로 (namespace 로 감싼 파일은 자르면 바깥 이름을 잃는다)
  if (root.type === 'ERROR' && !/^\s*namespace\b/m.test(rc.source)) walkParts(rc.source, 0, { scope: [] });
  else walkAll(root, { scope: [] });
  return unit;
}

function modules(units: Map<string, FileUnit>): Modules {
  const byName = new Map<string, string[]>();
  for (const rel of units.keys()) {
    const name = posix.basename(rel);
    byName.set(name, [...(byName.get(name) ?? []), rel]);
  }
  const shared = (a: string, b: string) => {
    const x = a.split('/'), y = b.split('/');
    let i = 0;
    while (i < x.length && x[i] === y[i]) i++;
    return i;
  };
  /** include 경로는 빌드 설정 없이 모르므로, 옆 파일 → 경로 끝이 맞는 파일(가까운 폴더 우선) 순으로 찾는다 */
  const find = (from: string, path: string): string | undefined => {
    const beside = posix.normalize(posix.join(posix.dirname(from), path));
    if (units.has(beside)) return beside;
    const tail = posix.normalize(path).replace(/^(\.\.\/)+/, '');
    const found = (byName.get(posix.basename(tail)) ?? []).filter((r) => r === tail || r.endsWith(`/${tail}`));
    return found.sort((a, b) => shared(b, from) - shared(a, from) || a.length - b.length)[0];
  };
  const direct = new Map<string, string[]>();
  for (const [rel, u] of units) direct.set(rel, [...new Set(u.imports.map((p) => find(rel, p.replace(/\\/g, '/'))).filter((r): r is string => !!r && r !== rel))]);

  const closures = new Map<string, Set<string>>();
  const closure = (rel: string) => {
    let seen = closures.get(rel);
    if (!seen) {
      seen = new Set([rel]);
      for (const f of seen) for (const next of direct.get(f) ?? []) seen.add(next);
      closures.set(rel, seen);
    }
    return seen;
  };
  return {
    // include 를 못 찾은 헤더(생성 코드 · 빌드 설정)는 maybe, 다른 .cpp 안에만 있는 class 는 보이지 않는다
    reach: (from, to, what) => (closure(from).has(to) ? 'yes' : what === 'fn' || HEADER.test(to) ? 'maybe' : 'no'),
    imports: (rel) => direct.get(rel) ?? [],
  };
}

/** `class EXPORT_MACRO Foo {`. `class HTTP final {` 의 HTTP 는 이름이다 */
const CLASS_MACRO = /\b(class|struct)(\s+)([A-Z][A-Z0-9_]{2,}(?:\([^()\n]*\))?)(?=\s+(?!final\b)[A-Za-z_]\w*\s*(?:final\s*)?(?::(?!:)|\{))/g;

const blank = (m: string) => ' '.repeat(m.length);

export const cpp: LanguageSpec = {
  id: 'cpp',
  label: 'C/C++',
  grammar: 'cpp',
  extensions: ['c', 'cc', 'cpp', 'cxx', 'h', 'hh', 'hpp', 'hxx', 'inl', 'ipp', 'tpp', 'ino'],
  exclude: ['**/third_party/**', '**/third-party/**', '**/3rdparty/**', '**/vendor/**', '**/cmake-build-*/**', '**/CMakeFiles/**', '**/_deps/**', '**/*.pb.{h,cc}', '**/moc_*.cpp'],
  separator: '::',
  print: {
    skip: new Set(['comment', 'type_identifier', 'primitive_type', 'sized_type_specifier', 'template_argument_list', 'type_qualifier', 'type_descriptor', 'placeholder_type_specifier']),
    literal: new Set(['string_literal', 'number_literal', 'char_literal', 'raw_string_literal', 'concatenated_string', 'true', 'false', 'null']),
    identifier: new Set(['identifier', 'field_identifier', 'namespace_identifier']),
    keepsName: (type, parent) =>
      (parent === 'call_expression' && type === 'identifier') || (parent === 'field_expression' && type === 'field_identifier') || parent === 'qualified_identifier',
  },
  commonMembers: new Set(('size length empty begin end cbegin cend rbegin rend push_back pop_back emplace_back push_front pop_front push pop top front back at data clear '
    + 'insert erase emplace find count contains resize reserve capacity swap assign append substr c_str str get reset release lock unlock try_lock load store '
    + 'first second join detach wait notify_one notify_all value has_value value_or what open close read write good eof fail').split(' ')),
  // class EXPORT_MACRO Foo { … } 는 매크로를 모르는 파서가 함수로 읽는다. 같은 길이의 공백으로 지운다
  prepare: (source) => blankMacros(source).replace(CALL_CONVENTION, blank).replace(DECOMPILED_NAME, (m) => m.replace(/\W/g, '_')).replace(CLASS_MACRO, (_, kw: string, gap: string, macro: string) => kw + gap + blank(macro)),
  read,
  modules,
};
