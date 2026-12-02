import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { AtlasGraph } from '../src/graph.js';
import { buildWorkspace, loadWorkspace, matchRoute } from '../src/workspace.js';

const ws = loadWorkspace(resolve(import.meta.dirname, 'fixture-ws/ws.json'));
const HTTP = 'i:http:fe->be';
const SOCK = 'i:sock:fe<->be';

const edge = (g: AtlasGraph, source: string, target: string, kind?: string) =>
  g.edges.find((e) => e.source === source && e.target === target && (!kind || e.kind === kind));
const node = (g: AtlasGraph, id: string) => g.nodes.find((n) => n.id === id);

describe('workspace HTTP', () => {
  let g: AtlasGraph;
  beforeAll(() => {
    g = buildWorkspace(ws);
  });

  it('repo 노드 아래로 각 repo 그래프를 싣고 id 에 repo 이름을 붙인다', () => {
    expect(node(g, 'r:fe')?.kind).toBe('repo');
    expect(node(g, 'fe:f:api/clip.ts')?.parent).toBe('fe:d:api');
    expect(node(g, 'fe:d:api')?.parent).toBe('r:fe');
    expect(node(g, 'be:s:clip/clip.controller.ts#ClipController.read')).toBeTruthy();
  });

  it('상수 객체 · 다른 파일 import · 템플릿으로 만든 URL 을 풀고 쿼리스트링은 버린다', () => {
    expect(edge(g, 'fe:s:api/clip.ts#fetchClip', `${HTTP}:GET /clip/:param`, 'request')).toBeTruthy();
    expect(edge(g, `${HTTP}:GET /clip/:param`, 'be:s:clip/clip.controller.ts#ClipController.read', 'handles')).toBeTruthy();
  });

  it('리터럴 라우트가 param 라우트보다 먼저 맞는다', () => {
    expect(edge(g, 'fe:s:api/clip.ts#fetchTop', `${HTTP}:GET /clip/top2`)).toBeTruthy();
    expect(edge(g, `${HTTP}:GET /clip/top2`, 'be:s:clip/clip.controller.ts#ClipController.top')).toBeTruthy();
  });

  it('axios({ method }) · fetch 옵션의 method 와 @Controller({ path }) 를 읽는다', () => {
    expect(edge(g, `${HTTP}:DELETE /clip/:param`, 'be:s:clip/clip.controller.ts#ClipController.remove')).toBeTruthy();
    expect(edge(g, 'fe:s:api/clip.ts#sendChat', `${HTTP}:POST /chat/messages`)).toBeTruthy();
    expect(edge(g, `${HTTP}:POST /chat/messages`, 'be:s:chat/chat.controller.ts#ChatController.create')).toBeTruthy();
  });

  it('라우트가 없는 호출은 짝 없음, 링크에 없는 base 는 무시한다', () => {
    expect(node(g, `${HTTP}:GET /nowhere`)?.unmatched).toBe(true);
    expect(g.nodes.some((n) => n.kind === 'endpoint' && n.name.includes('share'))).toBe(false);
  });
});

describe('workspace Socket.io', () => {
  let g: AtlasGraph;
  beforeAll(() => {
    g = buildWorkspace(ws);
  });

  it('클라이언트 보내기 → @SubscribeMessage, 서버 emit → 클라이언트 receiveEvent 를 잇는다', () => {
    expect(edge(g, 'fe:s:ui/socket.ts#joinRoom', `${SOCK}:join-room`, 'emit')).toBeTruthy();
    expect(edge(g, `${SOCK}:join-room`, 'be:s:chat/chat.controller.ts#RoomGateway.join', 'listen')).toBeTruthy();
    expect(edge(g, 'be:s:chat/chat.controller.ts#RoomGateway.join', `${SOCK}:user-change`, 'emit')).toBeTruthy();
    expect(edge(g, `${SOCK}:user-change`, 'fe:s:ui/socket.ts#joinRoom', 'listen')).toBeTruthy();
    expect(node(g, `${SOCK}:join-room`)?.unmatched).toBeUndefined();
  });

  it('한쪽에만 있는 이벤트는 짝 없음과 이유를 남긴다', () => {
    expect(node(g, `${SOCK}:only-client-listens`)?.notes).toEqual([{ code: 'note.noEmitter', params: { repo: 'be' } }]);
    expect(node(g, `${SOCK}:only-server-emits`)?.notes).toEqual([{ code: 'note.noListener', params: { repo: 'fe' } }]);
  });
});

