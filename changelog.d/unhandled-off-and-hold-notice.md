Fixed: **Behaviour change:** a `bot:off` whose event is late or lost now stops a post, an answer in a review thread, a request to an outside reviewer and the start of an agent too, as it already stopped a push and a merge. Hail reads the comments once more directly before each of them. When they cannot be read, or the role of the account that wrote `off` cannot, nothing is sent and the job comes back.

Fixed: Hail no longer says that a merge hold is in force after the hold was lifted.
