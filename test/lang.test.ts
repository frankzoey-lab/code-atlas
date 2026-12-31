import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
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

/** 짧은 소스로 repo 를 만들어 추출한다 */
const inline = async (files: Record<string, string>, raw = {}) => {
  const repo = mkdtempSync(join(tmpdir(), 'atlas-lang-'));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    writeFileSync(join(repo, rel), text);
  }
  const c = resolveConfig(raw);
  await prepareLanguages(repo, c);
  return { repo, config: c, ...extractRepo({ repo, config: c }) };
};

describe('C++ 연결 규칙', () => {
  const calls = async (code: string, from: string) => callsOf((await inline({ 'a.cpp': code })).graph, `s:a.cpp#${from}`).map((c) => c.replace('s:a.cpp#', ''));

  it('::f() 는 전역 함수지 자기 class 의 메서드가 아니다', async () => {
    const code = 'int send(int a, int b) { return a; }\nstruct Sock { void send(int a) {} void flush() { ::send(1, 2); ::close(3); } void close(int) {} };';
    expect(await calls(code, 'Sock.flush')).toEqual(['send']);
  });

  it('스마트 포인터: . 은 포인터 자신, -> · get() · * 는 안의 값', async () => {
    const code = `struct V { void reset() {} void run() {} };
      struct Box { std::unique_ptr<V> v; void a() { v.reset(); } void b() { v->reset(); } void c() { v.get()->run(); } void d() { (*v).run(); } };
      void e() { auto p = std::make_shared<V>(); p.reset(); p->run(); }`;
    expect(await calls(code, 'Box.a')).toEqual([]);
    expect(await calls(code, 'Box.b')).toEqual(['V.reset']);
    expect(await calls(code, 'Box.c')).toEqual(['V.run']);
    expect(await calls(code, 'Box.d')).toEqual(['V.run']);
    expect(await calls(code, 'e')).toEqual(['V', 'V.run']);
  });

  it('타입의 namespace 를 지켜 다른 라이브러리의 같은 이름과 섞지 않는다', async () => {
    const code = 'namespace app { struct Value { void parse() {} }; }\nvoid f() { rapidjson::Value v; v.parse(); }\nvoid g() { app::Value v; v.parse(); }';
    expect(await calls(code, 'f')).toEqual([]);
    expect(await calls(code, 'g')).toEqual(['app::Value.parse']);
  });

  it('using · typedef · namespace 별칭을 푼다', async () => {
    const code = `namespace app { struct Foo { void run() {} }; void helper() {} }
      using FooPtr = std::shared_ptr<app::Foo>; typedef app::Foo* FooRaw; namespace al = app;
      typedef struct node_ { int v; } node;
      void f(FooPtr a) { a->run(); a.reset(); }
      void g(FooRaw a) { a->run(); }
      void h() { al::helper(); al::Foo x; x.run(); }`;
    expect(await calls(code, 'f')).toEqual(['app::Foo.run']);
    expect(await calls(code, 'g')).toEqual(['app::Foo.run']);
    expect(await calls(code, 'h')).toEqual(['app::Foo.run', 'app::helper']);
  });

  it('이름이 대문자인 class · 함수 · 상수를 매크로로 지우지 않는다', async () => {
    const { graph, languages } = await inline({ 'a.cpp': `class HTTP final { public: void get() {} };
      void REQUIRES(int x) { }
      int pick(int k) { int api = VULKAN_API; switch (k) { case RELEASE: return ERROR_DLL; } return api; }` });
    expect(graph.nodes.filter((n) => n.line).map((n) => n.name).sort()).toEqual(['HTTP', 'REQUIRES', 'get', 'pick']);
    expect(languages[0].broken).toBe(0);
  });

  it('if 조건에 든 선언의 호출은 한 번만 세고, 블록 안의 변수는 밖을 가리지 않는다', async () => {
    const { graph } = await inline({ 'a.cpp': 'struct Foo { void run() {} };\nint helper(int a) { return a; }\nvoid f() { if (int x = helper(1)) {} }\nvoid g() { Foo x; { int x = 1; } x.run(); }' });
    expect(graph.edges.find((e) => e.source === 's:a.cpp#f')).toMatchObject({ target: 's:a.cpp#helper', count: 1 });
    expect(callsOf(graph, 's:a.cpp#g')).toEqual(['s:a.cpp#Foo.run']);
  });
});

