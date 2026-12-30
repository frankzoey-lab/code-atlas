import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { resolveConfig } from '../src/config.js';
import { extract, extractRepo } from '../src/extract/index.js';
import { AtlasGraph } from '../src/graph.js';
import { prepareLanguages } from '../src/lang/index.js';

const config = resolveConfig({ features: [{ name: 'Src', color: '#112233', include: ['src/**'] }] });
const load = async (name: string) => {
  const repo = resolve(import.meta.dirname, name);
  await prepareLanguages(repo, config);
  return extract({ repo, config });
};
/** `부르는 쪽 -> 대상` 목록 (추정은 뒤에 ?) */
const callsOf = (g: AtlasGraph, source: string) =>
  g.edges.filter((e) => e.kind === 'call' && e.source === source).map((e) => `${e.target}${e.guesses ? ' ?' : ''}`).sort();

describe('C/C++', () => {
  let g: AtlasGraph;
  beforeAll(async () => { g = await load('fixture-cpp'); });
  const node = (id: string) => g.nodes.find((n) => n.id === id);
  const CART = 's:include/shop/cart.h#shop::Cart';
  const cc = (name: string) => `s:src/cart.cc#shop::${name}`;

  it('class · 메서드 · 밖에 정의한 메서드 · 함수를 노드로, 기능 · 폴더 · 주석 · signature 와 함께', () => {
    expect(node(CART)).toMatchObject({ kind: 'class', name: 'Cart', parent: 'f:include/shop/cart.h', doc: 'A shopping cart.' });
    expect(node(`${CART}.Count`)).toMatchObject({ kind: 'method', name: 'Count', parent: CART });
    expect(node(cc('Cart::Total'))).toMatchObject({ kind: 'function', name: 'Cart::Total', feature: 'Src', doc: 'Sum of every price.', signature: '(): int' });
    expect(node('f:src/cart.cc')?.parent).toBe('d:src');
    // 헤더에 선언만 있는 메서드는 노드가 아니다
    expect(node(`${CART}.Total`)).toBeUndefined();
  });

  it('필드 타입 · 스마트 포인터 · 앞서 알린 class 로 메서드 호출을 잇고, 순수 가상 메서드는 선언한 class 로', () => {
    expect(callsOf(g, cc('Cart::Total'))).toEqual([
      `${CART}.Count`, 's:include/shop/store.h#shop::Store', cc('Clamp'), 's:src/logger.h#shop::Logger.Write', 's:src/pricing.cc#shop::Discount',
    ].sort());
  });

  it('static 함수는 자기 파일 것만, overload 는 인자 수로, 상속한 메서드는 부모 것으로', () => {
    expect(callsOf(g, 's:src/pricing.cc#shop::Discount')).toEqual(['s:src/pricing.cc#shop::Clamp']);
    const [one, two] = g.nodes.filter((n) => n.name === 'Cart::Add').map((n) => n.id);
    expect(callsOf(g, one)).toEqual([two]);
    // 지역 std::string 의 length() 는 repo 안 대상이 아니다
    expect(callsOf(g, two)).toEqual(['s:include/shop/store.h#shop::Base.Touch']);
  });

  it('auto · make_unique · 람다 안 호출, using namespace', () => {
    const adds = g.nodes.filter((n) => n.name === 'Cart::Add').map((n) => n.id);
    expect(callsOf(g, 's:src/main.cc#main')).toEqual([CART, 's:src/main.cc#FakeStore', cc('Cart::Total'), ...adds].sort());
  });

  it('타입을 모르면 이름이 하나뿐일 때만 추정으로 잇고, 여럿이면 잇지 않는다', () => {
    expect(callsOf(g, 's:src/main.cc#Drain')).toEqual(['s:src/logger.h#shop::Printer.Flush ?']);
    const { languages } = extractRepo({ repo: resolve(import.meta.dirname, 'fixture-cpp'), config });
    expect(languages).toMatchObject([{ id: 'cpp', files: 7, guessed: 1, ambiguous: 1, broken: 1, skipped: [] }]);
  });

  it('TEST_F 본문은 fixture class 의 메서드를 부른다', () => {
    const test = g.nodes.find((n) => n.name === 'TEST_F(FakeStore, ReturnsId)')!;
    expect(callsOf(g, test.id)).toEqual(['s:src/main.cc#FakeStore.Price']);
  });

  it('class 선언이 없는 정의 · 호출 규약 · 본문의 문법 오류를 만나도 함수를 놓치지 않는다', () => {
    const at = (name: string) => `s:src/legacy.cpp#${name}`;
    // Engine 은 선언이 없지만 `Engine *this` 를 받으므로 class 로 묶는다
    expect(g.nodes.filter((n) => n.path === 'src/legacy.cpp' && n.kind !== 'file').map((n) => [n.kind, n.name, n.line])).toEqual([
      ['class', 'Engine', 3], ['method', 'state', 3], ['method', 'broken', 9], ['method', 'seed', 19],
      ['function', 'core::_anonymous_namespace_::next', 25], ['function', 'Vec::ABS', 31],
    ]);
    expect(callsOf(g, at('Engine.state'))).toEqual([at('Engine.seed')]);
    expect(callsOf(g, at('Engine.broken'))).toContain(at('Engine.seed'));
    // 바깥 이름 없이 부른 ABS 는 모르는 class 의 Vec::ABS 가 아니다
    expect(callsOf(g, at('Engine.seed'))).toEqual([at('core::next')]);
  });

  it('TypeScript 와 섞인 repo 는 한 지도로 합치고, third_party 는 뺀다', () => {
    expect(node('s:tools/run.ts#run')).toBeDefined();
    expect(g.nodes.some((n) => n.path.startsWith('third_party'))).toBe(false);
    expect(g.edges.some((e) => e.kind === 'import' && e.source === 'f:include/shop/cart.h' && e.target === 'f:include/shop/store.h')).toBe(true);
  });

  it('languages 로 읽을 언어를 고른다', () => {
    const repo = resolve(import.meta.dirname, 'fixture-cpp');
    const only = extract({ repo, config: resolveConfig({ languages: ['typescript'] }) });
    expect(only.nodes.filter((n) => n.kind === 'file').map((n) => n.path)).toEqual(['tools/run.ts']);
  });
});

