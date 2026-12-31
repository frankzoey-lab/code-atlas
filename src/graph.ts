import type { Msg } from './i18n.js';

export type NodeKind =
  | 'dir'
  | 'file'
  | 'function'
  | 'component'
  | 'hook'
  | 'class'
  | 'method'
  | 'external'
  | 'repo'
  | 'interface'
  | 'endpoint'
  | 'event';

export type EdgeKind = 'call' | 'render' | 'import' | 'request' | 'handles' | 'emit' | 'listen';

export interface AtlasNode {
  id: string;
  kind: NodeKind;
  name: string;
  /** 계층상 부모(dir → file → symbol → method). 최상위는 없음 */
  parent?: string;
  /** 저장소 기준 상대 경로 */
  path: string;
  line?: number;
  exported?: boolean;
  feature: string;
  /** --scope 밖에 있지만 scope 와 연결돼 함께 실린 노드 */
  boundary?: boolean;
  /** 인터페이스 노드: 반대편 짝(라우트 · 받는 쪽 · 보내는 쪽)을 못 찾음 */
  unmatched?: boolean;
  /** 인터페이스 노드: 짝을 못 찾은 이유 (뷰어가 언어에 맞게 번역한다) */
  notes?: Msg[];
  /** 엔드포인트: 호출 위치 `repo:path:line` */
  refs?: string[];
  /** 경로 규칙이 아니라 Jev 로 기능을 정한 노드 */
  classifiedBy?: 'jev';
  /** Jev 가 고른 기능의 신뢰도 (0~1) */
  confidence?: number;
  /** 선언 위 주석 (JSDoc · //) */
  doc?: string;
  /** 함수 · 메서드: `(a: string): number` 처럼 매개변수와 직접 적은 반환 타입 */
  signature?: string;
  /** 함수 · 메서드의 줄 수 (뷰어가 한 줄짜리 getter 를 가려낸다) */
  lines?: number;
}

export interface AtlasEdge {
  source: string;
  target: string;
  kind: EdgeKind;
  count: number;
  /** 인터페이스 간선: 정적으로 하나로 정하지 못하고 고른 이유 (`guess.*` 코드). 없으면 확정 */
  guesses?: string[];
}

export interface Feature {
  name: string;
  color: string;
  /** 상위 그룹 (설정의 feature.group) */
  group?: string;
  /** workspace 에서 이 기능이 속한 repo */
  repo?: string;
}

export interface AtlasGraph {
  meta: {
    repo: string;
    scope?: string;
    generatedAt: string;
    files: number;
    symbols: number;
    edges: number;
    /**
     * 에디터로 열기 링크용 repo 루트의 절대 경로. 단일 repo 는 '' 키, workspace 는 repo 이름 키.
     * --no-editor-links 로 만들면 비어 있다 (HTML 을 남과 나눌 때 내 경로를 숨기려면)
     */
    roots?: Record<string, string>;
  };
  features: Feature[];
  /** 중복 함수 · 호출 순환 · import 순환 (--no-analysis 면 없다) */
  analysis?: Analysis;
  /** 선언된 타입과 그 사용처 (Types 탭) */
  types?: TypeInfo;
  /** 기능 그룹 (범례 색 · 설명). workspace 는 repo 를 함께 싣는다 */
  groups?: (FeatureGroup & { repo?: string })[];
  nodes: AtlasNode[];
  edges: AtlasEdge[];
}

export interface FeatureGroup {
  name: string;
  color?: string;
  description?: string;
}

/** 어떤 규칙에도 안 맞는 파일의 기능. 뷰어가 언어에 맞게 이름을 바꿔 보여 준다 */
export const OTHER_FEATURE: Feature = { name: 'Other', color: '#9aa3b2' };

/**
 * 같은 일을 하는 것으로 보이는 함수 묶음.
 * similarity 1 이면 이름 · 값만 다르고 구조가 같은 함수들 (2개 이상), 1 보다 작으면 비슷한 두 함수.
 */
export interface DuplicateSet {
  members: string[];
  /** 0~1 */
  similarity: number;
  /** 가장 작은 함수의 정규화 토큰 수 */
  tokens: number;
  /**
   * --verify-duplicates 로 Jev 가 판정한 결과. same: Jev 의 답,
   * sure: 신뢰도가 classify.minConfidence 이상인지 (false 면 애매. 예전 graph.json 에는 없고, 없으면 확실한 답으로 본다)
   */
  jev?: { same: boolean; confidence: number; sure?: boolean };
}

