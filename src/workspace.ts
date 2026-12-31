import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import picomatch from 'picomatch';
import { loadConfig, ResolvedConfig } from './config.js';
import { findTypeDuplicates } from './analyze/typeDups.js';
import { finishAnalysis, FunctionPrint, prefixAnalysis, RepoAnalysis } from './analyze/index.js';
import { extractRepo } from './extract/index.js';
import { LanguageStats } from './lang/index.js';
import { AtlasEdge, AtlasGraph, AtlasNode, Contract, Feature, OTHER_FEATURE, TypeDecl, TypeInfo } from './graph.js';
import { flatFields } from './analyze/typeDups.js';
import { HttpCall, RepoInterfaces, Route } from './interface/collect.js';
import { PREFIX_MARK } from './interface/url.js';
import { Msg, t } from './i18n.js';
import { repoCacheDir } from './fetch-repo.js';

export interface WorkspaceRepo {
  name: string;
  /** 로컬 경로 (workspace 파일 기준). source 만 있으면 캐시 폴더 경로로 채운다 */
  path: string;
  /** git 에서 받는 repo. 실행할 때마다 최신으로 갱신한다 */
  source?: { git: string; branch?: string };
  config?: string;
}

export interface WorkspaceConfig {
  repos: WorkspaceRepo[];
  /** from repo 의 HTTP 호출 중 URL 맨 앞이 base 인 것을 to repo 의 라우트와 잇는다. to 가 없으면 바깥 서비스(label) */
  http?: { from: string; base: string[]; files?: string[]; to?: string; label?: string }[];
  socket?: { client: string; server: string }[];
  /** TypeSafe Jev 사용 (init 에서 묻는다). 빌드 때 --classify · --verify-duplicates 를 준 것과 같다 */
  jev?: JevSettings;
}

export interface JevSettings {
  /** 기능 규칙에 안 맞는 파일 분류 (경로 · 심볼 이름 전송) */
  classify?: boolean;
  /** 중복 후보가 같은 일을 하는지 확인 (함수 본문 전송) */
  verifyDuplicates?: boolean;
}

const INTERFACE_FEATURE: Feature = { name: 'Interfaces', color: '#e8590c' };
const ROOT = 'i:root';

export function loadWorkspace(file: string): WorkspaceConfig {
  const dir = dirname(resolve(file));
  const raw: WorkspaceConfig = JSON.parse(readFileSync(file, 'utf8'));
  return {
    ...raw,
    repos: raw.repos.map((r) => ({
      ...r,
      path: r.path ? resolve(dir, r.path) : r.source ? repoCacheDir(r.source.git, r.source.branch) : resolve(dir, r.name),
      config: r.config && resolve(dir, r.config),
    })),
  };
}

export function validateWorkspace(ws: WorkspaceConfig): void {
  const names = new Set<string>();
  for (const r of ws.repos) {
    if (names.has(r.name)) throw new Error(t('ws.dupRepo', { name: r.name }));
    if (!/^[\w-]+$/.test(r.name)) throw new Error(t('ws.badRepoName', { name: r.name }));
    names.add(r.name);
  }
  for (const link of ws.http ?? []) {
    for (const n of [link.from, link.to]) if (n && !names.has(n)) throw new Error(t('ws.unknownHttpRepo', { name: n }));
  }
  for (const link of ws.socket ?? []) {
    for (const n of [link.client, link.server]) if (!names.has(n)) throw new Error(t('ws.unknownSocketRepo', { name: n }));
  }
}

export interface WorkspaceResult {
  graph: AtlasGraph;
  /** 정적으로 풀지 못해 건너뛴 것 */
  warnings: string[];
  /** 접두를 붙인 함수 지문 (Jev 중복 확인용) */
  prints: FunctionPrint[];
}

export function buildWorkspace(ws: WorkspaceConfig): AtlasGraph {
  return buildWorkspaceWithWarnings(ws).graph;
}

