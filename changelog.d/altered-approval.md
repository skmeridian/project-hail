Security: An external reviewer's approval in words counts only while the text is shown and nobody but the reviewer changed it. Before, an account with write access could turn the reviewer's comment into an approval. Findings and refusals still count from a changed or hidden text.

Changed: On GitLab, Gitea, Bitbucket and Azure DevOps a `comment-pattern` reviewer can approve only in a comment that was never changed after it was posted, because Hail cannot tell there who changed it. `hail config check` warns when such an approval is required.