/** 서로 부르는(또는 import 하는) 묶음. path 는 대표 순환 하나 (처음과 끝이 같다) */
export interface Cycle {
  members: string[];
  path: string[];
}

export type TypeKind = 'interface' | 'type' | 'enum' | 'class';

export interface TypeField {
  name: string;
  /** 적힌 타입 텍스트 (enum 은 초기값). 80자에서 자른다 */
  type?: string;
  optional?: boolean;
}

/** type alias · interface · enum · 필드만 가진 class(DTO) */
export interface TypeDecl {
  /** `t:<rel>#<name>` (workspace 는 repo 접두) */
  id: string;
  name: string;
  kind: TypeKind;
  path: string;
  line: number;
  feature: string;
  exported?: boolean;
  doc?: string;
  /** 객체 모양일 때 필드 (enum 은 멤버) */
  fields: TypeField[];
  /** union · 함수 타입처럼 필드로 풀지 못한 alias 의 본문 */
  text?: string;
  /** 상속 · intersection 으로 가져온 타입 id (이 지도 안에 선언된 것만) */
  extends?: string[];
  /** `PartialType(X)` · `OmitType(X, …)` 처럼 변환해 필드를 가져온 원본 (그 필드는 fields 에 이미 들어 있다) */
  from?: string[];
  /** 변환으로 가져온 필드를 다 풀지 못함 (원본이 지도 밖 · 키가 변수). 대조하지 않는다 */
  unresolved?: boolean;
  /** class 면 지도의 class 노드 id */
  node?: string;
}

/** 함수가 타입을 매개변수 · 반환 · props 로, 또는 타입이 다른 타입을 필드로 쓴다 */
export interface TypeUse {
  type: string;
  /** 쓰는 쪽: 함수 노드 id 또는 TypeDecl id (field) */
  by: string;
  /** local: 함수 본문 안 (`as T` · 변수 타입 · 제네릭 인자) */
  role: 'param' | 'return' | 'props' | 'local' | 'field';
}

/** 필드 이름이 같거나(similarity 1, 2개 이상) 비슷한(두 타입) 타입 묶음 */
export interface TypeDupSet {
  members: string[];
  similarity: number;
  /** 가장 작은 타입의 필드 수 (가져온 타입의 필드 포함) */
  fields: number;
}

export interface TypeInfo {
  decls: TypeDecl[];
  uses: TypeUse[];
  /** 분석을 켰을 때만 (--no-analysis 면 없다) */
  duplicates?: TypeDupSet[];
  /** workspace: 맞춘 HTTP 호출 ↔ 처리 함수의 body · query · 응답 필드 대조 (양쪽 타입을 아는 것만) */
  contracts?: Contract[];
}

/**
 * 호출 쪽이 보내는(body · query) · 기대하는(response) 필드와 처리 함수의 DTO · 반환 타입 대조.
 * body · query: missing = DTO 필수 필드 중 안 보내는 것, extra = DTO 에 없는데 보내는 것.
 * response: missing = 호출 쪽 타입 필드 중 반환 타입에 없는 것, array = 한쪽만 배열.
 */
export interface Contract {
  /** endpoint 노드 id */
  endpoint: string;
  /** 호출한 함수 노드 id */
  call: string;
  /** 호출한 줄 */
  line: number;
  handler: string;
  part: 'body' | 'query' | 'response';
  /** 호출 쪽: 타입 id 또는 객체 리터럴 키 (open: spread 가 있어 키를 다 모름) */
  fe: { type?: string; keys?: string[]; open?: boolean };
  /** 처리 함수 쪽 타입 id */
  be: string;
  missing: string[];
  extra: string[];
  /** body · query: 처리 함수는 필수인데 호출 쪽 타입은 선택(`?`)으로 둔 필드 */
  maybe?: string[];
  /** response: 한쪽만 배열 (`X[]` ↔ `X`) */
  array?: { fe: boolean; be: boolean };
  /** 응답 타입을 결과 캐스트(`as T`)로 짐작했거나, spread 로 키를 다 모름 */
  guess?: boolean;
}

export interface Analysis {
  duplicates: DuplicateSet[];
  /** 함수 사이 호출 순환 (상호 재귀). 노드 id */
  callCycles: Cycle[];
  /** 파일 사이 import 순환. 파일 노드 id */
  importCycles: Cycle[];
}