describe('Python 연결 규칙', () => {
  const run = async (files: Record<string, string>, from: string) => callsOf((await inline(files)).graph, from).map((c) => c.replace('s:', ''));

  it('파일이 다르면 이름이 같아도 다른 class 다', async () => {
    const files = {
      'app/__init__.py': '', 'app/models.py': 'class User:\n    def save(self): pass', 'app/schemas.py': 'class User:\n    a: int\n    b: int\n    def dump(self): pass',
      'app/x.py': 'from . import models, schemas\ndef f():\n    models.User(1)\ndef g(u: models.User):\n    u.save()\n    u.dump()',
    };
    expect(await run(files, 's:app/x.py#f')).toEqual(['app/models.py#User']);
    expect(await run(files, 's:app/x.py#g')).toEqual(['app/models.py#User.save']);
  });

  it('밖의 class 를 상속해 모르는 메서드를 이름만 같은 남의 class 에서 가져오지 않고, 이름이 같은 부모는 따라간다', async () => {
    const files = {
      'a.py': 'from ext import Ext\nclass Handler(Ext):\n    def go(self): self.close_all()', 'b.py': 'class Handler:\n    def close_all(self): pass',
      'base.py': 'class Repo:\n    def q(self): pass\nclass User:\n    def __init__(self): self.repo = Repo()\n    def hi(self): pass',
      'c.py': 'from base import User as BaseUser\nclass User(BaseUser):\n    def go(self):\n        self.hi()\n        self.repo.q()',
    };
    expect(await run(files, 's:a.py#Handler.go')).toEqual([]);
    expect(await run(files, 's:c.py#User.go')).toEqual(['base.py#Repo.q', 'base.py#User.hi']);
  });

  it('안쪽 함수 · 컴프리헨션 · lambda 의 변수는 바깥을 바꾸지 않고, 전역 이름은 self 필드가 아니다', async () => {
    const files = { 'a.py': `class A:
    def run(self): pass
class B:
    def run(self): pass
client = A()
def f():
    c = A()
    def inner(c: B):
        c = B()
    [c for c in range(3)]
    k = lambda c: c
    c.run()
class S:
    def __init__(self): self.client = B()
    def g(self): client.run()` };
    expect(await run(files, 's:a.py#f')).toEqual(['a.py#A', 'a.py#A.run', 'a.py#B']);
    expect(await run(files, 's:a.py#S.g')).toEqual(['a.py#A.run']);
  });

  it('package 안의 옆 파일은 같은 이름의 외부 패키지를 가리지 않는다', async () => {
    const { graph } = await inline({ 'proj/__init__.py': '', 'proj/celery.py': 'from celery import Celery\nfrom proj import tasks\ndef shared_task(f): pass', 'proj/tasks.py': 'from celery import shared_task\n@shared_task\ndef t(): pass' });
    expect(graph.edges.filter((e) => e.source === 'f:proj/tasks.py')).toEqual([]);
  });

  it('모듈을 거친 재수출 함수 · 전역 객체, decorator, 둘째 부모의 super()', async () => {
    const files = {
      'utils/__init__.py': 'from .h import helper', 'utils/h.py': 'def helper(): pass',
      'crud/__init__.py': 'from .u import user', 'crud/u.py': 'class Crud:\n    def get(self): pass\nuser = Crud()',
      'm.py': `import utils, crud
def login(f): return f
@login
def f():
    utils.helper()
    crud.user.get()
class A: pass
class B:
    def other(self): pass
class C(A, B):
    def other(self): super().other()`,
    };
    expect(await run(files, 's:m.py#f')).toEqual(['crud/u.py#Crud.get', 'utils/h.py#helper']);
    expect(await run(files, 'f:m.py')).toEqual(['m.py#login']);
    expect(await run(files, 's:m.py#C.other')).toEqual(['m.py#B.other']);
  });
});

