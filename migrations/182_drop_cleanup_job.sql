-- The job kind run.cleanup-workspace is gone: the cleaning pass of each host
-- removes what is left on its disk. A queued job of that kind would never be
-- claimed again, so it is removed. Ended ones go with the retention of jobs.
DELETE FROM job WHERE kind = 'run.cleanup-workspace' AND state = 'queued';
