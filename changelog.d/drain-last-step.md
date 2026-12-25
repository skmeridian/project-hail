Fixed: `hail worker --mode drain` could end with a step left in the queue, when the job before it finished at the moment the worker asked for more work. It asks once more now.
