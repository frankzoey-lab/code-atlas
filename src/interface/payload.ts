import { CallExpression, MethodDeclaration, Node, SyntaxKind } from 'ts-morph';
import { declIdOf, TypeIndex } from '../extract/types.js';

/** 보내는 값: 적힌 타입이 있으면 그 TypeDecl id, 객체 리터럴이면 키 목록 (spread · 나중에 고침이 있으면 open) */
export interface Payload {
  type?: string;
  keys?: string[];
  open?: boolean;
}

/** 호출 쪽이 보내고(body · query) 기대하는(response) 모양. response.guess: 타입 인자가 아니라 결과 캐스트로 짐작 */
export interface CallPayloads {
  body?: Payload;
  query?: Payload;
  response?: { type: string; array?: boolean; guess?: boolean };
}

/** 처리 함수의 @Body · @Query 매개변수 타입과 반환 타입 (TypeDecl id) */
export interface RoutePayloads {
  body?: string;
  query?: string;
  response?: string;
  /** 반환 타입이 배열 */
  responseArray?: boolean;
}

const WRAPPER_TYPES = new Set(['Promise', 'Observable']);
const ARRAY_TYPES = new Set(['Array', 'ReadonlyArray']);

/** `Promise<X[]>` · `Observable<X>` · `X[]` 를 벗겨 X 의 TypeDecl id (배열이었는지 함께) */
export function typeRefOf(node: Node | undefined, types: TypeIndex): { id: string; array: boolean } | undefined {
  let cur = node;
  let array = false;
  for (let i = 0; cur && i < 4; i++) {
    if (Node.isParenthesizedTypeNode(cur)) cur = cur.getTypeNode();
    else if (Node.isArrayTypeNode(cur)) { array = true; cur = cur.getElementTypeNode(); }
    else if (Node.isTypeReference(cur) && ARRAY_TYPES.has(cur.getTypeName().getText())) { array = true; cur = cur.getTypeArguments()[0]; }
    else if (Node.isTypeReference(cur) && WRAPPER_TYPES.has(cur.getTypeName().getText())) cur = cur.getTypeArguments()[0];
    else break;
  }
  const id = cur && Node.isTypeReference(cur) ? declIdOf(cur.getTypeName(), types) : undefined;
  return id ? { id, array } : undefined;
}

export const typeIdOf = (node: Node | undefined, types: TypeIndex) => typeRefOf(node, types)?.id;

/**
 * 객체 리터럴(또는 그것으로 초기화한 변수) · `x as T` · 타입을 적은 변수.
 * 적힌 타입을 풀지 못하면(`Record<…>` · `any`) 모르는 것으로 둔다 (빈 키로 대조하지 않게)
 */