describe('workspace 정적 분석 경계', () => {
  let g: AtlasGraph;
  const more = (fn: string) => `fe:s:api/more.ts#${fn}`;
  const to = (fn: string) => g.edges.filter((e) => e.source === more(fn) && e.kind === 'request').map((e) => e.target.replace(`${HTTP}:`, ''));
  beforeAll(() => {
    g = buildWorkspace(ws);
  });

  it('axios.create({ baseURL }) 인스턴스 · axios.request · process.env 구조 분해를 base 로 푼다', () => {
    expect(to('viaInstance')).toEqual(['GET /items']);
    expect(to('viaRequest')).toEqual(['GET /items']);
    expect(to('viaDestructured')).toEqual(['GET /items/list']);
  });

  it('배열 prefix · enum 경로 · 상속 라우트를 읽고, 못 푸는 경로는 라우트로 만들지 않는다', () => {
    expect(edge(g, `${HTTP}:GET /items/list`, 'be:s:items.controller.ts#ItemsController.list')).toBeTruthy();
    expect(node(g, `${HTTP}:GET /items`)?.unmatched).toBeUndefined();
    expect(edge(g, `${HTTP}:GET /items`, 'be:s:items.controller.ts#ItemsController.all')).toBeTruthy();
    expect(edge(g, `${HTTP}:GET /inherited/base`, 'be:s:items.controller.ts#BaseController.base')).toBeTruthy();
  });

  it('경로 전체가 변수인 래퍼는 짝 없음으로 두고, 리터럴 접두가 있으면 그 접두로 맞춘다', () => {
    expect(node(g, `${HTTP}:GET /:param`)?.notes?.[0].code).toBe('note.unresolvedPath');
    expect(to('withQuery')).toEqual(['GET /items']);
  });

  it('다시 대입되는 let 은 첫 값으로 잘못 잇지 않고, 삼항식은 두 갈래를 모두 잇는다', () => {
    expect(to('reassigned')).toEqual([]);
    expect(to('ternary').sort()).toEqual(['GET /inherited/base', 'GET /items/list']);
  });

  it('fetch 의 init 이 변수여도 method 를 읽는다', () => {
    expect(to('fetchWithInit')).toEqual(['POST /chat/messages']);
  });

  it('event 를 매개변수로 넘기는 래퍼(emitAsMaster)의 호출부 리터럴을 보내기로 잡는다', () => {
    expect(edge(g, 'fe:s:ui/role.ts#syncLines', `${SOCK}:space-attribute:lines`, 'emit')).toBeTruthy();
    expect(node(g, `${SOCK}:space-attribute:lines`)?.unmatched).toBeUndefined();
    // 다른 파일에서 import 한 래퍼
    expect(edge(g, 'fe:s:ui/lines.ts#syncAngles', `${SOCK}:space-attribute:angles`, 'emit')).toBeTruthy();
  });

  it('socket.io Manager 이벤트와 ClientProxy.emit 은 socket 이벤트로 잡지 않는다', () => {
    expect(node(g, `${SOCK}:close`)).toBeUndefined();
    expect(node(g, `${SOCK}:order.created`)).toBeUndefined();
  });

  it('엔드포인트에 호출 위치를 남긴다', () => {
    expect(node(g, `${HTTP}:POST /chat/messages`)?.refs?.some((r) => r.startsWith('fe:api/clip.ts:'))).toBe(true);
  });
});