describe('Python 이름 범위', () => {
  const run = async (files: Record<string, string>, from: string) => callsOf((await inline(files)).graph, from).map((c) => c.replace('s:', ''));

  it('함수 안의 import · class 는 그 함수 것이다', async () => {
    const files = {
      'a.py': 'def run(): pass', 'b.py': 'def run(): pass',
      'm.py': `def run(): pass
def x():
    from a import run
    run()
def y():
    from b import run
    run()
def z(): run()
def t1():
    class Fake:
        def go(self): pass
    Fake().go()
def t2():
    class Fake:
        def go(self): pass
    f = Fake()
    f.go()`,
    };
    expect(await run(files, 's:m.py#x')).toEqual(['a.py#run']);
    expect(await run(files, 's:m.py#y')).toEqual(['b.py#run']);
    expect(await run(files, 's:m.py#z')).toEqual(['m.py#run']);
    expect(await run(files, 's:m.py#t1')).toEqual(['m.py#Fake', 'm.py#Fake.go']);
    expect(await run(files, 's:m.py#t2')).toEqual(['m.py#Fake~14', 'm.py#Fake~14.go']);
  });

  it('폴더에서 바로 실행하는 repo 의 옆 파일은 잇고, 외부 패키지를 감싼 파일은 잇지 않는다', async () => {
    expect(await run({ 'app/__init__.py': '', 'app/utils.py': 'def go(): pass', 'app/main.py': 'from utils import go\ndef f(): go()' }, 's:app/main.py#f')).toEqual(['app/utils.py#go']);
    const wrapped = { 'app/redis/client.py': 'from redis import Redis as Base\nclass Redis(Base): pass', 'app/cache.py': 'from redis.client import Redis\ndef f(): Redis()' };
    expect(await run(wrapped, 's:app/cache.py#f')).toEqual([]);
  });
});

