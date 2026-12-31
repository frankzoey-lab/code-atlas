import { Alias, CallRef, CallSite, ClassDecl, Expr, FileUnit, FnDecl, LanguageSpec, Modules } from './spec.js';

/** 이은 대상. ambiguous: 후보가 여럿, external: repo 밖(표준 · 외부 라이브러리) */
export type Resolved =
  | { id: string; returns?: string; file: string; scope: string[]; guesses: string[]; made?: ClassRef }
  | 'ambiguous'
  | 'external';

/** 타입 이름과 그 이름이 적힌 자리 */
interface Named {
  name: string;
  file: string;
  scope: string[];
}

interface ClassRef {
  key: string;
  /** partial class 처럼 나눠 적은 선언 전부 */
  parts: ClassDecl[];
  guesses: string[];
}

const keyOf = (scope: string[], name?: string) => [...scope, ...(name === undefined ? [] : [name])].join('\n');

const push = <T>(m: Map<string, T[]>, k: string, v: T) => {
  const list = m.get(k);
  if (list) list.push(v);
  else m.set(k, [v]);
};

/** 선언의 바깥 이름이 쓰는 자리와 가까운 정도: 앞에서부터 같은 수가 많을수록, 남는 안쪽 이름(다른 class 안)이 적을수록 */
const near = (decl: string[], at: string[]) => {
  let i = 0;
  while (i < decl.length && i < at.length && decl[i] === at[i]) i++;
  return i * 100 - (decl.length - i);
};

/** 가장 가까운 것들만 */
function nearest<T>(list: T[], score: (x: T) => number): T[] {
  let best = -Infinity;
  for (const x of list) best = Math.max(best, score(x));
  return list.filter((x) => score(x) === best);
}

/** path 가 scope 안에 순서대로 나오는지 (`absl::Foo` 는 inline namespace 인 absl::lts::Foo 이기도 하다) */
const within = (scope: string[], path: string[]) => {
  let i = 0;
  for (const s of scope) if (s === path[i]) i++;
  return i === path.length;
};

/** 이보다 길게 이어진 식(`a.b().c()…`)은 타입을 따라가지 않는다 */
const MAX_DEPTH = 300;

const endsWith = (scope: string[], path: string[]) => path.length <= scope.length && path.every((p, i) => scope[scope.length - path.length + i] === p);

/**
 * 구문만 보고 호출 대상을 고른다. 같은 class · 파일 → include/import 로 보이는 것 → 이름이 하나뿐인 것(추정) 순이고,
 * 후보가 여럿이면 잇지 않는다
 */