/** repo 별 추출 결과. 병합 전에 손댈 수 있다 (Jev 분류 등) */
export interface ExtractedRepo {
  name: string;
  path: string;
  config: ResolvedConfig;
  graph: AtlasGraph;
  interfaces?: RepoInterfaces;
  analysis?: RepoAnalysis;
  languages: LanguageStats[];
  unreadable: string[];
}

export function buildWorkspaceWithWarnings(ws: WorkspaceConfig): WorkspaceResult {
  return assembleWorkspace(ws, extractWorkspace(ws));
}

/** 각 repo 를 추출한다 (인터페이스 포함). 아직 id 접두 · 병합 전이다 */
/** configs: 이미 읽은 repo 별 설정 (이름 → 설정). 없으면 여기서 읽는다 */
export function extractWorkspace(ws: WorkspaceConfig, configs?: Map<string, ResolvedConfig>, analysis = true): ExtractedRepo[] {
  validateWorkspace(ws);
  return ws.repos.map((repo) => {
    const links = (ws.http ?? []).filter((l) => l.from === repo.name);
    const fileMatchers = links.map((l) => (l.files ? picomatch(l.files) : () => true));
    const isBase = (text: string, rel: string) =>
      links.some((l, i) => fileMatchers[i](rel) && l.base.includes(text));
    const config = configs?.get(repo.name) ?? loadConfig(repo.config);
    const { graph, interfaces, analysis: found, languages, unreadable } = extractRepo({ repo: repo.path, config, interfaceBase: isBase, analysis });
    return { name: repo.name, path: repo.path, config, graph, interfaces, analysis: found, languages, unreadable };
  });
}

