import { CallExpression, MethodDeclaration, Node } from 'ts-morph';
import { declIdOf, TypeIndex } from '../extract/types.js';

/** 보내는 값: 적힌 타입이 있으면 그 TypeDecl id, 객체 리터럴이면 키 목록 (spread 가 있으면 open) */
export interface Payload {
  type?: string;
  keys?: string[];
  open?: boolean;
}

/** 호출 쪽이 보내고(body · query) 기대하는(response) 모양. response.guess: 타입 인자가 아니라 결과 캐스트로 짐작 */
export interface CallPayloads {
  body?: Payload;
  query?: Payload;
  response?: { type: string; guess?: boolean };
}

/** 처리 함수의 @Body · @Query 매개변수 타입과 반환 타입 (TypeDecl id) */
export interface RoutePayloads {
  body?: string;
  query?: string;
  response?: string;
}

const WRAPPER_TYPES = new Set(['Promise', 'Observable', 'Array', 'ReadonlyArray']);

/** `Promise<X[]>` · `Observable<X>` · `X[]` 를 벗겨 X 의 TypeDecl id */
export function typeIdOf(node: Node | undefined, types: TypeIndex): string | undefined {
  let cur = node;
  for (let i = 0; cur && i < 4; i++) {
    if (Node.isParenthesizedTypeNode(cur)) cur = cur.getTypeNode();
    else if (Node.isArrayTypeNode(cur)) cur = cur.getElementTypeNode();
    else if (Node.isTypeReference(cur) && WRAPPER_TYPES.has(cur.getTypeName().getText())) cur = cur.getTypeArguments()[0];
    else break;
  }
  return cur && Node.isTypeReference(cur) ? declIdOf(cur.getTypeName(), types) : undefined;
}

/** 객체 리터럴(또는 그것으로 초기화한 const) · `x as T` · 타입을 적은 변수 */
export function payloadOf(node: Node | undefined, types: TypeIndex): Payload | undefined {
  if (!node) return undefined;
  if (Node.isAsExpression(node) || Node.isSatisfiesExpression(node)) {
    const type = typeIdOf(node.getTypeNode(), types);
    return type ? { type } : payloadOf(node.getExpression(), types);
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
    if (decl && (Node.isVariableDeclaration(decl) || Node.isParameterDeclaration(decl))) {
      const type = typeIdOf(decl.getTypeNode(), types);
      if (type) return { type };
      const init = Node.isVariableDeclaration(decl) ? decl.getInitializer() : undefined;
      if (init && (Node.isObjectLiteralExpression(init) || Node.isAsExpression(init))) return payloadOf(init, types);
    }
  }
  return undefined;
}

/**
 * 응답 타입: `axios.get<T>()` 의 타입 인자, 없으면 `const { data } = await axios.get(…)` · `const res = await …` 로
 * 받은 변수에서 시작하는 `… as T` 캐스트 (같은 함수 안, 짐작)
 */
export function responseOf(call: CallExpression, types: TypeIndex): CallPayloads['response'] {
  const arg = typeIdOf(call.getTypeArguments()[0], types);
  if (arg) return { type: arg };
  let cur: Node = call;
  while (Node.isAwaitExpression(cur.getParent()!) || Node.isParenthesizedExpression(cur.getParent()!)) cur = cur.getParent()!;
  const decl = cur.getParent();
  if (!decl || !Node.isVariableDeclaration(decl) || decl.getInitializer() !== cur) return undefined;
  const nameNode = decl.getNameNode();
  const names = new Set<string>(Node.isIdentifier(nameNode) ? [nameNode.getText()] : []);
  if (Node.isObjectBindingPattern(nameNode)) for (const el of nameNode.getElements()) names.add(el.getName());
  if (!names.size) return undefined;
  const fn = call.getFirstAncestor((a) => Node.isFunctionLikeDeclaration(a));
  if (!fn) return undefined;
  for (const as of fn.getDescendants().filter(Node.isAsExpression)) {
    if (!names.has(rootName(as.getExpression()) ?? '')) continue;
    const type = typeIdOf(as.getTypeNode(), types);
    if (type) return { type, guess: true };
  }
  return undefined;
}

function rootName(node: Node): string | undefined {
  let cur = node;
  while (Node.isPropertyAccessExpression(cur) || Node.isElementAccessExpression(cur) || Node.isNonNullExpression(cur) || Node.isParenthesizedExpression(cur)) {
    cur = cur.getExpression();
  }
  return Node.isIdentifier(cur) ? cur.getText() : undefined;
}

/** NestJS 처리 함수: `@Body() dto: CreateDto` · `@Query() q: ListQuery` · 반환 타입 */
export function routePayloadsOf(method: MethodDeclaration, types: TypeIndex): RoutePayloads {
  const out: RoutePayloads = {};
  for (const p of method.getParameters()) {
    for (const dec of p.getDecorators()) {
      // @Body('name') 처럼 한 필드만 받는 것은 DTO 가 아니다
      if (dec.getArguments().length) continue;
      const key = dec.getName() === 'Body' ? 'body' : dec.getName() === 'Query' ? 'query' : undefined;
      const type = key && typeIdOf(p.getTypeNode(), types);
      if (key && type) out[key] = type;
    }
  }
  const response = typeIdOf(method.getReturnTypeNode(), types);
  if (response) out.response = response;
  return out;
}