export function createLinker(spec: LanguageSpec, units: Map<string, FileUnit>, modules: Modules) {
  const classes = new Map<string, ClassDecl[]>();
  const classAt = new Map<string, ClassDecl[]>();
  for (const u of units.values()) for (const c of u.classes) {
    push(classes, c.name, c);
    push(classAt, keyOf(c.scope, c.name), c);
  }

  // `using namespace x;` 뒤의 `Foo::run` 은 바깥 namespace 가 빠져 있다. 맞는 class 가 하나면 그 이름으로 맞춘다
  for (const u of units.values()) for (const f of u.fns) {
    if (f.owner || !f.scope.length || classAt.has(keyOf(f.scope))) continue;
    const found = new Set((classes.get(f.scope.at(-1)!) ?? [])
      .filter((c) => endsWith([...c.scope, c.name], f.scope) && modules.reach(f.file, c.file, 'class') === 'yes')
      .map((c) => keyOf(c.scope, c.name)));
    if (found.size === 1) f.scope = [...found][0].split('\n');
  }

  const aliases = new Map<string, (Alias & { file: string })[]>();
  for (const u of units.values()) for (const a of u.aliases) push(aliases, a.name, { ...a, file: u.rel });
  /** 별칭을 풀어 원래 타입 이름과 그 이름이 적힌 자리로 (`FooPtr` → `Foo*`) */
  function expand(t: Named): Named {
    let cur = t;
    for (let i = 0; i < 5; i++) {
      const [, base, suffix] = /^(.*?)((?:\*|\[\])*)$/.exec(cur.name)!;
      const path = base.split('::');
      const name = path.pop()!;
      const seen = (aliases.get(name) ?? []).filter((a) => within(a.scope, path) && (a.fileOnly ? a.file === cur.file : modules.sameProject?.(cur.file, a.file) ?? true) && modules.reach(cur.file, a.file, 'class') === 'yes');
      // 같은 파일이나 지금 있는 namespace 에 그 이름의 class 가 있으면 별칭이 아니다
      const scope = cur.scope;
      if (!seen.length || classes.get(name)?.some((c) => c.file === cur.file || (c.scope.length && c.scope.every((x, i) => x === scope[i])))) return cur;
      const [to, other] = nearest(seen, (a) => near(a.scope, cur.scope));
      if (other && other.to !== to.to) return cur;
      cur = { name: to.to.endsWith('*') ? to.to : to.to + suffix, file: to.file, scope: to.scope };
    }
    return cur;
  }

  const functions = new Map<string, FnDecl[]>();
  const methods = new Map<string, FnDecl[]>();
  const methodsByName = new Map<string, FnDecl[]>();
  for (const u of units.values()) for (const f of u.fns) {
    if (f.scope.length && classAt.has(keyOf(f.scope))) {
      push(methods, keyOf(f.scope, f.name), f);
      push(methodsByName, f.name, f);
    } else push(functions, f.name, f);
  }
  const extensions = new Map<string, FnDecl[]>();
  for (const u of units.values()) for (const f of u.fns) if (f.extension !== undefined) push(extensions, f.name, f);
  const declaredIn = new Map<string, Set<string>>();
  for (const u of units.values()) for (const p of u.protos) {
    const k = keyOf(p.scope, p.name);
    declaredIn.set(k, (declaredIn.get(k) ?? new Set()).add(u.rel));
  }

  const namespaces = new Set([...units.values()].flatMap((u) => [...u.namespaces]));
  /**
   * 바깥 이름 없이 부른 함수가 다른 scope 에 있을 때. using 으로 열었으면 yes, 인자의 namespace 로 찾았을 수 있으면(ADL) maybe,
   * namespace 가 아니면(선언을 모르는 class 의 메서드) no
   */
  const unqualified = (f: FnDecl, file: string, scope: string[]) => {
    if (f.scope.every((s, i) => s === scope[i])) return 'yes';
    const at = f.scope.join('::');
    if (units.get(file)!.usings.some((u) => at === u || at.endsWith(`::${u}`) || u.endsWith(`${at}::${f.name}`))) return 'yes';
    return namespaces.has(at) ? 'maybe' : 'no';
  };

  const fnReach = (from: string, f: FnDecl) => {
    if (f.file === from) return 'yes';
    const direct = modules.reach(from, f.file, 'fn');
    if (direct === 'yes') return 'yes';
    if (f.local) return 'no';
    for (const at of declaredIn.get(keyOf(f.scope, f.name)) ?? []) if (modules.reach(from, at, 'fn') === 'yes') return 'yes';
    return direct;
  };

  const toResolved = (f: FnDecl, guesses: string[]): Resolved => ({ id: f.id!, returns: f.returns, file: f.file, scope: f.scope, guesses });

  /** 이름이 같은 정의들 중 하나. 인자 수로도 안 갈리면 같은 파일 안 overload 는 첫 정의(추정), 아니면 고르지 않는다 */
  function pick(defs: FnDecl[], argc: number | undefined, guesses: string[]): Resolved {
    if (defs.length === 1) return toResolved(defs[0], guesses);
    const fit = argc === undefined ? defs : defs.filter((d) => argc >= d.min && argc <= d.max);
    if (fit.length === 1) return toResolved(fit[0], guesses);
    const pool = fit.length ? fit : defs;
    if (pool.every((d) => d.file === pool[0].file)) return toResolved(pool[0], spec.overloads === false ? guesses : [...guesses, 'guess.overload']);
    return 'ambiguous';
  }

  function findClass(written: string, from: string, at: string[], outer: string[] = []): ClassRef | 'ambiguous' | undefined {
    const { name: full, file, scope } = expand({ name: [...outer, written].join('::'), file: from, scope: at });
    const path = full.split('::');
    const name = path.pop()!;
    const bound = path.length ? undefined : modules.binding?.(file, name);
    const all = bound
      ? (classes.get(bound.name ?? name) ?? []).filter((c) => c.file === bound.file)
      : (classes.get(name) ?? []).filter((c) => within(c.scope, path));
    const seen = all.map((c) => ({ c, r: bound || c.file === file ? 'yes' : modules.reach(file, c.file, 'class') }));
    const yes = seen.filter((x) => x.r === 'yes');
    let pool = (yes.length ? yes : seen.filter((x) => x.r === 'maybe')).map((x) => x.c);
    if (!pool.length) return undefined;
    if (pool.some((c) => c.file === file)) {
      const here = pool.filter((c) => c.file === file);
      pool = pool.filter((c) => here.some((h) => h === c || (!h.solo && keyOf(h.scope, h.name) === keyOf(c.scope, c.name))));
    }
    pool = nearest(pool, (c) => near(c.scope, scope));
    const key = keyOf(pool[0].scope, pool[0].name);
    if (pool.some((c) => keyOf(c.scope, c.name) !== key || (c.solo && c.file !== pool[0].file))) return 'ambiguous';
    // 헤더를 include 하지 않고 `class Foo;` 로만 알린 class 는 이름이 하나뿐이면 그것이다
    return { key, parts: pool, guesses: yes.length || units.get(file)?.forwards.has(name) ? [] : ['guess.name'] };
  }

  /** 나눠 적은 같은 class 인지 */
  const together = (a: string, x: ClassDecl) => x.file === a || (!x.solo && modules.reach(a, x.file, 'class') === 'yes');
  /** 이름이 같은 다른 파일의 class 는 나눠 적은 같은 class(partial)로 보일 때만 묶는다 */
  const refOf = (c: ClassDecl): ClassRef => ({
    key: keyOf(c.scope, c.name), parts: classAt.get(keyOf(c.scope, c.name))!.filter((x) => together(c.file, x)), guesses: [],
  });

  function* lineage(ref: ClassRef, seen = new Set<string>()): Generator<ClassRef> {
    // class User(models.User) 처럼 부모와 이름이 같을 수 있어 파일까지 본다
    const id = `${ref.key}|${ref.parts[0].file}`;
    if (seen.has(id)) return;
    seen.add(id);
    yield ref;
    for (const part of ref.parts) for (const b of part.bases) {
      const base = findClass(b, part.file, part.scope);
      if (base && base !== 'ambiguous') yield* lineage({ ...base, guesses: [...ref.guesses, ...base.guesses] }, seen);
    }
  }

  function findMethod(ref: ClassRef, name: string, argc: number | undefined, parentsOnly = false): Resolved | undefined {
    let skip = parentsOnly;
    for (const at of lineage(ref)) {
      if (skip) { skip = false; continue; }
      const defs = methods.get(`${at.key}\n${name}`);
      if (defs) {
        // 이름이 같은 다른 파일의 class 메서드가 섞이지 않게, 이 class 선언이 보이는 정의만
        const seen = (want: string) => defs.filter((d) => at.parts.some((p) => (p.file === d.file ? 'yes' : p.solo ? 'no' : modules.reach(d.file, p.file, 'class')) === want));
        const own = seen('yes');
        const near = own.length ? own : seen('maybe');
        const picked = near.length ? pick(near, argc, own.length ? at.guesses : [...at.guesses, 'guess.name']) : undefined;
        if (picked && picked !== 'ambiguous') return picked;
        if (!picked) continue;
      }
      // 본문이 없거나(순수 가상 · interface) 정의가 플랫폼별로 여럿이면 선언한 class 로 잇는다
      const part = at.parts.find((p) => p.protos.has(name));
      if (!part && defs) return 'ambiguous';
      if (part) return { id: part.id!, returns: part.protos.get(name), file: part.file, scope: part.scope, guesses: at.guesses };
    }
    return undefined;
  }

  const scopeOf = (from: CallSite['from']) => (!from ? [] : 'min' in from ? from.scope : [...from.scope, from.name]);
  /** 안쪽부터 바깥쪽까지 지금 들어 있는 class 들 */
  function* enclosing(scope: string[], file: string): Generator<ClassRef> {
    for (let i = scope.length; i > 0; i--) {
      const all = classAt.get(keyOf(scope.slice(0, i)));
      if (!all) continue;
      const seen = all.filter((c) => together(file, c));
      yield { key: keyOf(scope.slice(0, i)), parts: seen.length ? seen : all, guesses: [] };
    }
  }

  /** 값의 class. unknown: 타입을 모름, external: repo 밖 타입 */
  function typeOf(expr: Expr | undefined, file: string, scope: string[]): ClassRef | 'unknown' | 'external' {
    if (!expr) return 'unknown';
    return remember(types, expr, file, scope, 'unknown' as const, () => typeOfNew(expr, file, scope));
  }

  type Memo<T> = { done: WeakMap<Expr, Map<string, T>>; visiting: Set<Expr> };
  const types: Memo<ClassRef | 'unknown' | 'external'> = { done: new WeakMap(), visiting: new Set() };
  const names: Memo<Named | undefined> = { done: new WeakMap(), visiting: new Set() };
  /** 같은 식을 여러 번 풀지 않는다. `a->b()->c()…` 는 한 단계마다 두 갈래라 기억하지 않으면 시간이 2^n 으로 는다 */
  function remember<T>(memo: Memo<T>, expr: Expr, file: string, scope: string[], cut: T, compute: () => T): T {
    const key = `${file}\n${scope.join('\n')}`;
    const known = memo.done.get(expr);
    if (known?.has(key)) return known.get(key)!;
    if (memo.visiting.has(expr) || memo.visiting.size > MAX_DEPTH) return cut;
    memo.visiting.add(expr);
    try {
      const value = compute();
      if (known) known.set(key, value);
      else memo.done.set(expr, new Map([[key, value]]));
      return value;
    } finally {
      memo.visiting.delete(expr);
    }
  }

  /** `a.b.c` 로만 이은 식의 글 */
  const dottedOf = (expr: Expr | undefined): string | undefined => {
    const parts: string[] = [];
    let cur = expr;
    while (cur?.k === 'member') { parts.unshift(cur.name); cur = cur.of; }
    return cur?.k === 'name' ? [cur.name, ...parts].join('.') : undefined;
  };

  function typeOfNew(expr: Expr, file: string, scope: string[]): ClassRef | 'unknown' | 'external' {
    switch (expr.k) {
      case 'self': {
        for (const self of enclosing(scope, file)) return self;
        return 'unknown';
      }
      case 'super': {
        for (const self of enclosing(scope, file)) for (const at of lineage(self)) if (at !== self) return at;
        return 'unknown';
      }
      case 'type': return named(expr.name, file, scope);
      case 'name': {
        if (spec.implicitSelf !== false) for (const self of enclosing(scope, file)) {
          const viaField = fieldType(self, expr.name);
          if (viaField) return viaField;
        }
        const bound = modules.binding?.(file, expr.name);
        const at = bound?.name ? bound.file : file;
        const globals = units.get(at)?.globals;
        const target = bound?.name ?? expr.name;
        if (globals?.has(target)) return typeOf(globals.get(target), at, []);
        const dot = expr.name.lastIndexOf('.');
        if (dot > 0 && !bound) return typeOf({ k: 'member', of: { k: 'name', name: expr.name.slice(0, dot) }, name: expr.name.slice(dot + 1) }, file, scope);
        const cls = findClass(expr.name, file, scope);
        if (cls) return cls === 'ambiguous' ? 'unknown' : cls;
        // 가져왔지만 repo 안에서 못 찾은 이름(np · os)은 밖의 것이다
        return units.get(file)?.bindings.has(expr.name) || spec.typeLike?.test(expr.name) ? 'external' : 'unknown';
      }
      case 'member': {
        // 모듈 안의 전역 객체: crud.user
        const path = modules.binding && dottedOf(expr);
        if (path && modules.binding!(file, path)?.name) return typeOf({ k: 'name', name: path }, file, scope);
        const of = typeOf(expr.of, file, scope);
        if (typeof of === 'string') return of;
        return fieldType(of, expr.name) ?? 'unknown';
      }
      case 'deref': {
        const inner = typeNameOf(expr.of, file, scope);
        return inner ? named(inner.name.replace(/\*$/, ''), inner.file, inner.scope) : typeOf(expr.of, file, scope);
      }
      case 'item': {
        const list = typeNameOf(expr.of, file, scope);
        return list?.name.endsWith('[]') ? named(list.name.slice(0, -2), list.file, list.scope) : 'unknown';
      }
      case 'call': {
        const r = resolve(expr.call, file, scope);
        if (r === 'external') return expr.fallback ? typeOf(expr.fallback, file, scope) : 'external';
        if (r === 'ambiguous') return 'unknown';
        if (r.made) return r.made;
        if (r.returns) return named(r.returns, r.file, r.scope);
        return expr.fallback ? typeOf(expr.fallback, file, scope) : 'unknown';
      }
    }
  }

  /** 값의 타입 이름과 그 이름이 적힌 자리 (컬렉션의 원소 · 스마트 포인터 안의 값을 꺼내려고) */
  function typeNameOf(expr: Expr | undefined, file: string, scope: string[]): Named | undefined {
    if (!expr) return undefined;
    return remember(names, expr, file, scope, undefined, () => {
      const found = writtenType(expr, file, scope);
      return found && expand(found);
    });
  }

  function writtenType(expr: Expr, file: string, scope: string[]): Named | undefined {
    const inField = (ref: ClassRef, name: string) => {
      for (const at of lineage(ref)) {
        const part = at.parts.find((p) => p.fields.has(name));
        if (part) return { at: typeNameOf(part.fields.get(name), part.file, [...part.scope, part.name]) };
      }
      return undefined;
    };
    switch (expr.k) {
      case 'type': return { name: expr.name, file, scope };
      case 'name': {
        if (spec.implicitSelf !== false) for (const self of enclosing(scope, file)) {
          const found = inField(self, expr.name);
          if (found) return found.at;
        }
        return typeNameOf(units.get(file)?.globals.get(expr.name), file, []);
      }
      case 'member': {
        const of = typeOf(expr.of, file, scope);
        if (typeof of !== 'string') return inField(of, expr.name)?.at;
        // dictionary.Values 의 원소는 dictionary 의 원소와 같다
        const list = expr.name === 'Values' ? typeNameOf(expr.of, file, scope) : undefined;
        return list?.name.endsWith('[]') ? list : undefined;
      }
      case 'item': case 'deref': {
        const outer = typeNameOf(expr.of, file, scope);
        const mark = expr.k === 'item' ? '[]' : '*';
        if (outer?.name.endsWith(mark)) return { ...outer, name: outer.name.slice(0, -mark.length) };
        return expr.k === 'deref' ? outer : undefined;
      }
      case 'call': {
        const r = resolve(expr.call, file, scope);
        if (r === 'external') return typeNameOf(expr.fallback, file, scope);
        if (typeof r === 'string') return undefined;
        if (r.returns) return { name: r.returns, file: r.file, scope: r.scope };
        return r.made ? undefined : typeNameOf(expr.fallback, file, scope);
      }
      default: return undefined;
    }
  }

  function named(name: string, file: string, scope: string[]): ClassRef | 'unknown' | 'external' {
    const cls = findClass(name, file, scope);
    return cls === 'ambiguous' ? 'unknown' : cls ?? 'external';
  }

  function fieldType(ref: ClassRef, name: string): ClassRef | 'unknown' | 'external' | undefined {
    for (const at of lineage(ref)) {
      const part = at.parts.find((p) => p.fields.has(name));
      if (part) return typeOf(part.fields.get(name), part.file, [...part.scope, part.name]);
    }
    return undefined;
  }

  const make = (ref: ClassRef): Resolved => {
    // 나눠 적은 class 는 상속 · 필드를 적은 본체 쪽으로
    const weight = (c: ClassDecl) => c.bases.length + c.fields.size + c.protos.size;
    const main = ref.parts.reduce((a, b) => (weight(b) > weight(a) ? b : a));
    return { id: main.id!, file: main.file, scope: main.scope, guesses: ref.guesses, made: ref };
  };

  /** 보이는 함수 → 보이지 않지만 하나뿐인 함수(추정) */
  function findFunction(name: string, path: string[], argc: number | undefined, file: string, scope: string[]): Resolved | undefined {
    const all = (functions.get(name) ?? []).filter((f) => endsWith(f.scope, path)).map((f) => {
      const seen = fnReach(file, f);
      const open = path.length ? 'yes' : unqualified(f, file, scope);
      return { f, r: seen === 'no' || open === 'no' ? 'no' : seen === 'yes' && open === 'yes' ? 'yes' : 'maybe' };
    });
    const yes = all.filter((x) => x.r === 'yes').map((x) => x.f);
    let pool = yes.length ? yes : all.filter((x) => x.r === 'maybe').map((x) => x.f);
    if (!pool.length) return undefined;
    pool = nearest(pool, (f) => near(f.scope, scope));
    if (pool.some((f) => f.file === file)) pool = pool.filter((f) => f.file === file);
    return pick(pool, argc, yes.length ? [] : ['guess.name']);
  }

  /** 확장 메서드: 인자 수가 맞고, 아는 수신자 타입이면 `this` 타입과 같을 때만. 수신자를 모르면 추정 */
  function extension(call: CallRef, on: ClassRef | 'unknown' | 'external', file: string, scope: string[]): Resolved | undefined {
    const { argc } = call;
    const fit = extensions.get(call.name)?.filter((f) => (argc === undefined || (argc + 1 >= f.min && argc + 1 <= f.max)) && modules.reach(file, f.file, 'fn') === 'yes');
    if (!fit?.length) return undefined;
    const written = typeNameOf(call.on, file, scope);
    const last = (n: string) => n.split('::').at(-1)!;
    const same = fit.filter((f) => {
      const want = f.extension!;
      if (!want) return true;
      if (on !== 'unknown' && on !== 'external') {
        const target = findClass(want, f.file, f.scope);
        if (target) return target !== 'ambiguous' && [...lineage(on)].some((at) => at.key === target.key);
        // repo 밖 타입을 받으면 그것을 상속한 class 여야 한다
        return [...lineage(on)].some((at) => at.parts.some((p) => p.bases.some((b) => last(b) === last(want) && !findClass(b, p.file, p.scope))));
      }
      // 이름만 같은 repo 안 class 를 받는 메서드는 밖의 타입에 쓰지 못한다
      if (!written || (on === 'external' && want !== '[]' && findClass(want, f.file, f.scope))) return false;
      return want === '[]' ? written.name.endsWith('[]') : last(want) === last(written.name);
    });
    if (same.length) return pick(same, undefined, []);
    // 둘 다 repo 밖 타입이면 상속 관계를 모른다 (ServiceCollection 은 IServiceCollection 이다). 컬렉션 · 기본 타입은 안다
    const related = written && !/\[\]$|^System\./.test(written.name) && fit.filter((f) => !/\[\]$|^System\./.test(f.extension!) && !classes.has(last(f.extension!)));
    if (on === 'external' && related && related.length && !spec.commonMembers.has(call.name)) return pick(related, undefined, ['guess.name']);
    // Math.Truncate(d) 의 Math 는 값이 아니라 타입이다
    if (written || typeof on !== 'string' || (on === 'external' && call.on?.k === 'name') || spec.commonMembers.has(call.name)) return undefined;
    return pick(fit, undefined, ['guess.name']);
  }

  function resolve(call: CallRef, file: string, scope: string[]): Resolved {
    const { name, argc } = call;
    if (call.form === 'new') {
      const cls = findClass(name, file, scope);
      return !cls ? 'external' : cls === 'ambiguous' ? cls : make(cls);
    }
    if (call.form === 'plain') {
      const path = call.path ?? [];
      if (call.handed) {
        for (const self of enclosing(scope, file)) {
          const m = findMethod(self, name, undefined);
          if (m) return m;
        }
        return 'external';
      }
      if (call.global && !path.length) {
        // ::send() 는 같은 class 의 send 가 아니라 전역 함수다
        const all = (functions.get(name) ?? []).filter((f) => !f.scope.length).map((f) => ({ f, r: fnReach(file, f) }));
        const yes = all.filter((x) => x.r === 'yes');
        const pool = yes.length ? yes : all.filter((x) => x.r === 'maybe');
        return pool.length ? pick(pool.map((x) => x.f), argc, yes.length ? [] : ['guess.name']) : 'external';
      }
      if (path.length) {
        const outer = findClass(path.at(-1)!, file, scope, path.slice(0, -1));
        if (outer === 'ambiguous') return outer;
        const m = outer && findMethod(outer, name, argc);
        if (m) return m;
      } else {
        const bound = modules.binding?.(file, name);
        if (bound) {
          const target = bound.name ?? name;
          const defs = (functions.get(target) ?? []).filter((f) => f.file === bound.file);
          if (defs.length) return pick(defs, argc, []);
        }
        if (spec.implicitSelf !== false) for (const self of enclosing(scope, file)) {
          const m = self.parts[0].name !== name ? findMethod(self, name, argc) : undefined;
          if (m) return m;
        }
      }
      if (!path.length) for (const at of modules.statics?.(file) ?? units.get(file)!.statics) {
        const cls = findClass(at, file, scope);
        const m = cls && cls !== 'ambiguous' ? findMethod(cls, name, argc) : undefined;
        if (m) return m;
      }
      const fn = findFunction(name, path, argc, file, scope);
      if (fn) return fn;
      const cls = findClass(name, file, scope, path);
      return !cls ? 'external' : cls === 'ambiguous' ? cls : make(cls);
    }
    // 모듈.함수() · 모듈.Class(). __init__ 의 재수출도 따라간다
    const module = modules.binding ? dottedOf(call.on) : undefined;
    const via = module ? modules.binding!(file, module) : undefined;
    if (via && !via.name) {
      const to = modules.binding!(file, `${module}.${name}`);
      const defs = to?.name ? (functions.get(to.name) ?? []).filter((f) => f.file === to.file) : [];
      if (defs.length) return pick(defs, argc, []);
      const cls = to?.name ? (classes.get(to.name) ?? []).find((c) => c.file === to.file && !c.scope.length) : undefined;
      return cls ? make(refOf(cls)) : 'external';
    }
    if (call.on?.k === 'super') {
      for (const self of enclosing(scope, file)) return findMethod(self, name, argc, true) ?? 'external';
      return 'external';
    }
    const on = typeOf(call.on, file, scope);
    if (on !== 'unknown') {
      const own = on === 'external' ? undefined : findMethod(on, name, argc);
      if (own) return own;
    }
    const added = extension(call, on, file, scope);
    if (added) return added;
    if (on !== 'unknown') return 'external';
    // 타입을 모르는 값: 그 이름의 메서드를 가진 class 가 하나뿐일 때만 (표준 라이브러리에 흔한 이름은 빼고)
    if (spec.commonMembers.has(name)) return 'external';
    const defs = (methodsByName.get(name) ?? []).filter((d) => modules.related?.(file, d.file) ?? true);
    if (!defs.length) return 'external';
    if (new Set(defs.map((d) => keyOf(d.scope))).size > 1) return 'ambiguous';
    return pick(defs, argc, ['guess.name']);
  }

  return { resolve: (call: CallSite, file: string) => resolve(call, file, scopeOf(call.from)) };
}