describe('C# 연결 규칙', () => {
  const run = async (files: Record<string, string>, from: string) => callsOf((await inline(files)).graph, from).map((c) => c.replace('s:', ''));

  it('확장 메서드는 인자 수와 수신자 타입이 맞을 때만', async () => {
    const files = { 'a.cs': `using System.Collections.Generic;
static class Ext {
  public static bool Contains(this string s, string x, int mode) => true;
  public static void Clear(this Transform t) { }
  public static string Truncate(this string s, int n) => s;
  public static int Total(this IEnumerable<string> xs) => 0;
}
class C {
  List<string> names; Transform tr; string title;
  void Wrong(double d) { names.Contains("a"); names.Clear(); Math.Truncate(d); }
  void Right(object o) { tr.Clear(); title.Truncate(3); names.Total(); o.Prop.Truncate(1); }
}` };
    expect(await run(files, 's:a.cs#C.Wrong')).toEqual([]);
    expect(await run(files, 's:a.cs#C.Right')).toEqual(['a.cs#Ext.Clear', 'a.cs#Ext.Total', 'a.cs#Ext.Truncate']);
  });

  it('global using · using static · using 별칭', async () => {
    const files = {
      'G.cs': 'global using Lib;', 'lib.cs': 'namespace Lib; public class Foo { public void Bar() {} } public static class H { public static void Help() {} } public static class E { public static void Ext(this Foo f) {} }',
      'a.cs': 'using static Lib.H;\nusing Al = Lib.Foo;\nnamespace App;\nclass C { void M(Foo f) { f.Bar(); f.Ext(); } void N() { Help(); var a = new Al(); a.Bar(); } }',
    };
    expect(await run(files, 's:a.cs#App.C.M')).toEqual(['lib.cs#Lib.E.Ext', 'lib.cs#Lib.Foo.Bar']);
    expect(await run(files, 's:a.cs#App.C.N')).toEqual(['lib.cs#Lib.Foo', 'lib.cs#Lib.Foo.Bar', 'lib.cs#Lib.H.Help']);
  });

  it('nameof 는 호출이 아니고, partial 이 아닌 같은 이름의 class 는 합치지 않는다', async () => {
    const files = { 'A/P.cs': 'class Program { static void Main() { Setup(); Log(nameof(Other)); } void Other() {} }', 'B/P.cs': 'class Program { static void Setup() {} }' };
    expect(await run(files, 's:A/P.cs#Program.Main')).toEqual([]);
  });

  it('global using 은 자기 프로젝트에서만 통한다', async () => {
    const files = {
      'A/A.csproj': '', 'B/B.csproj': '', 'A/G.cs': 'global using Logger = A.Logging.Log;\nglobal using static A.Guard;',
      'A/L.cs': 'namespace A { static class Guard { public static void Check(int x) {} } class S { void M() { Check(1); } } } namespace A.Logging { class Log { public static void Info() {} } }',
      'B/L.cs': 'namespace B { class Logger { public static void Info() {} } }', 'B/U.cs': 'namespace B { class S { void M() { Logger.Info(); Check(1); } } }',
    };
    expect(await run(files, 's:B/U.cs#B.S.M')).toEqual(['B/L.cs#B.Logger.Info']);
    expect(await run(files, 's:A/L.cs#A.S.M')).toEqual(['A/L.cs#A.Guard.Check']);
  });

  it('object 를 받는 확장 메서드는 어디나, 밖의 interface 를 받는 것은 추정으로', async () => {
    const files = { 'a.cs': `static class E { public static string ToJson(this object o) => ""; public static void AddApp(this IServiceCollection s) {} }
class C { void M(C c, ServiceCollection s, IServiceCollection i) { c.ToJson(); } void N(ServiceCollection s) { s.AddApp(); } void O(IServiceCollection i) { i.AddApp(); } }` };
    expect(await run(files, 's:a.cs#C.M')).toEqual(['a.cs#E.ToJson']);
    expect(await run(files, 's:a.cs#C.N')).toEqual(['a.cs#E.AddApp ?']);
    expect(await run(files, 's:a.cs#C.O')).toEqual(['a.cs#E.AddApp']);
  });

  it('확장 메서드는 namespace 가 다른 같은 이름의 class 에 잇지 않는다', async () => {
    const { graph } = await inline({
      'a.cs': 'namespace A { public class Base {} }',
      'b.cs': 'namespace B { public class Base {} public static class E { public static void Ext(this Base b) {} } }',
      'k.cs': 'using A;\nnamespace C { class K : Base {} }',
      'l.cs': 'using B;\nnamespace C { class L : Base {} class U { void M(K k) { k.Ext(); } void N(L l) { l.Ext(); } } }',
    });
    expect(callsOf(graph, 's:l.cs#C.U.M')).toEqual([]);
    expect(callsOf(graph, 's:l.cs#C.U.N')).toEqual(['s:b.cs#B.E.Ext']);
  });

  it('LINQ 로 꺼낸 원소 · 제네릭 반환 · 넘긴 메서드', async () => {
    const files = { 'a.cs': `class Foo { public void Bar() {} } class Zed { public void Bar() {} }
class Repo { public T Get<T>() { return default; } }
class C {
  List<Foo> xs; Dictionary<int, Foo> d; Repo repo; Button button;
  void A() { xs.FirstOrDefault(x => true)?.Bar(); }
  void B() { var f = xs.Where(x => true).ToList().First(); f.Bar(); }
  void D() { foreach (var f in d.Values) f.Bar(); }
  void E() { repo.Get<Foo>().Bar(); }
  void F() { button.onClick.AddListener(OnClick); }
  void OnClick() {}
}` };
    for (const m of ['A', 'B', 'D']) expect(await run(files, `s:a.cs#C.${m}`)).toEqual(['a.cs#Foo.Bar']);
    expect(await run(files, 's:a.cs#C.E')).toEqual(['a.cs#Foo.Bar', 'a.cs#Repo.Get']);
    expect(await run(files, 's:a.cs#C.F')).toEqual(['a.cs#C.OnClick']);
  });
});

