---
name: verify-process
description: Validates Petriflow process XML with the Petriflow MCP server and fixes what it reports. Use when a process in processes/*.xml was created or modified and must be checked, or when the user asks to "validate", "check" or "verify" a process or its actions. Not for designing or writing a process (use create-process) or its actions (use create-action).
compatibility: Requires the Petriflow MCP server and its tools (the public server https://ai.petriflow.org/mcp or a self-hosted one).
metadata:
  version: 0.3.0
---

# Verify Petriflow Process

## Overview

Validate every process statically with the Petriflow MCP server. Never replace
validation with reading the XML by eye. Validation is the definition of done
for a process file; this skill does not deploy a process or run it on an
engine.

## Without a workspace

Some clients cannot read or write files (a chat without a project folder).
Then validate the XML the user pasted or that you produced in the
conversation, with the same steps:

- Take `appId` from the process id (the `<app_name>` before the `/`); ask the
  user when the id has no such prefix.
- Propose fixes as below. Once approved (or at once for XML you wrote in this
  task), give the whole corrected process as one XML code block, validated
  before you give it, never a fragment to merge by hand.
- Skip the git hash check. When the XML in the conversation may be older than
  the user's copy, ask them to paste the current one.
- Several cooperating processes: ask for all of them, then validate them in
  the order described below.

## Validate

1. If the Petriflow MCP server does not answer, say so and stop. Never replace
   validation with reading the XML by eye.
2. Get the available Petriflow versions: read resource `petriflow://versions`;
   if resources aren't provided, call `list_versions`. Versions follow semver.
   Use the latest, unless the user or project pins another.
3. Call `validate_process` with that version, the raw XML and `appId` set to the
   application folder name (`<app_name>`). The server requires the process id
   to be `<app_name>/<process_name>` when `appId` is set.
4. For every returned issue: quote it, locate the element in the XML, and
   propose a concrete fix as a diff. Group related issues.
5. If validation against the latest version fails on constructs that belong to
   an older Petriflow release, report it and ask whether to migrate the process
   to the latest version or pin the older one. Do not choose silently.
6. Apply the fixes, then re-validate the updated XML. Repeat until there are no
   errors. Report remaining warnings.
    - A file the agent is writing in the current task (e.g. from
      `create-process` or `create-action`): apply fixes directly and list
      them in the report.
    - An existing or user-written file: apply fixes only after the user
      approved the proposed diff. When the workspace is a git repository,
      compare `git hash-object` (first 8 characters) of the file with the hash
      you noted when you last read or wrote it, or with the `Hash` column of
      the application `README.md`: the user may have edited it elsewhere (for
      example in the Petriflow builder). Re-read a file that differs and keep
      the user's changes.

Several cooperating processes: validate the processes that others reference
(via caseRef, taskRef or case creation) before the processes that reference
them, in the "Deploy order" of `processes/<app_name>/README.md`, also across
applications.

## Quick reference

| Need                             | Tool                                     | Approval                     |
|----------------------------------|------------------------------------------|------------------------------|
| List language versions           | `petriflow://versions` / `list_versions` | no                           |
| Check XML                        | `validate_process`                       | no                           |
| Check one action                 | `validate_action` (see `create-action`)  | no                           |
| Detect edits made elsewhere      | `git hash-object <file>`                 | no                           |
| Apply fix to file                | edit                                     | only for existing/user files |

## Report

End with: Petriflow version used; validation issues → fixes → final state;
remaining warnings; for existing or user-written files, the fixes the user
approved and the ones still proposed.

## Common mistakes

- Hardcoding a Petriflow version instead of looking up the latest.
- Choosing between migrating and pinning an older version without asking.
- Calling `validate_process` without `appId`, so the application-scoped id rule
  is not enforced.
- Reporting "valid" without having run `validate_process` on the final file.
- Re-validating the old XML after edits.
- Applying fixes to an existing or user-written file without the user's
  approval of the diff.
- Mixing up the Petriflow version and the process `<version>`.
- Fixing a file from a copy that the user has edited elsewhere since you read
  it.