describe('workspace axios 인스턴스 · 선택 경로 · 서버 io', () => {
  let g: AtlasGraph;
  const req = (fn: string) => g.edges.filter((e) => e.source === `fe:s:api/users.ts#${fn}` && e.kind === 'request').map((e) => e.target.replace(`${HTTP}:`, ''));
  beforeAll(() => {
    g = buildWorkspace(ws);
  });

  it('다른 파일에서 import 한 인스턴스와 default export 인스턴스의 baseURL 을 붙이고, 사이에 / 를 넣는다', () => {
    expect(req('listUsers')).toEqual(['GET /v1/users']);
    expect(req('readUser')).toEqual(['GET /v1/users/:param']);
    expect(edge(g, `${HTTP}:GET /v1/users`, 'be:s:users.controller.ts#UsersController.list')).toBeTruthy();
  });

  it(':year?/:month? 변형이 겹쳐도 같은 라우트끼리 모호하다고 보지 않는다', () => {
    expect(req('archive')).toEqual(['GET /v1/archive/:param']);
    expect(node(g, `${HTTP}:GET /v1/archive/:param`)?.unmatched).toBeUndefined();
  });

  it('gateway 의 this.io.emit 은 서버 보내기로 잡는다', () => {
    expect(edge(g, 'be:s:users.controller.ts#PingGateway.ping', `${SOCK}:pong-me`, 'emit')).toBeTruthy();
    expect(node(g, `${SOCK}:pong-me`)?.unmatched).toBeUndefined();
  });
});

describe('workspace 추정 간선', () => {
  let g: AtlasGraph;
  const guesses = (source: string, target: string) => edge(g, source, target)?.guesses;
  beforeAll(() => {
    g = buildWorkspace(ws);
  });

  it('삼항식 갈래 · || 왼쪽으로 고른 URL 은 추정이다', () => {
    expect(guesses('fe:s:api/more.ts#ternary', `${HTTP}:GET /items/list`)).toEqual(['guess.ternary']);
    expect(guesses('fe:s:api/more.ts#ternary', `${HTTP}:GET /inherited/base`)).toEqual(['guess.ternary']);
    expect(guesses('fe:s:api/more.ts#withFallback', `${HTTP}:GET /items/list`)).toEqual(['guess.fallback']);
  });

  it('같은 간선에 확정 호출이 하나라도 있으면 확정이다', () => {
    expect(edge(g, 'fe:s:api/more.ts#mixed', `${HTTP}:GET /items/list`)).toBeTruthy();
    expect(guesses('fe:s:api/more.ts#mixed', `${HTTP}:GET /items/list`)).toBeUndefined();
    expect(guesses('fe:s:api/more.ts#mixed', `${HTTP}:GET /items`)).toEqual(['guess.ternary']);
  });

  it('process.env.X || 기본값 · `${id ?? ""}` 은 추정이 아니다', () => {
    expect(edge(g, 'fe:s:api/more.ts#envDefault', `${HTTP}:GET /items/list`)).toBeTruthy();
    expect(guesses('fe:s:api/more.ts#envDefault', `${HTTP}:GET /items/list`)).toBeUndefined();
    expect(edge(g, 'fe:s:api/more.ts#maybeClip', `${HTTP}:GET /clip/:param`)).toBeTruthy();
    expect(guesses('fe:s:api/more.ts#maybeClip', `${HTTP}:GET /clip/:param`)).toBeUndefined();
  });

  it('삼항식 갈래가 같은 경로로 모이면 추정이 아니고, 풀리지 않아 빠진 갈래가 있으면 추정이다', () => {
    expect(edge(g, 'fe:s:api/more.ts#sameTernary', `${HTTP}:GET /items/list`)).toBeTruthy();
    expect(guesses('fe:s:api/more.ts#sameTernary', `${HTTP}:GET /items/list`)).toBeUndefined();
    expect(guesses('fe:s:api/more.ts#halfTernary', `${HTTP}:GET /items/list`)).toEqual(['guess.ternary']);
  });

  it('라우트 매칭 추정은 호출 → endpoint 에 붙고, endpoint → 처리 함수는 확정이다', () => {
    expect(guesses('fe:s:api/more.ts#withQuery', `${HTTP}:GET /items`)).toEqual(['guess.prefix']);
    expect(guesses('fe:s:api/more.ts#postToChat', `${HTTP}:POST /chat/messages`)).toEqual(['guess.paramToRoute']);
    expect(edge(g, `${HTTP}:POST /chat/messages`, 'be:s:chat/chat.controller.ts#ChatController.create', 'handles')).toBeTruthy();
    expect(guesses(`${HTTP}:POST /chat/messages`, 'be:s:chat/chat.controller.ts#ChatController.create')).toBeUndefined();
    // 갈래 중 하나만 있는 endpoint 도 처리 함수 쪽은 확정
    expect(g.edges.filter((e) => e.kind === 'handles' && e.guesses)).toEqual([]);
  });

  it('getter 는 return 이 여럿일 때만 추정이고, 안쪽 함수의 return 은 세지 않는다', () => {
    expect(guesses('fe:s:api/more.ts#viaBranchyGetter', `${HTTP}:GET /items/list`)).toEqual(['guess.getter']);
    expect(edge(g, 'fe:s:api/more.ts#viaNestedGetter', `${HTTP}:GET /items/list`)).toBeTruthy();
    expect(guesses('fe:s:api/more.ts#viaNestedGetter', `${HTTP}:GET /items/list`)).toBeUndefined();
  });

  it('선언을 따라간 socket 래퍼는 확정, 이름만 보고 고른 래퍼와 그것을 감싼 래퍼는 추정이다', () => {
    expect(guesses('fe:s:ui/socket.ts#joinRoom', `${SOCK}:join-room`)).toBeUndefined();
    expect(guesses(`${SOCK}:pong-me`, 'fe:s:api/users.ts#onPong')).toEqual(['guess.socketWrapper']);
    expect(guesses(`${SOCK}:ping-me`, 'fe:s:api/users.ts#onPing')).toEqual(['guess.socketWrapper']);
  });

  it('래퍼 선언 파일보다 먼저 읽은 파일의 래퍼의 래퍼도 선언을 따라가 확정한다', () => {
    // api/more.ts 가 ui/socket.ts 보다 먼저 읽혀 relay 가 처음엔 이름(sendEvent)으로만 잡힌다
    expect(edge(g, 'fe:s:api/more.ts#relayJoin', `${SOCK}:join-room`, 'emit')).toBeTruthy();
    expect(guesses('fe:s:api/more.ts#relayJoin', `${SOCK}:join-room`)).toBeUndefined();
  });
});

