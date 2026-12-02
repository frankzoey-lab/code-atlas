import { ClassDeclaration, Node, SourceFile, SyntaxKind, ts } from 'ts-morph';
import { flatFields } from '../analyze/typeDups.js';
import { TypeDecl, TypeField, TypeUse } from '../graph.js';

export interface TypeIndex {
  decls: Map<string, TypeDecl>;
  /** 선언(compiler node) → TypeDecl id */
  typeOf: Map<ts.Node, string>;
  /** 모든 파일을 모은 뒤 푸는 타입 참조 */
  refs: { by: string; role: TypeUse['role']; node: Node; owner?: Node }[];
  /** extends · intersection 으로 가져온 타입 참조 */
  /** args: `Omit<User, 'id'>` 처럼 lib 제네릭이면 그 타입 인자에서 원본을 찾는다 */
  bases: { id: string; node: Node; args: Node[] }[];
  /** `extends PartialType(X)` 처럼 DTO 변환 함수로 만든 class */
  mapped: { id: string; expr: Node }[];
  /** 지도에 심볼로 올라간 함수들 (본문 참조를 가장 가까운 심볼 함수에 돌린다) */
  owners: Set<ts.Node>;
}

export const newTypeIndex = (): TypeIndex => ({ decls: new Map(), typeOf: new Map(), refs: [], bases: [], mapped: [], owners: new Set() });

const FIELD_TYPE_MAX = 80;
const TEXT_MAX = 160;

const clip = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ');
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

/** interface · type alias · enum 을 모은다. 필드만 가진 class(DTO)는 collectSymbols 가 addClassType 으로 넣는다 */
export function collectTypes(file: SourceFile, rel: string, feature: string, types: TypeIndex, docOf: (n: Node) => string | undefined) {
  const add = (decl: Node, name: string, kind: TypeDecl['kind'], exported: boolean): TypeDecl => {
    const base = `t:${rel}#${name}`;
    const id = types.decls.has(base) ? `${base}~${decl.getStartLineNumber()}` : base;
    const d: TypeDecl = { id, name, kind, path: rel, line: decl.getStartLineNumber(), feature, exported, doc: docOf(decl), fields: [] };
    types.decls.set(id, d);
    types.typeOf.set(decl.compilerNode, id);
    return d;
  };

  for (const decl of file.getInterfaces()) {
    const d = add(decl, decl.getName(), 'interface', decl.isExported());
    d.fields = membersOf(decl.getProperties(), d.id, types);
    for (const base of decl.getExtends()) types.bases.push({ id: d.id, node: base.getExpression(), args: base.getTypeArguments() });
  }

  for (const decl of file.getTypeAliases()) {
    const d = add(decl, decl.getName(), 'type', decl.isExported());
    const node = decl.getTypeNode();
    if (!node) continue;
    // { … } · A & { … } 는 필드로, 나머지(union · 함수 · mapped)는 본문 텍스트로
    const parts = Node.isIntersectionTypeNode(node) ? node.getTypeNodes() : [node];
    if (parts.every((p) => Node.isTypeLiteral(p) || Node.isTypeReference(p)) && parts.some(Node.isTypeLiteral)) {
      for (const p of parts) {
        if (Node.isTypeLiteral(p)) d.fields.push(...membersOf(p.getProperties(), d.id, types));
        else types.bases.push({ id: d.id, node: p.getTypeName(), args: p.getTypeArguments() });
      }
    } else {
      d.text = clip(node.getText(), TEXT_MAX);
      types.refs.push({ by: d.id, role: 'field', node });
    }
  }

  for (const decl of file.getEnums()) {
    const d = add(decl, decl.getName(), 'enum', decl.isExported());
    d.fields = decl.getMembers().map((m) => {
      const init = m.getInitializer()?.getText();
      return { name: m.getName(), ...(init ? { type: clip(init, FIELD_TYPE_MAX) } : {}) };
    });
  }
}

