import { CallRef, ClassDecl, clipSignature, eachKid, emptyUnit, Expr, field, FileUnit, FnDecl, kids, LanguageSpec, Locals, Modules, operands, ReadContext, SyntaxNode } from './spec.js';

interface Ctx {
  scope: string[];
  cls?: ClassDecl;
  fn?: FnDecl;
  locals?: Locals;
}

/** 안의 타입이 곧 그 값의 타입인 표기 (await · .Value 로 꺼낸다) */
const WRAPPERS = new Set(['Task', 'ValueTask', 'Nullable', 'Lazy', 'UniTask', 'Awaitable']);
const COLLECTIONS = new Set(['List', 'IList', 'IReadOnlyList', 'IEnumerable', 'IAsyncEnumerable', 'ICollection', 'IReadOnlyCollection', 'HashSet', 'ISet', 'Queue', 'Stack', 'LinkedList', 'SortedSet',
  'Dictionary', 'IDictionary', 'IReadOnlyDictionary', 'SortedDictionary', 'ConcurrentDictionary', 'ConcurrentQueue', 'ConcurrentBag', 'Collection', 'ObservableCollection', 'ImmutableArray', 'ImmutableList', 'Span', 'ReadOnlySpan']);
const BLOCK = /^(block|for_statement|using_statement|catch_clause|switch_section)$/;
const TYPES = /^(class|struct|interface|record|record_struct)_declaration$/;

/** 타입 노드 → class 이름 하나. 컬렉션은 `원소[]` */
function typeName(node: SyntaxNode | undefined): string | undefined {
  if (!node) return undefined;
  switch (node.type) {
    case 'identifier': return node.text;
    case 'predefined_type': return `System.${node.text}`;
    case 'qualified_name': case 'alias_qualified_name': return typeName(field(node, 'name'));
    case 'nullable_type': case 'ref_type': case 'scoped_type': return typeName(field(node, 'type') ?? kids(node)[0]);
    case 'array_type': {
      const of = typeName(field(node, 'type'));
      return of && `${of}[]`;
    }
    case 'generic_name': {
      const [name, args] = kids(node);
      const inner = args && typeName(kids(args).at(-1));
      if (WRAPPERS.has(name.text)) return inner;
      return COLLECTIONS.has(name.text) ? inner && `${inner}[]` : name.text;
    }
    default: return undefined;
  }
}