/** repo 들을 하나의 그래프로 합치고 HTTP · socket 인터페이스를 잇는다 */
export function assembleWorkspace(ws: WorkspaceConfig, repos: ExtractedRepo[]): WorkspaceResult {
  const warnings: string[] = [];

  const nodes: AtlasNode[] = [];
  const edges: AtlasEdge[] = [];
  const features: Feature[] = [];
  const groups: NonNullable<AtlasGraph['groups']> = [];
  const ifaces = new Map<string, RepoInterfaces>();
  const analyses: RepoAnalysis[] = [];
  const types: TypeInfo = { decls: [], uses: [] };

  for (const repo of repos) {
    const { graph, interfaces } = repo;
    if (interfaces) {
      ifaces.set(repo.name, interfaces);
      warnings.push(...interfaces.warnings.map((w) => `${repo.name}: ${w}`));
    }

    const p = (id: string) => `${repo.name}:${id}`;
    if (repo.analysis) analyses.push(prefixAnalysis(repo.analysis, p));
    const featureName = (f: string) => `${repo.name} · ${f}`;
    const repoId = `r:${repo.name}`;
    const tally = new Map<string, number>();
    for (const n of graph.nodes) {
      if (n.kind === 'file') tally.set(n.feature, (tally.get(n.feature) ?? 0) + 1);
      nodes.push({ ...n, id: p(n.id), parent: n.parent ? p(n.parent) : repoId, feature: featureName(n.feature) });
    }
    const top = [...tally.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? OTHER_FEATURE.name;
    nodes.push({ id: repoId, kind: 'repo', name: repo.name, path: '', feature: featureName(top) });
    for (const e of graph.edges) edges.push({ ...e, source: p(e.source), target: p(e.target) });
    for (const f of graph.features) features.push({ ...f, name: featureName(f.name), repo: repo.name });
    if (graph.types) {
      types.decls.push(...graph.types.decls.map((d) => ({
        ...d, id: p(d.id), feature: featureName(d.feature),
        ...(d.extends ? { extends: d.extends.map(p) } : {}), ...(d.from ? { from: d.from.map(p) } : {}), ...(d.node ? { node: p(d.node) } : {}),
      })));
      types.uses.push(...graph.types.uses.map((u) => ({ ...u, type: p(u.type), by: p(u.by) })));
    }
    for (const g of graph.groups ?? []) groups.push({ ...g, repo: repo.name });
  }

  const ifaceNodes = new Map<string, AtlasNode>();
  const ifaceEdges = new Map<string, AtlasEdge>();
  const addNode = (n: AtlasNode) => {
    if (!ifaceNodes.has(n.id)) ifaceNodes.set(n.id, n);
    return ifaceNodes.get(n.id)!;
  };
  // 같은 간선으로 합쳐질 때 하나라도 확정이면 확정이다. 추정끼리면 이유를 모은다
  const confirmed = new Set<string>();
  const addEdge = (source: string, target: string, kind: AtlasEdge['kind'], guesses: string[] = []) => {
    const key = `${source}|${target}|${kind}`;
    if (!guesses.length) confirmed.add(key);
    const e = ifaceEdges.get(key);
    if (e) {
      e.count += 1;
      e.guesses = [...new Set([...(e.guesses ?? []), ...guesses])];
    } else ifaceEdges.set(key, { source, target, kind, count: 1, guesses });
  };
  const ifaceNode = (id: string, kind: AtlasNode['kind'], name: string, parent?: string) =>
    addNode({ id, kind, name, parent, path: name, feature: INTERFACE_FEATURE.name });

  // ---------- HTTP ----------
  const typeById = new Map(types.decls.map((d) => [d.id, d]));
  const contracts: Contract[] = [];
  const contractKeys = new Set<string>();
  for (const link of ws.http ?? []) {
    const target = link.to ?? link.label ?? 'external';
    const group = ifaceNode(`i:http:${link.from}->${target}`, 'interface', `HTTP ${link.from} → ${target}`, ROOT).id;
    // files 를 주면 env 이름 base 도 그 파일들에서 나온 호출만 이 링크로 본다
    const inFiles = link.files ? picomatch(link.files) : () => true;
    const calls = (ifaces.get(link.from)?.calls ?? []).filter((c) => link.base.includes(c.base) && inFiles(c.rel));
    const routes = link.to ? ifaces.get(link.to)?.routes ?? [] : [];
    for (const call of calls) {
      const match = link.to ? matchRoute(call, routes) : undefined;
      const route = match?.route;
      const key = route ? `${route.method} ${route.path}` : `${call.method} ${call.path}`;
      const endpoint = ifaceNode(`${group}:${key}`, 'endpoint', key, group);
      endpoint.refs = [...(endpoint.refs ?? []), `${link.from}:${call.rel}:${call.line}`];
      if (link.to && !route) {
        endpoint.unmatched = true;
        endpoint.notes = [match?.reason ?? { code: 'note.noRoute', params: { repo: link.to } }];
      }
      // endpoint 는 맞춘 라우트 기준이라 추정은 호출 → endpoint 에 붙고, endpoint → 처리 함수는 라우트 선언으로 확정이다
      addEdge(`${link.from}:${call.owner}`, endpoint.id, 'request', [...(call.guesses ?? []), ...(match?.guesses ?? [])]);
      if (route) {
        addEdge(endpoint.id, `${link.to}:${route.handler}`, 'handles');
        for (const c of compareContract(call, route, link.from, link.to!, endpoint.id, typeById)) {
          const key = `${c.call}|${c.line}|${c.endpoint}|${c.part}`;
          if (!contractKeys.has(key)) { contractKeys.add(key); contracts.push(c); }
        }
      }
    }
  }

  // ---------- Socket.io ----------
  for (const link of ws.socket ?? []) {
    const group = ifaceNode(`i:sock:${link.client}<->${link.server}`, 'interface', `Socket.io ${link.client} ↔ ${link.server}`, ROOT).id;
    const uses = [
      ...(ifaces.get(link.client)?.sockets ?? []).map((u) => ({ ...u, side: 'client' as const, repo: link.client })),
      ...(ifaces.get(link.server)?.sockets ?? []).map((u) => ({ ...u, side: 'server' as const, repo: link.server })),
    ];
    const byEvent = new Map<string, typeof uses>();
    for (const u of uses) byEvent.set(u.event, [...(byEvent.get(u.event) ?? []), u]);
    for (const [event, list] of byEvent) {
      const node = ifaceNode(`${group}:${event}`, 'event', event, group);
      const has = (side: 'client' | 'server', dir: 'emit' | 'listen') => list.some((u) => u.side === side && u.dir === dir);
      const notes: Msg[] = [];
      if (has('client', 'emit') && !has('server', 'listen')) notes.push({ code: 'note.noListener', params: { repo: link.server } });
      if (has('server', 'emit') && !has('client', 'listen')) notes.push({ code: 'note.noListener', params: { repo: link.client } });
      if (has('client', 'listen') && !has('server', 'emit')) notes.push({ code: 'note.noEmitter', params: { repo: link.server } });
      if (has('server', 'listen') && !has('client', 'emit')) notes.push({ code: 'note.noEmitter', params: { repo: link.client } });
      if (notes.length) {
        node.unmatched = true;
        node.notes = notes;
      }
      for (const u of list) {
        const owner = `${u.repo}:${u.owner}`;
        if (u.dir === 'emit') addEdge(owner, node.id, 'emit', u.guesses);
        else addEdge(node.id, owner, 'listen', u.guesses);
      }
    }
  }

  if (ifaceNodes.size) {
    nodes.push({ id: ROOT, kind: 'interface', name: 'Interfaces', path: '', feature: INTERFACE_FEATURE.name });
    nodes.push(...ifaceNodes.values());
    for (const [key, e] of ifaceEdges) if (confirmed.has(key) || !e.guesses?.length) delete e.guesses;
    edges.push(...ifaceEdges.values());
    features.unshift(INTERFACE_FEATURE);
  }

  const graph: AtlasGraph = {
    meta: {
      repo: ws.repos.map((r) => r.name).join(' + '),
      roots: Object.fromEntries(repos.map((r) => [r.name, r.path])),
      generatedAt: new Date().toISOString(),
      files: nodes.filter((n) => n.kind === 'file').length,
      symbols: nodes.filter((n) => ['function', 'component', 'hook', 'class', 'method'].includes(n.kind)).length,
      edges: edges.length,
    },
    features,
    ...(groups.length ? { groups } : {}),
    ...(types.decls.length ? { types: contracts.length ? { ...types, contracts } : types } : {}),
    nodes,
    edges,
  };
  if (analyses.length) {
    // 지문은 repo 별 minTokens 로 이미 걸렀다. 유사도는 repo 마다 다르면 가장 느슨한 쪽으로 한 번에 비교한다 (FE · BE 사이 중복도 잡는다)
    const settings = { minSimilarity: Math.min(...repos.map((r) => r.config.analysis.minSimilarity)) };
    graph.analysis = finishAnalysis(analyses, graph.edges, new Map(graph.nodes.map((n) => [n.id, n])), settings);
    if (graph.types) graph.types.duplicates = findTypeDuplicates(graph.types.decls, settings.minSimilarity);
  }
  return { graph, warnings, prints: analyses.flatMap((a) => a.prints) };
}

/**
 * 같은 HTTP 메서드 · 같은 세그먼트 수의 라우트 중 가장 잘 맞는 것.
 * - 리터럴끼리 같으면 3점, 접두(`items*`)가 라우트 리터럴의 앞과 같으면 2점, 둘 다 param 이면 2점,
 *   호출 리터럴 ↔ 라우트 param 은 1점, 호출 param ↔ 라우트 리터럴은 0점.
 * - 호출 경로에 리터럴이 하나도 없으면(`${BASE}${path}` 같은 래퍼) 맞추지 않는다.
 * - 최고점이 여러 라우트에서 같으면 모호하다고 보고 맞추지 않는다.
 * - 접두 세그먼트나 호출 param ↔ 라우트 리터럴로 맞춘 것은 guesses 에 남긴다.
 */
export function matchRoute(call: HttpCall, routes: Route[]): { route?: Route; reason?: Msg; guesses?: string[] } {
  const literalSegments = call.segments.filter((s) => s !== ':param');
  if (!literalSegments.length) {
    return { reason: { code: 'note.unresolvedPath' } };
  }
  let best: Route[] = [];
  let bestScore = -1;
  const guessesOf = new Map<Route, string[]>();
  for (const r of routes) {
    if ((r.method !== call.method && r.method !== 'ALL') || r.segments.length !== call.segments.length) continue;
    let score = 0;
    let ok = true;
    const guesses = new Set<string>();
    for (let i = 0; i < r.segments.length; i++) {
      const a = call.segments[i];
      const b = r.segments[i];
      const prefix = a.endsWith(PREFIX_MARK) ? a.slice(0, -PREFIX_MARK.length) : undefined;
      if (b === ':param') score += a === ':param' ? 2 : 1;
      else if (a === ':param') guesses.add('guess.paramToRoute');
      else if (prefix !== undefined && b.startsWith(prefix)) {
        score += 2;
        guesses.add('guess.prefix');
      } else if (a === b) score += 3;
      else {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    guessesOf.set(r, [...guesses]);
    if (score > bestScore) {
      best = [r];
      bestScore = score;
    } else if (score === bestScore) best.push(r);
  }
  // 같은 메서드가 여러 경로로 선언돼 동점이면 모호한 것이 아니다
  best = best.filter((r, i) => best.findIndex((o) => o.handler === r.handler && o.path === r.path) === i);
  if (best.length > 1) {
    return { reason: { code: 'note.ambiguous', params: { routes: best.map((r) => `${r.method} ${r.path}`).join(', ') } } };
  }
  if (!best.length) return {};
  const guesses = guessesOf.get(best[0])!;
  return guesses.length ? { route: best[0], guesses } : { route: best[0] };
}

/** 맞춘 호출 · 라우트의 body · query · 응답 필드를 대조한다. 양쪽 타입(호출 쪽은 키 목록도)을 알 때만 */
export function compareContract(call: HttpCall, route: Route, from: string, to: string, endpoint: string, byId: Map<string, TypeDecl>): Contract[] {
  const out: Contract[] = [];
  const fieldsOf = (id: string) => {
    const d = byId.get(id);
    return d && !d.unresolved ? flatFields(d, byId) : undefined;
  };
  const base = { endpoint, call: `${from}:${call.owner}`, line: call.line, handler: `${to}:${route.handler}` };
  for (const part of ['body', 'query'] as const) {
    const fe = call.payloads?.[part];
    const beId = route.payloads?.[part] && `${to}:${route.payloads[part]}`;
    const be = beId && fieldsOf(beId);
    if (!fe || !beId || !be) continue;
    const feType = fe.type && `${from}:${fe.type}`;
    const feFields = feType ? fieldsOf(feType) : undefined;
    const feNames = fe.keys ?? (feFields ? [...feFields.keys()] : undefined);
    if (!feNames) continue;
    const required = [...be.values()].filter((f) => !f.optional);
    const missing = fe.open ? [] : required.filter((f) => !feNames.includes(f.name)).map((f) => f.name);
    const extra = feNames.filter((n) => !be.has(n));
    // 호출 쪽 타입이 선택으로 둔 필수 필드: 안 보낼 수도 있다
    const maybe = feFields ? required.filter((f) => feFields.get(f.name)?.optional).map((f) => f.name) : [];
    out.push({
      ...base, part, fe: feType ? { type: feType } : { keys: fe.keys, ...(fe.open ? { open: true } : {}) }, be: beId, missing, extra,
      ...(maybe.length ? { maybe } : {}), ...(fe.open ? { guess: true } : {}),
    });
  }
  const res = call.payloads?.response;
  const beRes = route.payloads?.response && `${to}:${route.payloads.response}`;
  const feRes = res && `${from}:${res.type}`;
  const feFields = feRes && fieldsOf(feRes);
  const beFields = beRes && fieldsOf(beRes);
  if (feRes && beRes && feFields && beFields) {
    const missing = [...feFields.keys()].filter((n) => !beFields.has(n));
    const feArray = !!res.array;
    const beArray = !!route.payloads?.responseArray;
    out.push({
      ...base, part: 'response', fe: { type: feRes }, be: beRes, missing, extra: [],
      ...(feArray !== beArray ? { array: { fe: feArray, be: beArray } } : {}), ...(res.guess ? { guess: true } : {}),
    });
  }
  return out;
}