/** 메서드 없이 필드만 가진 class (DTO · entity) 를 타입으로도 싣는다 */
export function addClassType(cls: ClassDeclaration, rel: string, feature: string, nodeId: string, types: TypeIndex, docOf: (n: Node) => string | undefined) {
  if (cls.getMethods().length) return;
  const props = cls.getProperties().filter((p) => !isFunctionInit(p.getInitializer()));
  const parent = cls.getExtends()?.getExpression();
  // class UpdateDto extends PartialType(CreateDto) {} 는 필드가 없어도 타입이다
  const mapped = parent && Node.isCallExpression(parent) && MAPPED_TYPES.has(parent.getExpression().getText()) ? parent : undefined;
  if ((!props.length && !mapped) || props.length !== cls.getProperties().length) return;
  // class-validator 데코레이터가 붙은 요청 DTO 에서만 기본값을 '안 보내도 됨'으로 본다 (응답 DTO · entity 는 아님)
  const validated = props.some((p) => p.getDecorators().some((dec) => VALIDATORS.test(dec.getName())));
  const name = cls.getName() ?? 'default';
  const base = `t:${rel}#${name}`;
  const id = types.decls.has(base) ? `${base}~${cls.getStartLineNumber()}` : base;
  const d: TypeDecl = {
    id, name, kind: 'class', path: rel, line: cls.getStartLineNumber(), feature, exported: cls.isExported(), doc: docOf(cls), node: nodeId,
    fields: props.map((p) => {
      const typeNode = p.getTypeNode();
      if (typeNode) types.refs.push({ by: id, role: 'field', node: typeNode });
      const type = typeNode?.getText() ?? p.getInitializer()?.getText();
      // `?` 말고도 class-validator 의 @IsOptional() · 기본값이 있으면 안 보내도 된다
      const optional = p.hasQuestionToken() || !!p.getDecorator('IsOptional') || (validated && !!p.getInitializer());
      return { name: p.getName(), ...(type ? { type: clip(type, FIELD_TYPE_MAX) } : {}), ...(optional ? { optional: true } : {}) };
    }),
  };
  types.decls.set(id, d);
  types.typeOf.set(cls.compilerNode, id);
  if (parent && (Node.isIdentifier(parent) || Node.isPropertyAccessExpression(parent))) types.bases.push({ id, node: parent, args: [] });
  // Mixin(Base) 처럼 mapped 가 아닌 호출로 만든 부모는 필드를 모른다
  else if (parent && !mapped) d.unresolved = true;
  if (mapped) types.mapped.push({ id, expr: mapped });
}

/** class-validator · class-transformer 데코레이터 (@Column · @ApiProperty 는 아님) */
const VALIDATORS = /^(Is[A-Z]\w*|Validate\w*|Min\w*|Max\w*|Length|Matches|Array\w+|Allow|Equals|NotEquals|Contains|NotContains|Type|Transform)$/;

/** @nestjs/mapped-types · @nestjs/swagger 의 DTO 변환 */
const MAPPED_TYPES = new Set(['PartialType', 'OmitType', 'PickType', 'IntersectionType']);

/**
 * `PartialType(OmitType(CreateDto, ['id']))` 를 필드로 푼다. 가져온 필드는 이 타입의 필드로 싣고
 * (Partial 이면 optional), 원본은 `from` 에 남긴다
 */