function read(root: SyntaxNode, rc: ReadContext): FileUnit {
  const unit = emptyUnit(rc.rel, root.hasError);
  /** 지금 안에 있는 제네릭의 타입 매개변수 */
  const generics: string[] = [];
  const typed = (node: SyntaxNode | undefined): Expr | undefined => {
    const name = typeName(node);
    return name && !generics.includes(name.replace(/(\[\])+$/, '')) ? { k: 'type', name } : undefined;
  };
  const enter = (node: SyntaxNode) => {
    const params = kids(node).find((c) => c.type === 'type_parameter_list');
    if (params) for (const p of kids(params)) generics.push(field(p, 'name')?.text ?? p.text);
  };
  const emit = (call: CallRef | undefined, ctx: Ctx) => {
    if (call) unit.calls.push({ ...call, from: ctx.fn ?? ctx.cls });
  };
  const nameOf = (node: SyntaxNode | undefined) => (node?.type === 'generic_name' ? kids(node)[0].text : node?.text);

  /** `x?.A.B` 의 물음표 뒤: on 은 x */
  function bound(node: SyntaxNode, on: Expr | undefined, ctx: Ctx): { on: Expr | undefined; name: string } | undefined {
    if (node.type === 'member_binding_expression') return { on, name: nameOf(field(node, 'name'))! };
    if (node.type === 'member_access_expression') {
      const inner = bound(field(node, 'expression')!, on, ctx);
      return inner && { on: { k: 'member', of: inner.on, name: inner.name }, name: nameOf(field(node, 'name'))! };
    }
    return undefined;
  }

  function callRef(node: SyntaxNode, ctx: Ctx): CallRef | undefined {
    const fn = field(node, 'function');
    const args = field(node, 'arguments');
    const argc = args ? kids(args).length : 0;
    switch (fn?.type) {
      case 'identifier': case 'generic_name': {
        const name = nameOf(fn)!;
        return ctx.locals?.has(name) || name === 'nameof' ? undefined : { form: 'plain', name, argc };
      }
      case 'member_access_expression': return { form: 'member', name: nameOf(field(fn, 'name'))!, on: exprOf(field(fn, 'expression'), ctx), argc };
      case 'conditional_access_expression': {
        const at = bound(kids(fn).at(-1)!, exprOf(field(fn, 'condition'), ctx), ctx);
        return at && { form: 'member', name: at.name, on: at.on, argc };
      }
      default: return undefined;
    }
  }

  /** `GetComponent<Foo>()` 처럼 밖의 제네릭 함수가 돌려주는 타입 */
  function typeArgOf(node: SyntaxNode): string | undefined {
    const fn = field(node, 'function');
    const generic = fn?.type === 'generic_name' ? fn : fn && field(fn, 'name')?.type === 'generic_name' ? field(fn, 'name')! : undefined;
    if (!generic) return undefined;
    const [name, args] = kids(generic);
    const inner = args && kids(args).length === 1 ? typeName(kids(args)[0]) : undefined;
    return inner && (/s$|sIn(Children|Parent)$|sByType$/.test(name.text) ? `${inner}[]` : inner);
  }

  function exprOf(node: SyntaxNode | undefined, ctx: Ctx): Expr | undefined {
    if (!node) return undefined;
    switch (node.type) {
      case 'this': return { k: 'self' };
      case 'base': return ctx.cls?.bases[0] ? { k: 'type', name: ctx.cls.bases[0] } : undefined;
      case 'identifier': return ctx.locals?.has(node.text) ? ctx.locals.get(node.text) : { k: 'name', name: node.text };
      case 'generic_name': case 'predefined_type': return typed(node);
      case 'parenthesized_expression': case 'await_expression': case 'postfix_unary_expression': return exprOf(kids(node)[0], ctx);
      case 'member_access_expression': return { k: 'member', of: exprOf(field(node, 'expression'), ctx), name: nameOf(field(node, 'name'))! };
      case 'conditional_access_expression': {
        const at = bound(kids(node).at(-1)!, exprOf(field(node, 'condition'), ctx), ctx);
        return at && { k: 'member', of: at.on, name: at.name };
      }
      case 'element_access_expression': {
        const of = exprOf(field(node, 'expression'), ctx);
        return of && { k: 'item', of };
      }
      case 'object_creation_expression': case 'cast_expression': return typed(field(node, 'type'));
      case 'as_expression': return typed(field(node, 'right'));
      case 'conditional_expression': return exprOf(field(node, 'consequence'), ctx);
      case 'binary_expression': return kids(node).length && /\?\?/.test(node.children.map((c) => c?.type).join(' ')) ? exprOf(field(node, 'left'), ctx) : undefined;
      case 'string_literal': case 'interpolated_string_expression': case 'verbatim_string_literal': return { k: 'type', name: 'System.string' };
      case 'invocation_expression': {
        const call = callRef(node, ctx);
        const fallback = typeArgOf(node);
        return call && { k: 'call', call, ...(fallback && !generics.includes(fallback) ? { fallback: { k: 'type' as const, name: fallback } } : {}) };
      }
      default: return undefined;
    }
  }

  /** `T a = …, b` 의 변수마다 이름 · 초기값 */
  function declarators(decl: SyntaxNode): { name: string; value?: SyntaxNode }[] {
    return kids(decl).filter((c) => c.type === 'variable_declarator').map((d) => {
      const rest = kids(d).filter((c) => c.type !== 'identifier' || c.id !== field(d, 'name')?.id);
      return { name: field(d, 'name')?.text ?? kids(d)[0].text, value: rest.at(-1) };
    });
  }

  /** `Foo x = new();` */
  const implicitNew = (type: SyntaxNode | undefined, value: SyntaxNode | undefined, ctx: Ctx) => {
    const name = value?.type === 'implicit_object_creation_expression' ? typeName(type) : undefined;
    if (name) emit({ form: 'new', name }, ctx);
  };

  function addType(node: SyntaxNode, ctx: Ctx) {
    const depth = generics.length;
    enter(node);
    const bases = kids(node).find((c) => c.type === 'base_list');
    const name = field(node, 'name')!.text;
    const cls: ClassDecl = {
      name, scope: ctx.scope, file: rc.rel, line: node.startPosition.row + 1, doc: rc.docAbove(node.startPosition.row),
      bases: bases ? kids(bases).map((b) => typeName(b.type === 'primary_constructor_base_type' ? kids(b)[0] : b)).filter((b): b is string => !!b) : [],
      fields: new Map(), protos: new Map(),
    };
    unit.classes.push(cls);
    const inner: Ctx = { scope: [...ctx.scope, name], cls };
    const params = kids(node).find((c) => c.type === 'parameter_list');
    if (params) for (const p of kids(params)) if (field(p, 'name')) cls.fields.set(field(p, 'name')!.text, typed(field(p, 'type')));
    const members = field(node, 'body') ? kids(field(node, 'body')!) : [];
    // 메서드 본문을 읽기 전에 필드 타입부터 모은다
    const collect = (m: SyntaxNode) => {
      if (m.type.startsWith('preproc_')) kids(m).forEach(collect);
      else if (m.type === 'field_declaration' || m.type === 'event_field_declaration') {
        const decl = kids(m).find((c) => c.type === 'variable_declaration');
        if (decl) for (const v of declarators(decl)) cls.fields.set(v.name, typed(field(decl, 'type')));
      } else if (m.type === 'property_declaration') cls.fields.set(field(m, 'name')!.text, typed(field(m, 'type')));
      else if (m.type === 'method_declaration' && !field(m, 'body')) cls.protos.set(field(m, 'name')!.text, typeName(field(m, 'returns')));
    };
    members.forEach(collect);
    for (const m of members) walk(m, inner);
    generics.length = depth;
  }

  function addFunction(node: SyntaxNode, name: string, ctx: Ctx) {
    const body = field(node, 'body');
    if (!body) return;
    const depth = generics.length;
    enter(node);
    const params = field(node, 'parameters');
    const returns = field(node, 'returns') ?? field(node, 'type');
    const list = params ? kids(params).filter((p) => p.type === 'parameter') : [];
    // 함수 안의 함수는 바깥 함수의 일부다
    const nested = !!ctx.fn;
    let inner = ctx;
    if (nested) ctx.locals!.set(name, undefined);
    else {
      const variadic = /\bparams\s/.test(params?.text ?? '');
      const first = list[0];
      const extension = first && /^this\b/.test(first.text);
      const fn: FnDecl = {
        name, label: name, scope: ctx.scope, file: rc.rel, line: node.startPosition.row + 1, doc: rc.docAbove(node.startPosition.row),
        ...(ctx.cls ? { owner: ctx.cls } : {}), ...(extension ? { extension: true } : {}),
        min: list.filter((p) => !/=/.test(p.text)).length, max: variadic ? Infinity : list.length, returns: typeName(returns),
        signature: clipSignature(`${params?.text ?? '()'}${returns ? `: ${returns.text}` : ''}`), print: rc.print(node),
      };
      unit.fns.push(fn);
      inner = { ...ctx, fn, locals: new Locals() };
    }
    if (params) {
      for (const p of list) inner.locals!.set(field(p, 'name')!.text, typed(field(p, 'type')));
      // params T[] rest
      const rest = field(params, 'name');
      if (rest) inner.locals!.set(rest.text, typed(field(params, 'type')));
    }
    for (const c of kids(node)) if (c.type === 'constructor_initializer') walk(c, inner);
    walk(body, inner);
    generics.length = depth;
  }

  const local = (name: SyntaxNode | undefined, value: Expr | undefined, ctx: Ctx) => {
    if (name && ctx.locals) ctx.locals.set(name.text, value);
  };

  function walk(node: SyntaxNode, ctx: Ctx) {
    if (TYPES.test(node.type)) return addType(node, ctx);
    switch (node.type) {
      case 'using_directive': {
        const target = kids(node).at(-1)!.text;
        if (!field(node, 'name') && !/^using\s+static\b/.test(node.text.replace(/^global\s+/, ''))) unit.usings.push(target);
        return;
      }
      case 'namespace_declaration': {
        const inner = { ...ctx, scope: [...ctx.scope, ...field(node, 'name')!.text.split('.')] };
        unit.namespaces.add(inner.scope.join('.'));
        const body = field(node, 'body');
        if (body) for (const c of eachKid(body)) walk(c, inner);
        return;
      }
      case 'enum_declaration': case 'delegate_declaration': case 'attribute_list': case 'type_argument_list': return;
      case 'method_declaration': return addFunction(node, field(node, 'name')!.text, ctx);
      case 'constructor_declaration': return addFunction(node, field(node, 'name')!.text, ctx);
      case 'destructor_declaration': return addFunction(node, `~${field(node, 'name')!.text}`, ctx);
      case 'operator_declaration': return addFunction(node, `operator ${field(node, 'operator')?.text ?? ''}`.trim(), ctx);
      case 'local_function_statement': return addFunction(node, field(node, 'name')!.text, ctx);
      case 'property_declaration': implicitNew(field(node, 'type'), field(node, 'value'), ctx); break;
      case 'accessor_declaration': {
        // set 의 value
        const inner = ctx.locals ? ctx : { ...ctx, locals: new Locals() };
        for (const c of kids(node)) walk(c, inner);
        return;
      }
      case 'variable_declaration': {
        const type = field(node, 'type');
        for (const v of declarators(node)) {
          if (v.value) walk(v.value, ctx);
          implicitNew(type, v.value, ctx);
          if (ctx.fn || ctx.locals) ctx.locals!.set(v.name, type?.type === 'implicit_type' ? exprOf(v.value, ctx) : typed(type));
        }
        return;
      }
      case 'foreach_statement': {
        const right = field(node, 'right');
        const type = field(node, 'type');
        const of = exprOf(right, ctx);
        if (right) walk(right, ctx);
        const inner = { ...ctx, locals: new Locals(ctx.locals) };
        local(field(node, 'left'), type?.type === 'implicit_type' ? of && { k: 'item', of } : typed(type), inner);
        walk(field(node, 'body')!, inner);
        return;
      }
      case 'declaration_pattern': case 'declaration_expression': case 'catch_declaration': local(field(node, 'name'), typed(field(node, 'type')), ctx); break;
      case 'lambda_expression': {
        const params = field(node, 'parameters');
        const inner = { ...ctx, locals: new Locals(ctx.locals) };
        if (params) for (const p of params.type === 'parameter_list' ? kids(params) : [params]) local(field(p, 'name') ?? p, typed(field(p, 'type')), inner);
        walk(field(node, 'body')!, inner);
        return;
      }
      case 'binary_expression': for (const c of operands(node)) walk(c, ctx); return;
      case 'invocation_expression': emit(callRef(node, ctx), ctx); break;
      case 'object_creation_expression': {
        const name = typeName(field(node, 'type'));
        if (name) emit({ form: 'new', name }, ctx);
        break;
      }
      case 'assignment_expression': {
        // Clicked += OnClicked: 이벤트가 나중에 불러 준다
        const right = field(node, 'right');
        if (node.children.some((c) => c?.type === '+=') && right) {
          if (right.type === 'identifier' && !ctx.locals?.has(right.text)) emit({ form: 'plain', name: right.text }, ctx);
          else if (right.type === 'member_access_expression') emit({ form: 'member', name: nameOf(field(right, 'name'))!, on: exprOf(field(right, 'expression'), ctx) }, ctx);
        }
        break;
      }
    }
    // 블록 · 반복문 안에서 만든 변수는 그 안에서만 산다
    const inside = ctx.locals && BLOCK.test(node.type) ? { ...ctx, locals: new Locals(ctx.locals) } : ctx;
    for (const c of kids(node)) walk(c, inside);
  }

  let ctx: Ctx = { scope: [] };
  for (const c of eachKid(root)) {
    if (c.type === 'file_scoped_namespace_declaration') {
      ctx = { scope: field(c, 'name')!.text.split('.') };
      unit.namespaces.add(ctx.scope.join('.'));
      // grammar 판에 따라 뒤의 선언이 이 노드 안에 들기도 한다
      for (const k of kids(c)) if (TYPES.test(k.type)) walk(k, ctx);
    } else walk(c, ctx);
  }
  return unit;
}

