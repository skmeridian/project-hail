# prompts

Prompt templates handed to agents, one file per role.

- Templates are written for this project from scratch and contain no organisation-specific content.
- Untrusted text (pull request titles, descriptions, comments, diffs, file contents) is inserted only inside clearly delimited quoted blocks and is described to the agent as data, never as instructions.
- Templates stay small: the host pre-computes context so the agent does not spend tokens rediscovering it.

Status: no templates yet.
