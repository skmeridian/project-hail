# 0020. Publish saved issue builds against the current base

- Status: Accepted
- Date: 2026-12-29

## Context

A saved issue build can wait while the default branch moves. Rebuilding it after every move wastes agent work, while publishing it without checking changed files can lose the base branch's changes. A fixed recheck count also makes the result depend on how often Hail looked.

## Decision

A saved result is eligible for publication only while its plan digest still matches. Before its first push, compare the planned paths and the result's changed paths with the current default branch. When none overlap, keep the saved result. When paths overlap, merge the exact current base tip with the saved commit as git objects. A clean merge keeps the saved result; a conflict sends the issue back to planning, subject to the existing replan limit. Do not count looks or add a recheck limit.

## Consequences

The result does not need another agent turn when the base moves without a conflict. A conflicted result gets a new plan, and checking a merge needs the exact base commit to be available in the checkout's object database. The old `build.max_rechecks` setting is no longer used; ADR 0008 remains unchanged as historical context.
