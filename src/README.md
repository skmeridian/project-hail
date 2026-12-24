# Source layout

Project Hail is one package split into modules with a fixed dependency direction. Nothing here is implemented yet beyond `util/threadKey.ts` and the CLI stub; each directory's README states what will live there and what it may import.

```
cli, webhook        entry points: wire things together, hold no rules
      |
   pipeline         review / fix / gate / merge handlers
      |
forge, runners,     adapters behind interfaces
reviewers
      |
    core            job queue, threads, state machine, config
      |
    util            small pure helpers, no dependencies
```

Arrows point downwards only. A module may import from the modules below it, never from a module above it or beside it, unless its README says so.