describe('Python 연결 규칙', () => {
  const pkg = { 'mypkg/__init__.py': '', 'mypkg/core.py': 'def run(): pass', 'tests/t.py': 'from mypkg.core import run\ndef test(): run()' };
  const linked = async (files: Record<string, string>) => callsOf((await inline(files)).graph, 's:tests/t.py#test');

  it('만들어지는 파일(_version · pb2) import 가 빠져 있어도 package 는 repo 안의 것이다', async () => {
    const want = ['s:mypkg/core.py#run'];
    expect(await linked({ ...pkg, 'mypkg/cli.py': 'from mypkg.core import run\nfrom mypkg._version import version' })).toEqual(want);
    // 안에서는 상대 import 만 쓰는 package
    expect(await linked({ ...pkg, 'mypkg/__init__.py': 'from mypkg._version import version', 'mypkg/cli.py': 'from .core import run' })).toEqual(want);
    expect(await linked({ ...pkg, 'mypkg/v.py': 'from mypkg import _version' })).toEqual(want);
    for (const line of ['from mypkg.proto import foo_pb2', 'from mypkg.vendor import six', 'from mypkg._vendor.six import moves', 'from mypkg.speedups import fast']) {
      expect(await linked({ ...pkg, 'mypkg/cli.py': 'from .core import run', 'mypkg/g.py': line, 'other/x.py': 'def run(): pass' })).toEqual(want);
    }
    // 밖에서는 __init__ 의 재수출만 쓴다
    const again = { ...pkg, 'mypkg/__init__.py': 'from .core import run', 'mypkg/fast.py': 'from mypkg.speedups import fast', 'other/x.py': 'def run(): pass' };
    for (const line of ['from mypkg import run', 'from mypkg import core\nrun = core.run']) expect(await linked({ ...again, 'tests/t.py': `${line}\ndef test(): ${line.includes('core') ? 'core.' : ''}run()` })).toEqual(want);
    const { 'mypkg/__init__.py': _, ...namespace } = pkg;
    expect(await linked({ ...namespace, 'mypkg/v.py': 'from mypkg._version import version' })).toEqual(want);
  });

  it('외부 패키지를 감싼 같은 이름의 파일은 그 패키지로 잇지 않는다', async () => {
    const { graph } = await inline({ 'core/redis.py': 'from redis import Redis\ndef connect(): return Redis()', 'core/use.py': 'import redis\ndef go(): redis.connect()' });
    expect(callsOf(graph, 's:core/use.py#go')).toEqual([]);
    const use = { 'core/use.py': 'import redis\ndef go(): redis.connect()' }, own = 'def connect(): pass';
    const wrapped: Record<string, string>[] = [
      { 'core/redis/__init__.py': `from redis import Redis\n${own}`, 'core/redis/asyncio.py': 'from redis import asyncio as aioredis' },
      { 'core/redis/__init__.py': own, 'core/redis/client.py': 'from redis import Redis', 'core/redis/lock.py': 'import redis.client' },
      { 'core/redis/__init__.py': own, 'core/redis/client.py': 'from redis.asyncio import Redis' },
    ];
    for (const files of wrapped) expect(callsOf((await inline({ ...files, ...use })).graph, 's:core/use.py#go')).toEqual([]);
  });

  it('표준 라이브러리와 이름이 같은 폴더로 잇지 않는다', async () => {
    const { graph } = await inline({
      'app/logging/__init__.py': 'from .setup import get_logger, getLogger',
      'app/logging/setup.py': 'from logging.handlers import RotatingFileHandler\ndef get_logger(): pass\ndef getLogger(): pass',
      'app/logging/config.py': 'def dictConfig(x): pass',
      'app/main.py': 'from logging import config, getLogger\ndef go():\n    config.dictConfig({})\n    getLogger()',
    });
    expect(callsOf(graph, 's:app/main.py#go')).toEqual([]);

    const queue = 'class Queue:\n    def put(self): pass';
    const worker = 'from queue import Queue\ndef go(): Queue()';
    // 안에서 `import logging` 만 쓰는 폴더, package 안의 옆 폴더
    const plain = await inline({ 'app/logging/__init__.py': 'import logging\ndef getLogger(): return logging.getLogger()', 'app/main.py': 'from logging import getLogger\ndef go(): getLogger()' });
    expect(callsOf(plain.graph, 's:app/main.py#go')).toEqual([]);
    const inPackage = await inline({ 'app/__init__.py': '', 'app/queue/__init__.py': queue, 'app/worker.py': worker });
    expect(callsOf(inPackage.graph, 's:app/worker.py#go')).toEqual([]);
    // 부르는 파일의 위쪽 폴더가 아닌 src · lib · app
    const far = await inline({ 'src/queue/__init__.py': queue, 'services/api/worker.py': worker });
    expect(callsOf(far.graph, 's:services/api/worker.py#go')).toEqual([]);
    // 파일 하나짜리 표준 모듈(statistics)에는 하위 모듈이 없으므로 repo 의 것이다
    const run = 'from statistics.core import run\ndef go(): run()';
    const core = 'import statistics\ndef run(): pass';
    const nested = await inline({ 'app/__init__.py': '', 'app/statistics/__init__.py': '', 'app/statistics/core.py': core, 'app/main.py': run, 'tests/t.py': run });
    expect(callsOf(nested.graph, 's:app/main.py#go')).toEqual(['s:app/statistics/core.py#run']);
    expect(callsOf(nested.graph, 's:tests/t.py#go')).toEqual(['s:app/statistics/core.py#run']);
    const named = await inline({ 'ui/datetime/datetime.py': 'def now(): pass', 'svc/job.py': 'from datetime import datetime\ndef go(): datetime.now()' });
    expect(callsOf(named.graph, 's:svc/job.py#go')).toEqual([]);
    // package 가 아닌 폴더는 거기서 실행하면 옆 파일이 먼저다. 상대 import 는 언제나 옆 폴더다
    const script = await inline({ 'app/queue/__init__.py': queue, 'app/worker.py': worker });
    expect(callsOf(script.graph, 's:app/worker.py#go')).toEqual(['s:app/queue/__init__.py#Queue']);
    const relative = await inline({ 'app/__init__.py': '', 'app/queue/__init__.py': queue, 'app/worker.py': worker.replace('from queue', 'from .queue') });
    expect(callsOf(relative.graph, 's:app/worker.py#go')).toEqual(['s:app/queue/__init__.py#Queue']);
  });

  it('함수 안에서 만든 class 도 바깥 변수의 타입을 안다', async () => {
    const { graph } = await inline({ 'a.py': `import redis
class Repo:
    def save(self): pass
class Other:
    def save(self): pass
class Bus:
    def publish(self): pass
def serve(db: Repo):
    repo = Repo()
    client = redis.Redis()
    class H:
        def get(self): repo.save()
        def post(self): db.save()
        def send(self): client.publish()
` });
    const from = (name: string) => callsOf(graph, graph.nodes.find((n) => n.name === name)!.id);
    expect(from('get')).toEqual(['s:a.py#Repo.save']);
    expect(from('post')).toEqual(['s:a.py#Repo.save']);
    expect(from('send')).toEqual([]);
  });

  it('함수 안에서 만든 class 는 바깥 함수의 self 를 자기 것으로 보지 않는다', async () => {
    const { graph } = await inline({ 'a.py': `class Server:
    def start(self):
        outer = self
        class Handler(Base):
            def do_GET(h):
                outer.process()
                outer.only()
            def process(h): pass
    @classmethod
    def make(cls):
        class Inner:
            def go(self): cls()
    def process(self): pass
    def only(self): pass
` });
    const from = (name: string) => callsOf(graph, graph.nodes.find((n) => n.name === name)!.id);
    expect(from('do_GET')).toEqual(['s:a.py#Server.only ?']);
    expect(from('go')).toEqual([]);
  });

  it('함수 안에서 가져온 이름을 넘기거나 decorator · 타입 · 부모로 써도 잇는다', async () => {
    const { graph } = await inline({
      'a.py': 'def run(): pass\nclass Foo:\n    def go(self): pass',
      'm.py': `import threading
def passes():
    from a import run
    threading.Thread(target=run)
def decorates():
    from a import run
    @run
    def q(): pass
def hints():
    from a import Foo
    v: Foo = mk()
    v.go()
def inner():
    from a import Foo
    def k(f: Foo): f.go()
def base():
    import a
    class B(a.Foo):
        def h(self):
            self.go()
            a.run()
`,
    });
    for (const [from, to] of [['passes', 'run'], ['decorates', 'run'], ['hints', 'Foo.go'], ['inner', 'Foo.go']]) expect(callsOf(graph, `s:m.py#${from}`)).toEqual([`s:a.py#${to}`]);
    expect(callsOf(graph, graph.nodes.find((n) => n.name === 'h')!.id)).toEqual(['s:a.py#Foo.go', 's:a.py#run']);
  });
});

