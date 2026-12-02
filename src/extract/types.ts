import { ClassDeclaration, Node, SourceFile, SyntaxKind, ts } from 'ts-morph';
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
  /** 지도에 심볼로 올라간 함수들 (본문 참조를 가장 가까운 심볼 함수에 돌린다) */
  owners: Set<ts.Node>;
}

export const newTypeIndex = (): TypeIndex => ({ decls: new Map(), typeOf: new Map(), refs: [], bases: [], owners: new Set() });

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
  if (!props.length || props.length !== cls.getProperties().length) return;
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
      const optional = p.hasQuestionToken() || !!p.getDecorator('IsOptional') || !!p.getInitializer();
      return { name: p.getName(), ...(type ? { type: clip(type, FIELD_TYPE_MAX) } : {}), ...(optional ? { optional: true } : {}) };
    }),
  };
  types.decls.set(id, d);
  types.typeOf.set(cls.compilerNode, id);
  const parent = cls.getExtends()?.getExpression();
  if (parent && Node.isIdentifier(parent)) types.bases.push({ id, node: parent, args: [] });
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
    if (!base || !d || base === id || d.extends?.includes(base)) continue;
    (d.extends ??= []).push(base);
  }
  return { decls: [...types.decls.values()], uses };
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
