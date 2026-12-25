Security: The fixer no longer sees review comments by accounts that are not trusted. Each comment, replies included, is judged by its own author's account id: only an account that may use `bot:fix`, or a configured external reviewer whose finding it is, gets its text to the fixer. Of any other thread the fixer is told only its id, file and line.

Changed: **Behaviour change:** a review thread in which a person's comment was withheld is never resolved by Hail and keeps blocking the merge until a person resolves it.