function resolveMapped(types: TypeIndex) {
  const done = new Set<string>();
  const visiting = new Set<string>();
  const jobs = new Map(types.mapped.map((m) => [m.id, m]));
  // 가져온 타입(extends)의 mapped 부터 풀어야 flatFields 가 빈 필드를 읽지 않는다
  const resolve = (id: string) => {
    const d = types.decls.get(id);
    if (!d || done.has(id) || visiting.has(id)) return;
    visiting.add(id);
    for (const b of d.extends ?? []) resolve(b);
    const job = jobs.get(id);
    if (job) {
      const from = new Set<string>();
      const got = evalMapped(job.expr, from);
      const own = new Set(d.fields.map((f) => f.name));
      d.fields = [...[...(got?.values() ?? [])].filter((f) => !own.has(f.name)), ...d.fields];
      if (from.size) d.from = [...from];
      if (!got || [...from].some((f) => types.decls.get(f)?.unresolved)) d.unresolved = true;
    }
    if (d.extends?.some((b) => types.decls.get(b)?.unresolved)) d.unresolved = true;
    visiting.delete(id);
    done.add(id);
  };
  const fieldsOfDecl = (id: string): Map<string, TypeField> => {
    resolve(id);
    return flatFields(types.decls.get(id)!, types.decls);
  };
  const evalMapped = (expr: Node, from: Set<string>): Map<string, TypeField> | undefined => {
    if (Node.isIdentifier(expr)) {
      const id = declIdOf(expr, types);
      if (!id) return undefined;
      from.add(id);
      return fieldsOfDecl(id);
    }
    if (!Node.isCallExpression(expr)) return undefined;
    const [first, ...rest] = expr.getArguments();
    const fn = expr.getExpression().getText();
    if (fn === 'IntersectionType') {
      const out = new Map<string, TypeField>();
      for (const arg of expr.getArguments()) {
        const got = evalMapped(arg, from);
        // 하나라도 못 풀면 필드를 다 모른다
        if (!got) return undefined;
        for (const [k, v] of got) out.set(k, v);
      }
      return out;
    }
    const base = first && evalMapped(first, from);
    if (!base) return undefined;
    if (fn === 'PartialType') return new Map([...base].map(([k, v]) => [k, { ...v, optional: true }]));
    // 키를 모르면(변수 · 계산) 필드도 모른다
    const keys = keysOf(rest[0]);
    if (!keys) return undefined;
    return new Map([...base].filter(([k]) => (fn === 'PickType' ? keys.has(k) : !keys.has(k))));
  };
  // mapped 를 가져다 만든 타입(extends)까지 unresolved 를 물려받게 모두 훑는다
  for (const id of types.decls.keys()) resolve(id);
}

/** `['a', 'b']` · `[…] as const` · 그것으로 초기화한 const 의 문자열 키 */
function keysOf(node: Node | undefined): Set<string> | undefined {
  let cur = node;
  for (let i = 0; cur && i < 4; i++) {
    if (Node.isAsExpression(cur) || Node.isSatisfiesExpression(cur) || Node.isParenthesizedExpression(cur)) cur = cur.getExpression();
    else if (Node.isIdentifier(cur)) {
      let symbol = cur.getSymbol();
      if (symbol?.isAlias()) symbol = symbol.getAliasedSymbol() ?? symbol;
      const decl = symbol?.getDeclarations()[0];
      cur = decl && Node.isVariableDeclaration(decl) ? decl.getInitializer() : undefined;
    } else break;
  }
  if (!cur || !Node.isArrayLiteralExpression(cur)) return undefined;
  const els = cur.getElements();
  if (!els.every((e) => Node.isStringLiteral(e) || Node.isNoSubstitutionTemplateLiteral(e))) return undefined;
  return new Set(els.map((e) => (e as unknown as { getLiteralValue(): string }).getLiteralValue()));
}

function isFunctionInit(init: Node | undefined): boolean {
  return !!init && (Node.isArrowFunction(init) || Node.isFunctionExpression(init));
}

function membersOf(props: Node[], by: string, types: TypeIndex): TypeField[] {
  const fields: TypeField[] = [];
  for (const p of props) {
    if (!Node.isPropertySignature(p)) continue;
    const typeNode = p.getTypeNode();
    if (typeNode) types.refs.push({ by, role: 'field', node: typeNode });
    fields.push({
      name: p.getName(),
      ...(typeNode ? { type: clip(typeNode.getText(), FIELD_TYPE_MAX) } : {}),
      ...(p.hasQuestionToken() ? { optional: true } : {}),
    });
  }
  return fields;
}

