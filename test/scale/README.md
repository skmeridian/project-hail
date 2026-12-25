# test/scale

A load test of the job queue on a real Postgres. It takes up to a few minutes and its times depend on the machine, so neither `pnpm test` nor `pnpm test:db` runs it. Run it by hand after a change to the claim SQL, the claim limits or the merge line:

```
pnpm db:up
node --import tsx --test test/scale/queue.scale.ts
```

`HAIL_TEST_DATABASE_URL` must be set as for `pnpm test:db`.

- **Fairness and limits:** six workers, one busy repository with 200 pull requests and five small ones with 20 each. It fails when a job runs twice, when a limit is exceeded in any repository or overall, when the small repositories have to wait for the busy one, or when pull requests that share a file merge at the same time. It prints throughput.
- **Deep queue:** 50,000 queued and 50,000 finished jobs in one repository beside 50 small ones. It prints the time of one claim and fails when the claim does not use its index.

What is real: Postgres, the job store, the worker and its claim loop, the job runner, the limits and the merge line. What is not: the code host is the in-memory fake, the handlers are stand-ins (the agent is a pause of 0.4 s), and all workers run in one process with a connection pool each. The numbers say how much the queue can carry, not how fast an installation reviews.
