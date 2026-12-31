import { posix } from 'node:path';
import { cleanComment } from '../extract/symbols.js';
import { Binding, CallRef, ClassDecl, clipSignature, eachKid, emptyUnit, Expr, field, FileUnit, fromInside, FnDecl, kids, LanguageSpec, Locals, Modules, operands, ReadContext, SyntaxNode } from './spec.js';

interface Ctx {
  scope: string[];
  cls?: ClassDecl;
  fn?: FnDecl;
  locals?: Locals;
}

/** 안의 타입이 곧 그 값의 타입인 표기 */
const WRAPPERS = new Set(['Optional', 'Annotated', 'Final', 'ClassVar', 'Type', 'type', 'Awaitable', 'Coroutine', 'Required', 'NotRequired']);
/** 함수를 넘기면 나중에 불러 주는 인자 (Airflow · threading · 콜백) */
const CALLABLE_ARG = /^(target|callback|python_callable|.*_(callable|callback))$/;

/** `a.b.c` 처럼 이름만 이은 식 */
const dotted = (node: SyntaxNode | undefined): string | undefined => (node && /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/.test(node.text) ? node.text : undefined);

/** 타입 표기 → class 이름 하나 (`Optional[Foo]` · `Foo | None` · `"Foo"` 는 Foo) */
function typeName(node: SyntaxNode | undefined): string | undefined {
  if (!node) return undefined;
  switch (node.type) {
    case 'type': return typeName(kids(node)[0]);
    case 'identifier': case 'attribute': return dotted(node);
    case 'string': return /^["']([A-Za-z_][\w.]*)["']$/.exec(node.text)?.[1];
    case 'binary_operator': case 'union_type': return kids(node).filter((c) => c.text !== 'None').map(typeName).find(Boolean);
    case 'generic_type': case 'subscript': {
      const [head, ...rest] = kids(node);
      const name = head.text.split('.').at(-1)!;
      if (!WRAPPERS.has(name)) return dotted(head);
      const args = rest[0]?.type === 'type_parameter' ? kids(rest[0]) : rest;
      return typeName(args[0]);
    }
    default: return undefined;
  }
}

/** 이어진 호출의 한 단계 안쪽 식 */
const inner = (n: SyntaxNode) => (n.type === 'call' ? field(n, 'function') : n.type === 'attribute' ? field(n, 'object') : undefined);

function read(root: SyntaxNode, rc: ReadContext): FileUnit {
  const unit = emptyUnit(rc.rel, root.hasError);
  /** 함수 안에서 가져오거나 만든 이름이면 그 이름으로 (`a.Foo` 는 앞의 a 를 본다) */
  const localName = (name: string, ctx: Ctx): string => {
    const [head, ...rest] = name.split('.');
    const known = ctx.locals?.get(head);
    return known?.k === 'name' ? [known.name, ...rest].join('.') : name;
  };
  const written = (node: SyntaxNode | undefined, ctx: Ctx): string | undefined => {
    const name = typeName(node);
    return name && localName(name, ctx);
  };
  const typed = (node: SyntaxNode | undefined, ctx: Ctx): Expr | undefined => {
    const name = written(node, ctx);
    return name ? { k: 'type', name } : undefined;
  };
  const emit = (call: CallRef | undefined, ctx: Ctx) => {
    if (call) unit.calls.push({ ...call, from: ctx.fn ?? ctx.cls });
  };

  function callRef(node: SyntaxNode, ctx: Ctx): CallRef | undefined {
    const fn = field(node, 'function');
    if (fn?.type === 'identifier') {
      const local = ctx.locals?.get(fn.text);
      // cls()
      // 함수 안에서 가져오거나 만든 이름
      if (local?.k === 'name' && local.name.includes('@')) return { form: 'plain', name: local.name };
      if (local?.k === 'self' && ctx.cls) return { form: 'new', name: ctx.cls.name };
      return ctx.locals?.has(fn.text) ? undefined : { form: 'plain', name: fn.text };
    }
    if (fn?.type !== 'attribute') return undefined;
    return { form: 'member', name: field(fn, 'attribute')!.text, on: exprOf(field(fn, 'object'), ctx) };
  }

  const solved = new Map<number, Expr | undefined>();
  function exprOf(node: SyntaxNode | undefined, ctx: Ctx): Expr | undefined {
    if (!node) return undefined;
    if (!solved.has(node.id)) solved.set(node.id, exprOfNew(node, ctx));
    return solved.get(node.id);
  }

  function exprOfNew(node: SyntaxNode, ctx: Ctx): Expr | undefined {
    switch (node.type) {
      case 'identifier': return ctx.locals?.has(node.text) ? ctx.locals.get(node.text) : { k: 'name', name: node.text };
      case 'attribute': {
        const path = dotted(node);
        // import a.b.c 뒤의 a.b.c
        if (path && unit.bindings.has(path) && !ctx.locals?.has(path.split('.')[0])) return { k: 'name', name: path };
        return { k: 'member', of: exprOf(field(node, 'object'), ctx), name: field(node, 'attribute')!.text };
      }
      case 'await': case 'parenthesized_expression': return exprOf(kids(node)[0], ctx);
      case 'call': {
        const name = field(node, 'function')?.text;
        if (name === 'super') return { k: 'super' };
        if (name === 'cast' || name === 'typing.cast') return typed(kids(field(node, 'arguments')!)[0], ctx);
        const call = callRef(node, ctx);
        return call && { k: 'call', call };
      }
      case 'boolean_operator': return exprOf(field(node, 'left'), ctx);
      case 'conditional_expression': return exprOf(kids(node)[0], ctx);
      case 'string': case 'concatenated_string': return { k: 'type', name: 'builtins.str' };
      case 'list': case 'list_comprehension': return { k: 'type', name: 'builtins.list' };
      case 'dictionary': case 'dictionary_comprehension': return { k: 'type', name: 'builtins.dict' };
      case 'set': case 'set_comprehension': case 'tuple': case 'generator_expression': return { k: 'type', name: 'builtins.set' };
      case 'integer': case 'float': case 'true': case 'false': return { k: 'type', name: 'builtins.int' };
      default: return undefined;
    }
  }

  /** 대입 왼쪽의 이름들을 채운다 */
  function assign(left: SyntaxNode | undefined, value: Expr | undefined, ctx: Ctx) {
    if (!left) return;
    if (left.type === 'identifier') {
      if (ctx.fn) ctx.locals!.set(left.text, value);
      else if (ctx.cls) ctx.cls.fields.set(left.text, value);
      else unit.globals.set(left.text, value);
    } else if (left.type === 'attribute') {
      const on = exprOf(field(left, 'object'), ctx);
      const name = field(left, 'attribute')!.text;
      // self.repo = repo: 이미 아는 타입은 뒤의 `= None` 등으로 지우지 않는다
      if (on?.k === 'self' && ctx.cls && !ctx.cls.fields.get(name)) ctx.cls.fields.set(name, value);
    } else if (/^(pattern_list|tuple_pattern|list_pattern|tuple|as_pattern_target|list_splat_pattern)$/.test(left.type)) {
      const names = kids(left);
      for (const n of names) assign(n, left.type === 'as_pattern_target' && names.length === 1 ? value : undefined, ctx);
    }
  }

  function docstring(body: SyntaxNode | undefined): string | undefined {
    const first = body && kids(body)[0];
    const text = first?.type === 'expression_statement' ? kids(first)[0] : undefined;
    if (text?.type !== 'string') return undefined;
    // 첫 문단만
    return cleanComment(text.text.replace(/^[A-Za-z]*("""|'''|"|')/, '').replace(/("""|'''|"|')$/, '').trim().split(/\n\s*\n/)[0].replace(/\n\s+/g, '\n'));
  }

  function addClass(node: SyntaxNode, ctx: Ctx) {
    const args = field(node, 'superclasses');
    const body = field(node, 'body');
    const label = field(node, 'name')!.text;
    // 함수마다 같은 이름으로 만든 class(테스트의 Fake)를 구분한다
    const name = ctx.fn ? `${label}@${node.startPosition.row + 1}` : label;
    const cls: ClassDecl = {
      name, ...(ctx.fn ? { label } : {}), scope: ctx.scope, file: rc.rel, line: node.startPosition.row + 1, doc: docstring(body),
      bases: args ? kids(args).map((a) => written(a, ctx)).filter((b): b is string => !!b) : [], fields: new Map(), protos: new Map(),
    };
    if (ctx.fn) ctx.locals!.set(label, { k: 'name', name });
    unit.classes.push(cls);
    if (args) for (const a of kids(args)) walk(a, ctx);
    if (body) for (const c of kids(body)) walk(c, { scope: [...ctx.scope, cls.name], cls, locals: ctx.locals?.forClass() });
  }

  function addFunction(node: SyntaxNode, ctx: Ctx, decorators: string[]) {
    const name = field(node, 'name')!.text;
    const params = field(node, 'parameters');
    const ret = field(node, 'return_type');
    const body = field(node, 'body');
    // 함수 안의 함수는 바깥 함수의 일부다 (데코레이터 wrapper · 클로저)
    const nested = !!ctx.fn;
    let inner = ctx;
    if (nested) {
      ctx.locals!.set(name, undefined);
      // 안쪽 함수의 변수는 바깥을 가릴 뿐 바꾸지 않는다
      inner = { ...ctx, locals: new Locals(ctx.locals) };
    } else {
      const fn: FnDecl = {
        name, label: name, scope: ctx.scope, file: rc.rel, line: node.startPosition.row + 1, doc: docstring(body),
        ...(ctx.cls ? { owner: ctx.cls } : {}), min: 0, max: Infinity, returns: written(ret, ctx),
        signature: clipSignature(`${params?.text ?? '()'}${ret ? `: ${ret.text}` : ''}`), print: rc.print(node), lines: node.endPosition.row - node.startPosition.row + 1,
      };
      unit.fns.push(fn);
      if (ctx.cls && decorators.some((d) => /(^|\.)(cached_)?property$/.test(d))) ctx.cls.fields.set(name, typed(ret, ctx));
      inner = { ...ctx, fn, locals: new Locals(ctx.locals) };
    }
    const list = params ? kids(params) : [];
    list.forEach((p, i) => {
      if (i === 0 && ctx.cls && !nested && !decorators.includes('staticmethod') && p.type === 'identifier') inner.locals!.set(p.text, { k: 'self' });
      else addParam(p, inner);
    });
    if (body) for (const c of kids(body)) walk(c, inner);
  }

  function addParam(p: SyntaxNode, ctx: Ctx) {
    const name = p.type === 'identifier' ? p : field(p, 'name') ?? kids(p)[0];
    if (name?.type === 'identifier') ctx.locals!.set(name.text, typed(field(p, 'type'), ctx) ?? exprOf(field(p, 'value'), ctx));
    const value = field(p, 'value');
    if (value) walk(value, ctx);
  }

  function addImport(node: SyntaxNode, ctx: Ctx) {
    /** 함수 안의 import 는 그 함수에서만 보인다 */
    const bind = (alias: string, to: Binding) => {
      if (!ctx.fn || alias.includes('.')) { unit.bindings.set(alias, to); return; }
      const name = `${alias}@${node.startPosition.row + 1}`;
      unit.bindings.set(name, to);
      ctx.locals!.set(alias, { k: 'name', name });
    };
    const from = field(node, 'module_name')?.text.replace(/\s+/g, '');
    if (from !== undefined) unit.imports.push(from);
    if (kids(node).some((c) => c.type === 'wildcard_import')) unit.stars.push(from!);
    for (const n of node.childrenForFieldName('name')) {
      if (!n) continue;
      const path = (n.type === 'aliased_import' ? field(n, 'name')! : n).text;
      const alias = n.type === 'aliased_import' ? field(n, 'alias')!.text : path;
      if (from !== undefined) bind(alias, { module: from, name: path });
      else {
        unit.imports.push(path);
        bind(alias, { module: path });
      }
    }
  }

  function walk(node: SyntaxNode, ctx: Ctx) {
    switch (node.type) {
      case 'import_statement': case 'import_from_statement': return addImport(node, ctx);
      case 'future_import_statement': return;
      case 'class_definition': return addClass(node, ctx);
      case 'function_definition': return addFunction(node, ctx, []);
      case 'decorated_definition': {
        const decorators = kids(node).filter((c) => c.type === 'decorator');
        for (const d of decorators) {
          // @login: 정의할 때 decorator 함수가 불린다. @x.setter 는 property 의 일부다
          const target = kids(d)[0];
          if (target?.type === 'identifier' || (target?.type === 'attribute' && !/\.(setter|getter|deleter)$/.test(target.text))) passed(target, ctx);
          else walk(d, ctx);
        }
        const def = field(node, 'definition')!;
        if (def.type === 'function_definition') addFunction(def, ctx, decorators.map((d) => d.text.slice(1).trim()));
        else walk(def, ctx);
        return;
      }
      case 'assignment': {
        const type = field(node, 'type');
        const right = field(node, 'right');
        if (right) walk(right, ctx);
        assign(field(node, 'left'), type ? typed(type, ctx) : exprOf(right, ctx), ctx);
        return;
      }
      case 'named_expression': {
        walk(field(node, 'value')!, ctx);
        assign(field(node, 'name'), exprOf(field(node, 'value'), ctx), ctx);
        return;
      }
      case 'as_pattern': {
        const [value] = kids(node);
        walk(value, ctx);
        assign(field(node, 'alias') ?? undefined, exprOf(value, ctx), ctx);
        return;
      }
      case 'for_statement': case 'for_in_clause': assign(field(node, 'left'), undefined, ctx); break;
      // 원소보다 for 절의 변수를 먼저 안다
      case 'list_comprehension': case 'set_comprehension': case 'dictionary_comprehension': case 'generator_expression': {
        const all = kids(node);
        const inner = ctx.locals ? { ...ctx, locals: new Locals(ctx.locals) } : ctx;
        for (const c of all.filter((x) => x.type === 'for_in_clause')) walk(c, inner);
        for (const c of all.filter((x) => x.type !== 'for_in_clause')) walk(c, inner);
        return;
      }
      case 'lambda': {
        const params = field(node, 'parameters');
        const inner = { ...ctx, locals: new Locals(ctx.locals) };
        if (params) for (const p of kids(params)) addParam(p, inner);
        const body = field(node, 'body');
        if (body) walk(body, inner);
        return;
      }
      case 'call': for (fromInside(node, inner, (n) => exprOf(n, ctx)); ;) {
        emit(callRef(node, ctx), ctx);
        // Depends(get_db): FastAPI 가 불러 준다
        const args = field(node, 'arguments');
        if (/(^|\.)(Depends|Security)$/.test(field(node, 'function')?.text ?? '') && args) passed(kids(args)[0], ctx);
        if (args) walk(args, ctx);
        // 이어진 호출(a.b().c())은 재귀 없이 다음 호출이나 이어지지 않은 식까지 내려간다
        let next = inner(node);
        while (next && next.type === 'attribute') next = inner(next);
        if (next?.type === 'call') { node = next; continue; }
        if (next) walk(next, ctx);
        return;
      }
      case 'keyword_argument': {
        const value = field(node, 'value');
        if (CALLABLE_ARG.test(field(node, 'name')?.text ?? '')) passed(value, ctx);
        if (value) walk(value, ctx);
        return;
      }
      case 'type': return;
      case 'binary_operator': case 'boolean_operator': for (const c of operands(node)) walk(c, ctx); return;
    }
    for (const c of kids(node)) walk(c, ctx);
  }

  /** 함수를 값으로 넘겨 나중에 불리게 하는 자리 */
  function passed(node: SyntaxNode | undefined, ctx: Ctx) {
    if (node?.type === 'identifier') {
      const name = localName(node.text, ctx);
      if (!ctx.locals?.has(node.text) || name.includes('@')) emit({ form: 'plain', name }, ctx);
    }
    else if (node?.type === 'attribute') emit({ form: 'member', name: field(node, 'attribute')!.text, on: exprOf(field(node, 'object'), ctx) }, ctx);
  }

  for (const c of eachKid(root)) walk(c, { scope: [] });
  return unit;
}

/** repo 에 없거나 읽지 않는 것이 보통인 모듈 이름 (빌드할 때 만드는 _version · C 확장 _C · protobuf, 받아 온 vendor) */
const GENERATED = /^_(?!_)|^version$|_pb2(_grpc)?$|^(vendor|third_party)$/;

/** Python 표준 라이브러리 (3.14, 끝의 것은 그 전에 빠진 것). repo 의 logging/ · types.py 가 이 이름이면 빌드가 덜 된 자기 package 가 아니라 표준 모듈과 이름이 겹친 것이다 */
const STDLIB = new Set((
  'abc annotationlib antigravity argparse array ast asyncio atexit base64 bdb binascii bisect builtins bz2 cProfile calendar cmath cmd code codecs codeop ' +
  'collections colorsys compileall compression concurrent configparser contextlib contextvars copy copyreg csv ctypes curses dataclasses datetime dbm ' +
  'decimal difflib dis doctest email encodings ensurepip enum errno faulthandler fcntl filecmp fileinput fnmatch fractions ftplib functools gc ' +
  'genericpath getopt getpass gettext glob graphlib grp gzip hashlib heapq hmac html http idlelib imaplib importlib inspect io ipaddress itertools json ' +
  'keyword linecache locale logging lzma mailbox marshal math mimetypes mmap modulefinder msvcrt multiprocessing netrc nt ntpath nturl2path numbers ' +
  'opcode operator optparse os pathlib pdb pickle pickletools pkgutil platform plistlib poplib posix posixpath pprint profile pstats pty pwd py_compile ' +
  'pyclbr pydoc pydoc_data pyexpat queue quopri random re readline reprlib resource rlcompleter runpy sched secrets select selectors shelve shlex shutil ' +
  'signal site smtplib socket socketserver sqlite3 sre_compile sre_constants sre_parse ssl stat statistics string stringprep struct subprocess symtable ' +
  'sys sysconfig syslog tabnanny tarfile tempfile termios textwrap this threading time timeit tkinter token tokenize tomllib trace traceback tracemalloc ' +
  'tty turtle turtledemo types typing unicodedata unittest urllib uuid venv warnings wave weakref webbrowser winreg winsound wsgiref xml xmlrpc zipapp ' +
  'zipfile zipimport zlib zoneinfo '
  + 'asynchat asyncore cgi cgitb crypt distutils imp nntplib pipes smtpd telnetlib uu xdrlib'
).split(' '));

/** 그중 하위 모듈이 있는 것. 나머지는 파일 하나라 `statistics.service` 처럼 하위 모듈을 가져오면 표준 모듈일 수 없다 */
const STD_PACKAGES = new Set((
  'asyncio collections compression concurrent ctypes curses dbm distutils email encodings ensurepip html http idlelib importlib json logging ' +
  'multiprocessing os pathlib pydoc_data re sqlite3 string sysconfig tkinter tomllib turtledemo unittest urllib venv wsgiref xml xmlrpc zipfile zoneinfo'
).split(' '));

/** 이 폴더들은 import 경로의 시작점으로 흔히 쓴다 */
const ROOTS = ['', 'src', 'lib', 'app', 'python'];

function modules(units: Map<string, FileUnit>): Modules {
  const byTail = new Map<string, string[]>();
  for (const rel of units.keys()) {
    const path = rel.replace(/\.pyi?$/, '').replace(/(^|\/)__init__$/, '');
    const parts = path.split('/');
    for (let i = 0; i < parts.length; i++) {
      const tail = parts.slice(i).join('/');
      if (!tail) continue;
      const list = byTail.get(tail);
      if (list) list.push(rel);
      else byTail.set(tail, [rel]);
    }
  }
  const fileAt = (path: string) => [`${path}.py`, `${path}.pyi`, path ? `${path}/__init__.py` : '__init__.py'].find((f) => units.has(f));

  /** `src/a/b.py` 에서 `a/b` 부터의 길이 */
  const tailLength = (file: string, path: string) => file.length - file.lastIndexOf(path);
  /** import 의 첫 이름 → 그것을 적은 곳들 */
  const importsOf = new Map<string, { rel: string; b: Binding }[]>();
  for (const [rel, u] of units) for (const b of u.bindings.values()) {
    const top = b.module.split('.')[0];
    if (!top) continue;
    const list = importsOf.get(top);
    if (list) list.push({ rel, b });
    else importsOf.set(top, [{ rel, b }]);
  }
  /** 이 파일이 정의하거나(own) 상대 import 로 재수출하는 이름인지 */
  const provides = (rel: string, name: string, own = true, seen = new Set<string>()): boolean => {
    if (seen.has(rel)) return false;
    seen.add(rel);
    if (own && defines(rel, name)) return true;
    const u = units.get(rel)!;
    const b = u.bindings.get(name);
    const from = b ? [b.module] : u.stars;
    return from.some((m) => {
      const at = m.startsWith('.') ? locate(rel, m) : undefined;
      return !!at && provides(at, b?.name ?? name, true, seen);
    });
  };
  const shadowed = new Map<string, boolean>();
  /**
   * dir 의 top(redis.py · redis/)이 같은 이름의 외부 패키지를 감싼 것인지. 자기 안에서 `from redis import Redis` 처럼
   * 자기 이름으로 가져오는데 하나도 자기 안에 없으면, 이 repo 에서 redis 는 외부 패키지다
   */
  const shadows = (dir: string, top: string): boolean => {
    const base = dir ? `${dir}/${top}` : top;
    const known = shadowed.get(base);
    if (known !== undefined) return known;
    const init = fileAt(base);
    // missing: 자기 안에 없는 이름, absent: 자기 안에 없는 모듈, used: 밖에서 하위 모듈의 것을 가져다 쓴다
    let missing = false, absent = false, inside = false, used = false;
    for (const { rel, b } of importsOf.get(top) ?? []) {
      const path = `${dir ? `${dir}/` : ''}${b.module.replace(/\./g, '/')}`;
      if (rel !== `${base}.py` && !rel.startsWith(`${base}/`)) {
        if (used || !b.name || STDLIB.has(top)) continue;
        const at = fileAt(path);
        used = !!fileAt(`${path}/${b.name}`) || (!!at && provides(at, b.name, at !== init));
        continue;
      }
      const sub = b.name ? fileAt(`${path}/${b.name}`) : undefined;
      const at = fileAt(path);
      if (sub) { if (sub === rel) missing = true; else inside = true; continue; }
      if (!b.name) {
        // 표준 라이브러리와 이름이 같은 폴더 안의 `import logging` 은 표준 모듈을 부른 것이다
        if (at === rel || (STDLIB.has(top) && (!at || at === init))) missing = true;
        continue;
      }
      if (at && at !== rel && (units.get(at)!.bindings.has(b.name) || units.get(at)!.stars.length || defines(at, b.name))) inside = true;
      // 빌드할 때 만들어지는 파일이 빠진 것은 외부라는 근거가 아니다
      else if (at) missing ||= !GENERATED.test(b.name);
      else if (![...b.module.split('.').slice(1), b.name].some((x) => GENERATED.test(x))) absent = true;
    }
    // 모듈이 없는 것은 C 확장(.pyx)일 수도 있어, 밖에서 이 package 의 것을 쓰고 있으면 repo 것으로 본다
    const outside = !inside && (missing || (absent && !(init && used)));
    shadowed.set(base, outside);
    return outside;
  };

  const cache = new Map<string, string | undefined>();
  /** `a.b` · `..x` → 파일. 시작점은 이 파일의 위쪽 폴더들 → 흔한 폴더 → (두 단계 이상이면) repo 안에서 하나뿐인 것 */
  const locate = (from: string, module: string): string | undefined => {
    const key = `${from}|${module}`;
    if (cache.has(key)) return cache.get(key);
    const dots = /^\.*/.exec(module)![0].length;
    const path = module.slice(dots).replace(/\./g, '/');
    let found: string | undefined;
    if (dots) {
      let dir = posix.dirname(from);
      for (let i = 1; i < dots; i++) dir = posix.dirname(dir);
      found = fileAt(posix.normalize(posix.join(dir, path)).replace(/^\.$|\/$/, ''));
    } else {
      const roots: string[] = [];
      for (let dir = posix.dirname(from); dir !== '.'; dir = posix.dirname(dir)) roots.push(dir);
      // package(__init__.py 가 있는 폴더) 안의 옆 파일은 그 폴더에서 실행할 때만 닿으므로 뒤로 미룬다
      const isPackage = (d: string) => !!d && units.has(`${d}/__init__.py`);
      const top = path.split('/')[0];
      // 표준 라이브러리와 이름이 같으면 package 안의 옆 파일(app/queue)이나 멀리 있는 폴더가 아니라 표준 모듈이다
      const sub = path.includes('/');
      const std = STDLIB.has(top) && (!sub || STD_PACKAGES.has(top));
      const outside = (d: string) => (std || !STDLIB.has(top)) && shadows(d, top);
      const all = [...roots, ...(std ? [''] : ROOTS)];
      for (const d of [...all.filter((r) => !isPackage(r)), ...(std ? [] : roots.filter(isPackage))]) {
        const at = fileAt(d ? `${d}/${path}` : path);
        if (at && at !== from && !outside(d)) { found = at; break; }
      }
      if (!found && !std && sub) {
        const all = byTail.get(path) ?? [];
        if (all.length === 1 && !outside(all[0].slice(0, -tailLength(all[0], path)).replace(/\/$/, ''))) found = all[0];
      }
    }
    cache.set(key, found);
    return found;
  };

  const defines = (rel: string, name: string) => {
    const u = units.get(rel)!;
    return u.classes.some((c) => c.name === name && !c.scope.length) || u.fns.some((f) => f.name === name && !f.scope.length) || u.globals.has(name);
  };
  /** 모듈에서 꺼낸 이름. __init__ 의 재수출을 따라간다 */
  const member = (rel: string, name: string, seen = new Set<string>()): { file: string; name?: string } | undefined => {
    if (seen.has(`${rel}|${name}`)) return undefined;
    seen.add(`${rel}|${name}`);
    if (defines(rel, name)) return { file: rel, name };
    const again = lookup(rel, name, seen);
    if (again) return again;
    const sub = /(^|\/)__init__\.pyi?$/.test(rel) ? fileAt(posix.join(posix.dirname(rel), name).replace(/^\.\//, '')) : undefined;
    return sub ? { file: sub } : undefined;
  };
  const lookup = (rel: string, name: string, seen = new Set<string>()): { file: string; name?: string } | undefined => {
    const u = units.get(rel)!;
    const b = u.bindings.get(name);
    if (b) {
      const at = locate(rel, b.module);
      if (!b.name) return at ? { file: at } : undefined;
      if (at) return member(at, b.name, seen);
      // from datetime import datetime 의 datetime 은 표준 모듈 안의 이름이다 (repo 의 datetime/datetime.py 가 아니다)
      if (STDLIB.has(b.module)) return undefined;
      // from package import module (package 에 __init__.py 가 없을 때)
      const sub = locate(rel, /^\.+$/.test(b.module) ? `${b.module}${b.name}` : `${b.module}.${b.name}`);
      return sub ? { file: sub } : undefined;
    }
    if (name.includes('.')) {
      const cut = name.lastIndexOf('.');
      const outer = lookup(rel, name.slice(0, cut), seen);
      return outer && !outer.name ? member(outer.file, name.slice(cut + 1), seen) : undefined;
    }
    if (defines(rel, name)) return undefined;
    for (const s of u.stars) {
      const at = locate(rel, s);
      const hit = at && member(at, name, seen);
      if (hit) return hit;
    }
    return undefined;
  };

  const imports = (rel: string) => {
    const u = units.get(rel)!;
    const out = new Set<string>();
    for (const b of u.bindings.keys()) {
      const at = lookup(rel, b)?.file;
      if (at) out.add(at);
    }
    for (const m of [...u.imports, ...u.stars]) {
      const at = locate(rel, m);
      // from pkg import x 는 x 가 있는 파일로 충분하다 (pkg/__init__.py 가 비어 있을 때)
      if (at && !/(^|\/)__init__\.pyi?$/.test(at)) out.add(at);
    }
    out.delete(rel);
    return [...out];
  };
  const direct = new Map<string, string[]>();
  for (const rel of units.keys()) direct.set(rel, imports(rel));
  const closures = new Map<string, Set<string>>();
  return {
    reach: (from, to) => (from === to ? 'yes' : 'no'),
    imports: (rel) => direct.get(rel) ?? [],
    binding: (rel, name) => lookup(rel, name),
    related: (from, to) => {
      let seen = closures.get(from);
      if (!seen) {
        seen = new Set([from]);
        for (const f of seen) for (const next of direct.get(f) ?? []) seen.add(next);
        closures.set(from, seen);
      }
      return seen.has(to);
    },
  };
}

export const python: LanguageSpec = {
  id: 'python',
  label: 'Python',
  grammar: 'python',
  extensions: ['py', 'pyi'],
  exclude: ['**/migrations/versions/**', '**/*_pb2.py', '**/*_pb2_grpc.py', '**/*_pb2.pyi', '**/vendor/**', '**/third_party/**', '**/.tox/**', '**/*.egg-info/**'],
  separator: '.',
  implicitSelf: false,
  overloads: false,
  print: {
    skip: new Set(['comment', 'type']),
    literal: new Set(['string', 'concatenated_string', 'integer', 'float', 'true', 'false', 'none']),
    identifier: new Set(['identifier']),
    keepsName: (_, parent, name) => (parent === 'call' && name === 'function') || (parent === 'attribute' && name === 'attribute') || (parent === 'keyword_argument' && name === 'name'),
  },
  commonMembers: new Set(('append extend insert remove pop clear index count sort reverse copy get items keys values update setdefault add discard union intersection difference '
    + 'join split rsplit splitlines strip lstrip rstrip replace format startswith endswith lower upper title encode decode find isdigit zfill '
    + 'read write readline readlines close open seek flush exists mkdir unlink is_file is_dir resolve '
    + 'info debug warning error exception critical log setLevel json dict model_dump execute fetchone fetchall fetchmany commit rollback cursor connect '
    + 'apply map filter merge groupby agg sum mean min max std round astype reset_index set_index sort_values drop dropna fillna to_dict to_csv to_json rename head tail '
    + 'find_one find_one_and_update insert_one insert_many update_one update_many delete_one delete_many replace_one bulk_write aggregate create_index drop_index '
    + 'count_documents list_collection_names get_collection drop_collection '
    + 'start run stop wait cancel result submit shutdown acquire release put send recv group match search sub total_seconds strftime isoformat timestamp date time').split(' ')),
  read,
  modules,
};