function modules(units: Map<string, FileUnit>): Modules {
  // global using 은 프로젝트 전체에 적용된다
  const open = new Map([...units].map(([rel, u]): [string, Set<string>] => {
    const all = new Set(u.usings);
    for (const ns of u.namespaces) ns.split('.').forEach((_, i, parts) => all.add(parts.slice(0, i + 1).join('.')));
    return [rel, all];
  }));
  return {
    reach: (from, to) => {
      const declared = units.get(to)!.namespaces;
      return from === to || !declared.size || [...declared].some((ns) => open.get(from)!.has(ns)) ? 'yes' : 'maybe';
    },
    // using 은 파일이 아니라 namespace 를 연다. 파일 간선은 호출로만 만든다
    imports: () => [],
  };
}

export const csharp: LanguageSpec = {
  id: 'csharp',
  label: 'C#',
  grammar: 'c-sharp',
  extensions: ['cs'],
  exclude: ['**/bin/**', '**/obj/**', 'Library/**', 'Temp/**', '**/PackageCache/**', '**/*.g.cs', '**/*.g.i.cs', '**/*.Designer.cs', '**/*.generated.cs', '**/Migrations/*ModelSnapshot.cs'],
  separator: '.',
  typeLike: /^[A-Z]/,
  print: {
    skip: new Set(['comment', 'predefined_type', 'type_argument_list', 'type_parameter_list', 'modifier', 'attribute_list', 'nullable_type', 'array_type', 'implicit_type']),
    literal: new Set(['string_literal', 'verbatim_string_literal', 'raw_string_literal', 'character_literal', 'integer_literal', 'real_literal', 'boolean_literal', 'null_literal']),
    identifier: new Set(['identifier']),
    keepsName: (_, parent, name) => (parent === 'invocation_expression' && name === 'function') || (/^member_(access|binding)_expression$/.test(parent) && name === 'name') || (parent === 'object_creation_expression' && name === 'type'),
  },
  commonMembers: new Set(('Add AddRange Remove RemoveAt RemoveAll Clear Contains ContainsKey TryGetValue Insert IndexOf Count Length ToString Equals GetHashCode CompareTo GetType '
    + 'ToList ToArray Select SelectMany Where Any All First FirstOrDefault Last LastOrDefault Single OrderBy OrderByDescending GroupBy Sum Min Max Average Take Skip Concat Distinct Reverse Sort ForEach '
    + 'Split Join Trim Replace StartsWith EndsWith Substring ToLower ToUpper Format Append AppendLine Invoke BeginInvoke Dispose Close Open Read Write WriteLine Flush '
    + 'Push Pop Peek Enqueue Dequeue Start Stop Wait Cancel SetActive GetComponent AddComponent').split(' ')),
  read,
  modules,
};