describe('workspace 설정 검증', () => {
  it('repo 이름 중복과 socket 링크 오타를 거절한다', () => {
    expect(() => buildWorkspace({ repos: [{ name: 'a', path: '.' }, { name: 'a', path: '.' }] })).toThrow(/Duplicate repo name|겹칩니다/);
    expect(() => buildWorkspace({ repos: [{ name: 'a', path: '.' }], socket: [{ client: 'a', server: 'b' }] })).toThrow(/socket/i);
  });
});

describe('matchRoute', () => {
  const route = (method: string, path: string) => ({
    handler: path, method, path, segments: path.split('/').filter(Boolean).map((s) => (s.startsWith(':') ? ':param' : s)),
  });
  const call = (method: string, segments: string[]) => ({ owner: 'x', rel: 'a.ts', method, base: 'B', segments, path: '', line: 1 });

  it('메서드 · 세그먼트 수가 다르면 맞추지 않는다', () => {
    expect(matchRoute(call('POST', ['clip', ':param']), [route('GET', '/clip/:uuid')]).route).toBeUndefined();
    expect(matchRoute(call('GET', ['clip']), [route('GET', '/clip/:uuid')]).route).toBeUndefined();
  });

  it('호출이 param 이면 param 라우트를 리터럴 라우트보다 우선한다', () => {
    const routes = [route('GET', '/clip/top2'), route('GET', '/clip/:uuid')];
    expect(matchRoute(call('GET', ['clip', ':param']), routes).route?.path).toBe('/clip/:uuid');
    expect(matchRoute(call('GET', ['clip', 'top2']), routes).route?.path).toBe('/clip/top2');
  });

  it('경로 전체가 변수면 맞추지 않고 이유를 남긴다', () => {
    const r = matchRoute(call('GET', [':param']), [route('GET', '/items')]);
    expect(r.route).toBeUndefined();
    expect(r.reason?.code).toBe('note.unresolvedPath');
  });

  it('리터럴 접두 세그먼트(items*)는 그 접두로 시작하는 라우트와 맞는다', () => {
    const routes = [route('GET', '/items'), route('GET', '/other')];
    expect(matchRoute(call('GET', ['items*']), routes).route?.path).toBe('/items');
  });

  it('접두 세그먼트 · 호출 param ↔ 라우트 리터럴로 맞춘 것은 추정 이유를 남긴다', () => {
    expect(matchRoute(call('GET', ['items*']), [route('GET', '/items')]).guesses).toEqual(['guess.prefix']);
    expect(matchRoute(call('GET', ['clip', ':param']), [route('GET', '/clip/top2')]).guesses).toEqual(['guess.paramToRoute']);
    expect(matchRoute(call('GET', ['clip', 'top2']), [route('GET', '/clip/top2')]).guesses).toBeUndefined();
    expect(matchRoute(call('GET', ['clip', ':param']), [route('GET', '/clip/:uuid')]).guesses).toBeUndefined();
  });

  it('최고점이 같은 라우트가 여럿이면 모호하다고 본다', () => {
    const r = matchRoute(call('GET', ['a', ':param']), [route('GET', '/a/x'), route('GET', '/a/y')]);
    expect(r.route).toBeUndefined();
    expect(r.reason?.code).toBe('note.ambiguous');
  });
});