/** 함수의 매개변수 · 반환 type node 를 사용처 후보로 남긴다. component 의 첫 매개변수는 props */
export function addFunctionRefs(fn: Node, by: string, isComponent: boolean, types: TypeIndex) {
  if (!Node.isFunctionLikeDeclaration(fn)) return;
  fn.getParameters().forEach((p, i) => {
    const node = p.getTypeNode();
    if (node) types.refs.push({ by, role: isComponent && i === 0 ? 'props' : 'param', node });
  });
  const ret = fn.getReturnTypeNode();
  if (ret) types.refs.push({ by, role: 'return', node: ret });
  // 본문 안 `as T` · `const x: T` · `useQuery<T>`. 안쪽 함수가 심볼이면 그 함수 몫, 아니면(콜백) 이 함수 몫
  types.owners.add(fn.compilerNode);
  const body = Node.isBodyable(fn) || Node.isBodied(fn) ? fn.getBody() : undefined;
  if (body) types.refs.push({ by, role: 'local', node: body, owner: fn });
}

/** 모든 파일을 모은 뒤 참조를 TypeDecl id 로 푼다 */
export function resolveTypes(types: TypeIndex): { decls: TypeDecl[]; uses: TypeUse[] } {
  const seen = new Set<string>();
  const uses: TypeUse[] = [];
  for (const { by, role, node, owner } of types.refs) {
    const refs = Node.isTypeReference(node) ? [node] : [];
    refs.push(...node.getDescendantsOfKind(SyntaxKind.TypeReference));
    for (const ref of refs) {
      if (owner && ref.getFirstAncestor((a) => types.owners.has(a.compilerNode)) !== owner) continue;
      const type = declIdOf(ref.getTypeName(), types);
      if (!type || type === by) continue;
      const key = `${type}|${by}|${role}`;
      if (seen.has(key)) continue;
      seen.add(key);
      uses.push({ type, by, role });
    }
  }
  for (const { id, node, args } of types.bases) {
    const first = args[0];
    const base = declIdOf(node, types) ?? (first && Node.isTypeReference(first) ? declIdOf(first.getTypeName(), types) : undefined);
    const d = types.decls.get(id);
    // 지도 밖(패키지 · lib) 타입에서 가져온 필드는 모른다. 메서드만 있는 부모(TypeORM BaseEntity 등)는 필드를 더하지 않는다
    if (d && !base && (first && Node.isTypeReference(first) ? true : addsFields(node))) d.unresolved = true;
    if (!base || !d || base === id || d.extends?.includes(base)) continue;
    (d.extends ??= []).push(base);
  }
  resolveMapped(types);
  return { decls: [...types.decls.values()], uses };
}

/** 부모 타입이 인스턴스 필드를 가질 수 있는지 (선언을 못 찾으면 모르니 그렇다고 본다) */
function addsFields(node: Node): boolean {
  let symbol = node.getSymbol();
  if (symbol?.isAlias()) symbol = symbol.getAliasedSymbol() ?? symbol;
  const decls = symbol?.getDeclarations() ?? [];
  if (!decls.length) return true;
  return decls.some((decl) => {
    if (Node.isClassDeclaration(decl)) {
      return decl.getProperties().some((p) => !p.isStatic()) || !!decl.getExtends() || decl.getConstructors().some((c) => c.getParameters().some((p) => p.isParameterProperty()));
    }
    if (Node.isInterfaceDeclaration(decl)) return decl.getProperties().length > 0 || decl.getExtends().length > 0;
    // 변수에 담긴 class 식(`const Base = Mixin(…)`) · type alias 등은 모른다
    return true;
  });
}

export function declIdOf(name: Node, types: TypeIndex): string | undefined {
  let symbol = name.getSymbol();
  if (symbol?.isAlias()) symbol = symbol.getAliasedSymbol() ?? symbol;
  for (const decl of symbol?.getDeclarations() ?? []) {
    // `Role.Admin` 같은 enum 멤버 타입은 그 enum 으로
    const owner = Node.isEnumMember(decl) ? decl.getParent() : decl;
    const id = types.typeOf.get(owner.compilerNode);
    if (id) return id;
  }
  return undefined;
}
