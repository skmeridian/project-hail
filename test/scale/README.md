# test/scale

A small load test of the job queue on a real Postgres. It takes about a minute and its times depend on the machine, so neither `pnpm test` nor `pnpm test:db` runs it. Run it by hand after a change to the claim SQL or the claim limits:

```
pnpm db:up
node --import tsx --test test/scale/queue.scale.ts
```

`HAIL_TEST_DATABASE_URL` must be set as for `pnpm test:db`.

- **Fairness and limits:** six workers, one busy repository with 60 pull requests and five small ones with 8 each. Every pull request is scanned, reviewed and merged. It fails when a job runs twice, when two jobs of one pull request run together, when a limit on heavy work is exceeded in any repository or overall, or when the small repositories have to wait for the busy one. It prints the throughput.
- **Deep queue:** 50,000 queued and 50,000 finished jobs in one repository beside 50 small ones. It prints the time of one claim and fails when the claim does not use its index.
- **After a pause:** 20,000 jobs that were put back for later, older than the ones that are due. It prints the time of an idle look and of a claim.

What is real: Postgres, the job store, the worker and its claim loop, the job runner and the limits. What is not: the code host is the in-memory fake, the handlers are stand-ins (a scan and a review are each a pause of 0.4 s), and all workers run in one process with a connection pool each. The numbers say how much the queue can carry, not how fast an installation reviews.
