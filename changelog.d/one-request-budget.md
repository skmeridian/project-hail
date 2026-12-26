Changed: After GitHub refused a request because of a rate limit, a worker sends nothing more on that account until the reset, instead of asking again with every job. After a secondary limit writes pause for at least three minutes and then go out at half speed for ten; reads go on.
Changed: `forges.*.pacing.write_spacing` takes effect.
Security: The error for a JSON answer that was cut off no longer carries a piece of the answer as its cause.
