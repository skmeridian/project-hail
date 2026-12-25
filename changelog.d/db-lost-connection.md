Fixed: a database connection lost while a transaction was open but idle ended the whole worker process. Now only that transaction fails, and its job is retried like any other after a connection loss.
