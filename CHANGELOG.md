# Changelog

## Unreleased

- Types tab · Duplicates: types with the same field names (identical sets) or nearly the same (Jaccard ≥ `analysis.minSimilarity`, pairs), across repos — e.g. a frontend `CreatorType` and the backend `GetCreatorResDto`. Fields from `extends` · `&` are included; types with fewer than 3 fields and a type paired with one it is built from are skipped; enums are compared only with enums. Each set has a field-by-field table that highlights fields only some members have and fields whose written types differ. Stored as `types.duplicates` (not with `--no-analysis`).
- Types tab: interfaces, type aliases, enums and field-only classes (DTOs, entities) with their fields, what they are built from (`extends` · `&`), and where they are used — as a parameter, return type, props (including `const C: FC<Props>`), field of another type, or inside a function body (`as T`, `const x: T`, `useQuery<T>`; a callback counts for the function around it). Filter by name or field, kind, feature, or only types nothing uses. Stored as `types` in graph.json; the side panel of a function lists the types it uses. Only written type annotations are read (no inferred types).
- Guessed interface links: HTTP and Socket.io edges that were not settled statically carry `guesses` in graph.json (`guess.ternary`, `guess.fallback`, `guess.getter`, `guess.prefix`, `guess.paramToRoute`, `guess.socketWrapper`). Route-matching guesses go on the call → endpoint edge; endpoint → handler is always settled. The viewer draws guessed HTTP links dashed and guessed Socket.io links faded (still dotted), and marks them "guessed" in the side panel with the reasons. An edge stays settled if at least one of the calls merged into it was settled. Not guesses: `process.env.X || 'default'`, `${id ?? ''}`, ternary branches that end in the same path, a getter with a single own return. A known socket wrapper name (`sendEvent` …) is no longer treated as name-only when its declaration is itself detected as a wrapper (its argument position is then used too), whatever order the files are read in; a wrapper around a name-only wrapper is still a guess. A ternary URL with a branch that cannot be resolved is a guess.
- Side panel: functions and methods show their signature (parameters and the written return type, up to 160 characters, stored as `signature` in graph.json), and an Analysis section lists the duplicates, call cycles and import cycles the selected node belongs to. Clicking a name there opens it in the focus view.
- `--verify-duplicates`: the question now asks whether the two functions behave the same (not just whether one could replace the other), and answers below `classify.minConfidence` are shown as unsure and not counted as the same. The changed question invalidates the Jev cache for duplicate checks, so the next build asks again (and is billed again).
- `init` asks whether to use Jev for classification and for checking duplicates (default no) and saves it as `"jev"` in the workspace; the skill asks the same at the start.
- Analysis tab: duplicate functions (structural fingerprints; identical sets and similar pairs, across repos), call cycles (mutual recursion) and import cycles, filterable by kind, similarity, feature and name. `--verify-duplicates` asks Jev whether the top candidates do the same job (sends function bodies). `--no-analysis` turns it off; settings under `analysis`.
- Feature rules with the same name are merged into one feature (first group / color / description wins; matching order is unchanged).
- The build prints each repo's feature distribution (`Features of <repo> (N files): [Group n (%): Feature n, …], Other n (%)`) so the rules can be checked without opening the map.
- SKILL.md: config format, glob syntax (picomatch, `[[]` for brackets), where to find feature boundaries (doc front matter `paths:`), targets for features, groups and Other, and a build → check → repeat loop.
- `init` marks the drafted configs with `"draft": true`; the build refuses to run until the rules are refined and the line is deleted (`--allow-draft` to override). The build also warns about features that match 0 files.
- Feature groups: `"group"` on a feature and optional `"groups"` with color and description. The viewer legend becomes a repo › group › feature tree with group checkboxes, expand / collapse all, and the All on / All off buttons above it.
- Adding groups changes the feature descriptions sent to Jev, so the Jev cache of that repo is rebuilt on the next `--classify` run.
- Run straight from GitHub with `npx -y github:frankzoey-lab/code-atlas` (built by the `prepare` script).
- When publishing to npm, bring back the shorter `npx code-atlas …` in README.md, README.ko.md and skills/code-atlas/SKILL.md.

## 0.1.0

First public release.

- Extract files, functions, components, hooks, classes and methods with call · render · import edges (ts-morph type checker, path aliases, barrel re-exports, NestJS DI).
- Multi-repo workspaces with HTTP (axios · fetch ↔ NestJS routes) and Socket.io interfaces, unmatched-interface report.
- `code-atlas init`: import local paths or git URLs, auto-detect frontend/backend links and draft feature rules.
- Viewer: focus view (callers ← item → callees), full map, feature colors, doc-comment tooltips, open in VS Code · Cursor · WebStorm · IntelliJ · Zed, English · Korean, light · dark.
- Optional TypeSafe Jev classification for files that match no feature rule (`--classify`).
- Claude Code plugin with a `code-atlas` skill.
