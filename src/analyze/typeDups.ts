import { TypeDecl, TypeDupSet, TypeField } from '../graph.js';

const MIN_FIELDS = 3;

/** 가져온 타입(extends · &)의 필드까지 펼친 필드 (이름 → 필드). 자기 필드가 이긴다 */
export function flatFields(d: TypeDecl, byId: Map<string, TypeDecl>, seen = new Set<string>([d.id])): Map<string, TypeField> {
  const out = new Map<string, TypeField>();
  for (const b of d.extends ?? []) {
    const base = byId.get(b);
    if (!base || seen.has(b)) continue;
    seen.add(b);
    for (const [k, v] of flatFields(base, byId, seen)) out.set(k, v);
  }
  for (const f of d.fields) out.set(f.name, f);
  return out;
}

const LIMIT = 300;

/**
 * 필드 이름이 같거나 거의 같은 타입 묶음. 가져온 타입(extends · &)의 필드까지 펼쳐 비교한다.
 * 이름 집합이 같으면 similarity 1 (2개 이상), 아니면 Jaccard ≥ minSimilarity 인 두 타입.
 * 필드가 3개 미만인 타입, 한쪽이 다른 쪽을 가져다 만든 쌍은 뺀다. enum 은 enum 끼리만.
 */
export function findTypeDuplicates(decls: TypeDecl[], minSimilarity: number): TypeDupSet[] {
  const byId = new Map(decls.map((d) => [d.id, d]));
  const fieldsOf = new Map<string, Set<string>>();
  const ancestorsOf = new Map<string, Set<string>>();
  const addAncestors = (id: string, ancestors: Set<string>) => {
    if (ancestors.has(id)) return;
    ancestors.add(id);
    const d = byId.get(id);
    for (const b of [...(d?.extends ?? []), ...(d?.from ?? [])]) addAncestors(b, ancestors);
  };
  const collect = (d: TypeDecl, names: Set<string>, ancestors: Set<string>) => {
    for (const f of d.fields) names.add(f.name);
    for (const b of d.extends ?? []) {
      if (ancestors.has(b)) continue;
      ancestors.add(b);
      const base = byId.get(b);
      if (base) collect(base, names, ancestors);
    }
    // 변환으로 가져온 원본과 그 조상은 관계만 (필드는 이미 들어 있다)
    for (const b of d.from ?? []) addAncestors(b, ancestors);
  };
  for (const d of decls) {
    const names = new Set<string>();
    const ancestors = new Set<string>();
    collect(d, names, ancestors);
    fieldsOf.set(d.id, names);
    ancestorsOf.set(d.id, ancestors);
  }
  const isRelated = (a: string, b: string) => ancestorsOf.get(a)!.has(b) || ancestorsOf.get(b)!.has(a);
  const sharedAncestorFields = (a: string, b: string) => {
    const out = new Set<string>();
    for (const x of ancestorsOf.get(a)!) if (ancestorsOf.get(b)!.has(x)) for (const n of fieldsOf.get(x) ?? []) out.add(n);
    return out;
  };
  const group = (d: TypeDecl) => (d.kind === 'enum' ? 'enum' : 'shape');

  const out: TypeDupSet[] = [];
  const byKey = new Map<string, TypeDecl[]>();
  for (const d of decls) {
    const names = fieldsOf.get(d.id)!;
    if (names.size < MIN_FIELDS) continue;
    const key = `${group(d)}|${[...names].sort().join('\n')}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key)!.push(d);
  }
  const reps: TypeDecl[] = [];
  for (const list of byKey.values()) {
    list.sort((x, y) => x.id.localeCompare(y.id));
    reps.push(list[0]);
    const members = list.filter((d, i) => !list.some((e, j) => j < i && isRelated(e.id, d.id)));
    if (members.length > 1) out.push({ members: members.map((d) => d.id), similarity: 1, fields: fieldsOf.get(members[0].id)!.size });
  }

  // 필드 이름 색인으로 하나라도 겹치는 쌍만 센다
  const index = new Map<string, number[]>();
  reps.forEach((d, i) => {
    for (const name of fieldsOf.get(d.id)!) {
      const key = `${group(d)}|${name}`;
      if (!index.has(key)) index.set(key, []);
      index.get(key)!.push(i);
    }
  });
  reps.forEach((d, i) => {
    const mine = fieldsOf.get(d.id)!;
    const overlap = new Map<number, number>();
    for (const name of mine) {
      for (const j of index.get(`${group(d)}|${name}`)!) if (j < i) overlap.set(j, (overlap.get(j) ?? 0) + 1);
    }
    for (const [j, inter] of overlap) {
      const other = reps[j];
      const theirs = fieldsOf.get(other.id)!;
      let similarity = inter / (mine.size + theirs.size - inter);
      if (similarity < minSimilarity || isRelated(d.id, other.id)) continue;
      // 같은 부모(BaseEntity 등)를 가져다 만든 형제는 부모에서 온 필드를 빼고 다시 잰다
      const inherited = sharedAncestorFields(d.id, other.id);
      if (inherited.size) {
        const a = [...mine].filter((n) => !inherited.has(n));
        const b = new Set([...theirs].filter((n) => !inherited.has(n)));
        const own = a.filter((n) => b.has(n)).length;
        if (!a.length || !b.size) continue;
        similarity = own / (a.length + b.size - own);
        if (similarity < minSimilarity) continue;
      }
      out.push({ members: [other.id, d.id], similarity, fields: Math.min(mine.size, theirs.size) });
    }
  });

  return out.sort((a, b) => b.similarity - a.similarity || b.fields - a.fields).slice(0, LIMIT);
}