describe('Python', () => {
  let g: AtlasGraph;
  beforeAll(async () => { g = await load('fixture-python'); });
  const SVC = 's:src/shop/services/orders.py#OrderService';
  const REPO = 's:src/shop/repo.py#OrderRepo';
  const PRICE = 's:src/shop/pricing.py#price_of';

  it('class · 메서드 · 함수를 docstring 첫 문단 · signature 와 함께', () => {
    expect(g.nodes.find((n) => n.id === SVC)).toMatchObject({ kind: 'class', doc: 'Places orders.', feature: 'Src' });
    expect(g.nodes.find((n) => n.id === `${SVC}.place`)).toMatchObject({ kind: 'method', signature: '(self, item: str, qty: int = 1): int' });
    // 함수 안의 함수는 노드가 아니라 바깥 함수의 일부다
    expect(g.nodes.some((n) => n.name === 'positive')).toBe(false);
    expect(callsOf(g, `${SVC}._check`)).toEqual(['s:src/shop/services/orders.py#clamp']);
  });

  it('self 필드는 타입 힌트 · 생성 함수의 반환 타입으로, 모듈 함수 · 상속한 메서드 · super() 도 잇는다', () => {
    expect(callsOf(g, `${SVC}.place`)).toEqual([`${SVC}._check`, PRICE, 's:src/shop/repo.py#BaseRepo.touch', `${REPO}.save`].sort());
    expect(callsOf(g, `${REPO}.save`)).toEqual(['s:src/shop/repo.py#BaseRepo.touch']);
    expect(callsOf(g, `${SVC}.default`)).toEqual([REPO, SVC].sort());
  });

  it('__init__ 재수출 · 별칭 · import a.b · property · 컴프리헨션을 따라가고, 모르는 값은 import 로 이어진 class 만 추정', () => {
    expect(callsOf(g, 's:scripts/run.py#job')).toEqual([`${REPO}.purge_all ?`, `${REPO}.save`, `${SVC}.default`, `${SVC}.place`, PRICE].sort());
  });

  it('target= 으로 넘긴 함수, 최상위에서 부른 함수(파일이 부른다)', () => {
    expect(callsOf(g, 's:scripts/run.py#main')).toEqual(['s:scripts/run.py#job']);
    expect(callsOf(g, 'f:scripts/run.py')).toEqual(['s:scripts/run.py#main']);
  });

  it('import 간선은 이미 부르는 파일이면 뺀다', () => {
    const imports = g.edges.filter((e) => e.kind === 'import').map((e) => `${e.source}>${e.target}`);
    expect(imports).toEqual(['f:src/shop/services/__init__.py>f:src/shop/services/orders.py']);
  });
});

describe('C#', () => {
  let g: AtlasGraph;
  beforeAll(async () => { g = await load('fixture-csharp'); });
  const pin = (name: string) => `s:Game/Pin.cs#Game.Pins.${name}`;
  const rack = (name: string) => `s:Game/Rack.cs#Game.Rack.${name}`;

  it('class · interface · 메서드를 XML 주석의 summary · signature 와 함께, Unity 캐시는 뺀다', () => {
    expect(g.nodes.find((n) => n.id === pin('Pin'))).toMatchObject({ kind: 'class', doc: 'One pin. See Rack.' });
    expect(g.nodes.find((n) => n.id === pin('Pin.Hit'))).toMatchObject({ kind: 'method', signature: '(int damage): void' });
    expect(g.nodes.some((n) => n.name === 'Cached')).toBe(false);
  });

  it('partial class · property · overload · 바깥 class 의 static 메서드', () => {
    const LOG = 's:Game/Pin.Log.cs#Game.Pins.Pin.Log';
    expect(callsOf(g, pin('Pin.Hit'))).toEqual([LOG, pin('Shield.Absorb')].sort());
    expect(callsOf(g, `${pin('Pin.Hit')}~22`)).toEqual([pin('Pin.Hit')]);
    expect(callsOf(g, pin('Pin.Marker.Draw'))).toEqual([LOG]);
  });

  it('foreach 원소 · 확장 메서드 · interface · 밖의 타입, GetComponent<T>() · 이벤트 연결', () => {
    // GUI.Label 은 Shield.Label 이 아니다
    expect(callsOf(g, rack('Strike'))).toEqual([`${pin('Pin.Hit')}~22`, pin('IHittable'), pin('Pin'), pin('PinExtensions.IsStanding')].sort());
    expect(callsOf(g, rack('Awake'))).toEqual([rack('OnCleared'), pin('Shield.Absorb')].sort());
  });
});