export function payloadOf(node: Node | undefined, types: TypeIndex): Payload | undefined {
  if (!node) return undefined;
  if (Node.isAsExpression(node) || Node.isSatisfiesExpression(node)) {
    const type = typeIdOf(node.getTypeNode(), types);
    return type ? { type } : undefined;
  }
  if (Node.isParenthesizedExpression(node)) return payloadOf(node.getExpression(), types);
  if (Node.isObjectLiteralExpression(node)) {
    const keys: string[] = [];
    let open = false;
    for (const p of node.getProperties()) {
      if (Node.isSpreadAssignment(p)) open = true;
      else if (Node.isPropertyAssignment(p) && Node.isComputedPropertyName(p.getNameNode())) open = true;
      else if ('getName' in p) keys.push((p as unknown as { getName(): string }).getName().replace(/^['"]|['"]$/g, ''));
    }
    return { keys, ...(open ? { open } : {}) };
  }
  if (Node.isIdentifier(node)) {
    const decl = node.getSymbol()?.getDeclarations()[0];
    if (!decl || !(Node.isVariableDeclaration(decl) || Node.isParameterDeclaration(decl))) return undefined;
    const typeNode = decl.getTypeNode();
    if (typeNode) {
      const type = typeIdOf(typeNode, types);
      return type ? { type } : undefined;
    }
    const init = Node.isVariableDeclaration(decl) ? decl.getInitializer() : undefined;
    if (!init || !(Node.isObjectLiteralExpression(init) || Node.isAsExpression(init))) return undefined;
    const found = payloadOf(init, types);
    // const body = { a }; body.b = 1 처럼 만든 뒤 고치면 키를 다 모른다
    return found?.keys && isMutated(decl) ? { ...found, open: true } : found;
  }
  return undefined;
}

const ASSIGN_OPS = new Set([SyntaxKind.EqualsToken, SyntaxKind.QuestionQuestionEqualsToken, SyntaxKind.BarBarEqualsToken, SyntaxKind.AmpersandAmpersandEqualsToken]);

/** 이 변수의 최상위 키를 만든 뒤 더하거나(`x.k = …` · `x[k] = …`) `Object.assign(x, …)` 로 고치는지 */
function isMutated(decl: Node): boolean {
  const scope = decl.getFirstAncestor((a) => Node.isBlock(a) || Node.isSourceFile(a)) ?? decl.getSourceFile();
  const isThis = (node: Node | undefined) => !!node && Node.isIdentifier(node) && node.getSymbol()?.getDeclarations()[0] === decl;
  return scope.getDescendantsOfKind(SyntaxKind.BinaryExpression).some((b) => {
    const left = b.getLeft();
    return ASSIGN_OPS.has(b.getOperatorToken().getKind())
      && (Node.isPropertyAccessExpression(left) || Node.isElementAccessExpression(left)) && isThis(left.getExpression());
  }) || scope.getDescendantsOfKind(SyntaxKind.CallExpression).some((c) =>
    c.getExpression().getText() === 'Object.assign' && isThis(c.getArguments()[0]));
}

/**
 * 응답 타입: `axios.get<T>()` 의 타입 인자, 없으면 `const { data } = await axios.get(…)` · `const res = await …` 로
 * 받은 그 변수 자체나 `.data` 를 캐스트한 것 (`data as T` · `res.data.data as T`). 호출 뒤, 같은 블록 안에서만 찾는다 (짐작)
 */
export function responseOf(call: CallExpression, types: TypeIndex): CallPayloads['response'] {
  const arg = typeRefOf(call.getTypeArguments()[0], types);
  if (arg) return { type: arg.id, ...(arg.array ? { array: true } : {}) };
  let cur: Node = call;
  while (Node.isAwaitExpression(cur.getParent()!) || Node.isParenthesizedExpression(cur.getParent()!)) cur = cur.getParent()!;
  const decl = cur.getParent();
  if (!decl || !Node.isVariableDeclaration(decl) || decl.getInitializer() !== cur) return undefined;
  const nameNode = decl.getNameNode();
  const bindings = new Set<Node>(Node.isIdentifier(nameNode) ? [decl] : []);
  if (Node.isObjectBindingPattern(nameNode)) for (const el of nameNode.getElements()) bindings.add(el);
  if (!bindings.size) return undefined;
  const block = decl.getFirstAncestor((a) => Node.isBlock(a));
  if (!block) return undefined;
  for (const as of block.getDescendantsOfKind(SyntaxKind.AsExpression)) {
    if (as.getStart() < call.getEnd() || !isDataPath(as.getExpression())) continue;
    // 같은 이름을 가린 콜백 매개변수가 아니라 이 변수인지
    const root = rootOf(as.getExpression());
    if (!root || !root.getSymbol()?.getDeclarations().some((d) => bindings.has(d))) continue;
    const ref = typeRefOf(as.getTypeNode(), types);
    if (ref) return { type: ref.id, ...(ref.array ? { array: true } : {}), guess: true };
  }
  return undefined;
}

/** `x` · `x.data` · `x.data.data` — 응답 전체를 가리키는 식 (`res.data.items` 같은 일부 필드는 아님) */
function isDataPath(node: Node): boolean {
  let cur = node;
  while (Node.isParenthesizedExpression(cur) || Node.isNonNullExpression(cur)) cur = cur.getExpression();
  if (Node.isIdentifier(cur)) return true;
  return Node.isPropertyAccessExpression(cur) && cur.getName() === 'data' && isDataPath(cur.getExpression());
}

function rootOf(node: Node): Node | undefined {
  let cur = node;
  while (Node.isPropertyAccessExpression(cur) || Node.isElementAccessExpression(cur) || Node.isNonNullExpression(cur) || Node.isParenthesizedExpression(cur)) {
    cur = cur.getExpression();
  }
  return Node.isIdentifier(cur) ? cur : undefined;
}

/** NestJS 처리 함수: `@Body() dto: CreateDto` · `@Query() q: ListQuery` · 반환 타입 */
export function routePayloadsOf(method: MethodDeclaration, types: TypeIndex): RoutePayloads {
  const out: RoutePayloads = {};
  for (const p of method.getParameters()) {
    for (const dec of p.getDecorators()) {
      // @Body('name') 처럼 한 필드만 받는 것은 DTO 가 아니다 (@Body(new ValidationPipe()) 는 DTO)
      if (Node.isStringLiteral(dec.getArguments()[0] ?? p)) continue;
      const key = dec.getName() === 'Body' ? 'body' : dec.getName() === 'Query' ? 'query' : undefined;
      const type = key && typeIdOf(p.getTypeNode(), types);
      if (key && type) out[key] = type;
    }
  }
  const response = typeRefOf(method.getReturnTypeNode(), types);
  if (response) {
    out.response = response.id;
    if (response.array) out.responseArray = true;
  }
  return out;
}