describe('workspace 타입 대조', () => {
  let g: AtlasGraph;
  beforeAll(() => {
    g = buildWorkspace(ws);
  });
  const of = (fn: string, part: string) =>
    g.types!.contracts!.find((c) => c.call === `fe:s:api/orders.ts#${fn}` && c.part === part);
  const order = (name: string) => `be:t:orders.controller.ts#${name}`;

  it('body: 객체 리터럴 키를 @Body DTO 와 대조한다 (빠진 필수 필드 · DTO 에 없는 키)', () => {
    expect(of('createOrder', 'body')).toMatchObject({
      endpoint: `${HTTP}:POST /orders`, handler: 'be:s:orders.controller.ts#OrdersController.create',
      fe: { keys: ['item', 'count'] }, be: order('CreateOrderDto'), missing: ['qty'], extra: ['count'],
    });
    expect(of('createOrder', 'body')?.guess).toBeUndefined();
  });

  it('PartialType(OmitType(…)) · PickType(…) DTO 는 원본 필드로 푼다 (Partial 이면 모두 optional)', () => {
    expect(of('updateOrder', 'body')).toMatchObject({ fe: { keys: ['qty'] }, be: order('UpdateOrderDto'), missing: [], extra: [] });
    const types = g.types!.decls;
    const update = types.find((d) => d.id === order('UpdateOrderDto'))!;
    expect(update.fields.map((f) => [f.name, !!f.optional])).toEqual([['item', true], ['qty', true], ['memo', true]]);
    expect(update.from).toEqual([order('CreateOrderDto')]);
    expect(types.find((d) => d.id === order('OrderKeyDto'))!.fields.map((f) => f.name)).toEqual(['item']);
  });

  it('mapped 조상이 뒤에 있어도 · `as const` 키도 풀고, 키가 변수면 대조하지 않는다', () => {
    const types = g.types!.decls;
    const fields = (n: string) => types.find((d) => d.id === order(n))!.fields.map((f) => f.name);
    expect(fields('PatchMidDto').sort()).toEqual(['item', 'qty']);
    expect(fields('OrderNoNoteDto')).toEqual(['item', 'qty']);
    expect(types.find((d) => d.id === order('OrderDynDto'))!.unresolved).toBe(true);
    expect(of('createOrderDyn', 'body')).toBeUndefined();
    // class-validator 데코레이터가 없는 entity 의 기본값은 선택이 아니다
    expect(types.find((d) => d.id === order('OrderEntity'))!.fields.find((f) => f.name === 'status')?.optional).toBeUndefined();
  });

  it('비교 · 복합 대입은 고친 것이 아니고, axios 의 { data, params } 는 body 다', () => {
    expect(of('createOrderChecked', 'body')).toMatchObject({ fe: { keys: ['item', 'qty'] }, missing: [], extra: [] });
    expect(of('createOrderChecked', 'body')?.fe.open).toBeUndefined();
    expect(of('createOrderEnvelope', 'body')).toMatchObject({ fe: { keys: ['data', 'params'] }, missing: ['item', 'qty'] });
  });

  it('spread 가 있으면 빠진 필드는 모른다 (짐작)', () => {
    expect(of('createOrderLoose', 'body')).toMatchObject({ fe: { keys: ['item', 'qty'], open: true }, missing: [], extra: [], guess: true });
  });

  it('query: config 의 params 키를 @Query 타입과, 응답: 타입 인자를 반환 타입(Promise<X[]> 벗김)과', () => {
    expect(of('listOrders', 'query')).toMatchObject({ fe: { keys: ['page'] }, be: order('ListOrdersQuery'), missing: [], extra: [] });
    expect(of('listOrders', 'response')).toMatchObject({ fe: { type: 'fe:t:api/orders.ts#OrderLite' }, be: order('OrderDto'), missing: [] });
    expect(of('listOrders', 'response')?.guess).toBeUndefined();
  });

  it('응답: 받은 변수의 `as T` 캐스트로 짐작하고, 반환 타입에 없는 필드를 남긴다', () => {
    expect(of('getOrder', 'response')).toMatchObject({ fe: { type: 'fe:t:api/orders.ts#Order' }, be: order('OrderDto'), missing: ['price'], guess: true });
    expect(of('createOrder', 'response')).toMatchObject({ missing: ['price'], guess: true });
  });

  it('호출 쪽 타입이 선택으로 둔 필수 필드는 maybe 로 · 호출한 줄을 남긴다', () => {
    expect(of('createOrderTyped', 'body')).toMatchObject({ fe: { type: 'fe:t:api/orders.ts#OrderInput' }, missing: [], extra: [], maybe: ['qty'] });
    expect(of('createOrderTyped', 'body')?.line).toBeGreaterThan(1);
  });

  it('풀지 못한 캐스트는 대조하지 않고, 만든 뒤 고친 객체는 키를 다 모른다', () => {
    expect(of('createOrderAny', 'body')).toBeUndefined();
    expect(of('createOrderBuilt', 'body')).toMatchObject({ fe: { keys: ['item'], open: true }, missing: [], guess: true });
  });

  it('응답: 한쪽만 배열이면 array 로 알린다', () => {
    expect(of('firstOrders', 'response')).toMatchObject({ array: { fe: false, be: true } });
    expect(of('listOrders', 'response')?.array).toBeUndefined();
  });

  it('응답: 일부 필드 캐스트 · 같은 이름을 가린 콜백 매개변수 캐스트는 응답으로 보지 않는다', () => {
    expect(of('getOrderPart', 'response')).toBeUndefined();
    expect(of('getOrderShadow', 'response')).toBeUndefined();
  });

  it('umi 에서 가져온 request.post(url, { data, params }) 는 data 를 body 로, 이름만 request 인 axios 인스턴스는 아니다', () => {
    const umi = g.types!.contracts!.find((c) => c.call === 'fe:s:api/umi.ts#createOrderUmi' && c.part === 'body');
    expect(umi).toMatchObject({ fe: { keys: ['item', 'qty'] }, missing: [], extra: [] });
    expect(of('listOrdersUmi', 'body')).toMatchObject({ fe: { keys: ['data', 'params'] } });
  });

  it('umi-request extend(…) 로 만든 wrapper 의 request 도 umi 식, axios.create() 로 만든 request 는 아니다', () => {
    const umi = (fn: string, file = 'umi') => g.types!.contracts!.find((c) => c.call === `fe:s:api/${file}.ts#${fn}` && c.part === 'body');
    expect(umi('createOrderWrapped', 'umiWrap')).toMatchObject({ fe: { keys: ['item', 'qty'] }, missing: [], extra: [] });
    expect(umi('createOrderAxiosNamedRequest')).toMatchObject({ fe: { keys: ['data'] }, extra: ['data'] });
  });

  it('못 푼 mapped 를 가져다 만든 타입 · 인자 하나를 못 푼 IntersectionType 은 대조하지 않고, import 한 키는 푼다', () => {
    const types = g.types!.decls;
    expect(types.find((d) => d.id === order('ChildOfExtDto'))!.unresolved).toBe(true);
    expect(types.find((d) => d.id === order('OrderPagedDto'))!.unresolved).toBe(true);
    // 패키지 타입을 바로 extends 해도 필드를 다 모른다
    expect(types.find((d) => d.id === order('ExtChildDto'))!.unresolved).toBe(true);
    expect(of('createChild', 'body')).toBeUndefined();
    expect(of('createPaged', 'body')).toBeUndefined();
    expect(types.find((d) => d.id === order('OrderNoNote2Dto'))!.fields.map((f) => f.name)).toEqual(['item', 'qty']);
  });

  it('@Body(\'id\') 처럼 필드 하나만 받는 매개변수 · 타입을 모르는 쪽은 대조하지 않는다', () => {
    expect(of('getOrder', 'body')).toBeUndefined();
    expect(g.types!.contracts!.every((c) => c.call.startsWith('fe:s:api/'))).toBe(true);
  });
});
