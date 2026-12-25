# Source layout

Project Hail is one package split into modules with a fixed dependency direction. Every module holds tested library code and none is wired into a running bot yet; each directory's README states its responsibility, what it may import, and how far it has got.

```
cli, webhook        entry points: wire things together, hold no rules
      |
   pipeline         review / fix / gate / merge handlers
      |
forge, runners,     adapters behind interfaces
reviewers
      |
    core            job queue, threads, state machine
      |
    util            small pure helpers, no dependencies
```

Arrows point downwards only. A module may import from the modules below it, never from a module above it or beside it, unless its README says so.

The diagram shows the main line. The other modules (`config`, `secrets`, `security`, `authz`, `workspace`, `policy`, `observability`, `supervisor`, `deploy`) sit beside it. The full table, with what each module may import, is in [`AGENTS.md`](../AGENTS.md#layout-and-dependency-direction), and `test/docs/layout.test.ts` checks it against the imports in the tree.
