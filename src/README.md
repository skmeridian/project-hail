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
    core            job queue, threads, state machine, config
      |
    util            small pure helpers, no dependencies
```

Arrows point downwards only. A module may import from the modules below it, never from a module above it or beside it, unless its README says so.
