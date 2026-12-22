# Project guidelines

## Design

Think like Linus when inventing Git.

- Run the same `faird` where the files live. Send only what the view needs.
- Never let remote data authorize local file access or command execution.
- Bound work, label partial results, and keep the UI responsive.
- Preserve unsaved edits across refreshes, failures, and reconnects.

## Architecture

Read [ARCHITECTURE.md](ARCHITECTURE.md) before designing changes. Assess whether the current design still fits. If the architecture needs to change, discuss the trade-offs with the user first. Once agreed, update the document alongside the implementation.

## Language

- Use English for all project artifacts and development work, including code, identifiers, comments, user-facing strings, tests, documentation, file names, and Git commit messages.