describe('읽기 어려운 repo', () => {
  it('깊은 식 · 아주 긴 줄이 있어도 끝까지, 제때 읽는다', async () => {
    const deep = Array.from({ length: 6000 }, () => 'one()').join(' + ');
    const started = Date.now();
    const { graph, languages } = await inline({
      'a.cpp': `int one() { return 1; }\nint sum() { return ${deep}; }`,
      'table.cpp': `int t[] = { ${'AB,'.repeat(100_000)} };`,
      'b.py': `def one(): return 1\ndef total(): return ${deep}`,
    });
    expect(graph.edges.find((e) => e.source === 's:a.cpp#sum')?.count).toBe(6000);
    expect(graph.edges.find((e) => e.source === 's:b.py#total')?.count).toBe(6000);
    expect(languages.every((l) => !l.skipped.length)).toBe(true);
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 30_000);

  it('길게 이어진 호출도 제때 푼다', async () => {
    const started = Date.now();
    const chain = (n: number, call: string) => call.repeat(n);
    const { graph, languages } = await inline({
      'a.cpp': `struct B { B* s() { return this; } B* next; void end() {} };\nvoid f(B* b) { b${chain(200, '->s()')}->end(); }\nvoid g(B* b) { b${chain(200, '->next')}->end(); }`,
      'a.cs': `class Q { public Q S() => this; void F(Q q) { q${chain(1500, '.S()')}; } }`,
      'a.py': `class Q:\n    def s(self) -> "Q": return self\ndef f(q: Q):\n    q${chain(1500, '.s()')}`,
    });
    expect(languages.every((l) => !l.skipped.length)).toBe(true);
    expect(callsOf(graph, 's:a.cpp#f')).toEqual(['s:a.cpp#B.end', 's:a.cpp#B.s']);
    expect(callsOf(graph, 's:a.cpp#g')).toEqual(['s:a.cpp#B.end']);
    expect(callsOf(graph, 's:a.cs#Q.F')).toEqual(['s:a.cs#Q.S']);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 30_000);

  it('읽다가 실패한 파일은 빼고 알린다', async () => {
    const { graph, languages } = await inline({ 'ok.cpp': 'int ok() { return 1; }', 'deep.cpp': `int f() { return ${'g('.repeat(20_000)}1${')'.repeat(20_000)}; }` });
    expect(languages[0].skipped).toEqual(['deep.cpp']);
    expect(graph.nodes.some((n) => n.name === 'ok')).toBe(true);
  }, 30_000);

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('권한 없는 폴더는 건너뛰고 알린다. exclude 로 뺀 폴더는 들어가지도 않는다', async () => {
    const { repo, config: c } = await inline({ 'a.ts': 'export const a = () => 1;', 'data/x.cpp': 'int x() { return 1; }' });
    chmodSync(join(repo, 'data'), 0o000);
    try {
      expect(extractRepo({ repo, config: resolveConfig({ languages: ['cpp'] }) }).unreadable).toEqual(['data']);
      expect(extractRepo({ repo, config: resolveConfig({ languages: ['cpp'], exclude: ['data/**'] }) }).unreadable).toEqual([]);
      expect(c.usesLanguage('cpp')).toBe(true);
    } finally {
      chmodSync(join(repo, 'data'), 0o755);
    }
  });

  it('모르는 languages 는 오류로 알린다', () => {
    expect(() => resolveConfig({ languages: ['c++'] })).toThrow(/c\+\+/);
  });
});

describe('C/C++', () => {
  let g: AtlasGraph;
  beforeAll(async () => { g = await load('fixture-cpp'); });
  const node = (id: string) => g.nodes.find((n) => n.id === id);
  const CART = 's:include/shop/cart.h#shop::Cart';
  const cc = (name: string) => `s:src/cart.cc#shop::${name}`;

  it('class · 메서드 · 밖에 정의한 메서드 · 함수를 노드로, 기능 · 폴더 · 주석 · signature 와 함께', () => {
    expect(node(CART)).toMatchObject({ kind: 'class', name: 'Cart', parent: 'f:include/shop/cart.h', doc: 'A shopping cart.' });
    expect(node(`${CART}.Count`)).toMatchObject({ kind: 'method', name: 'Count', parent: CART });
    expect(node(cc('Cart::Total'))).toMatchObject({ kind: 'function', name: 'Cart::Total', feature: 'Src', doc: 'Sum of every price.', signature: '(): int', lines: 6 });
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
