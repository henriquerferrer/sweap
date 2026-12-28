# Working in this repo

## This repo is public: name no private project or person

sweap is developed against private projects and used by real people. None of them may be named anywhere that ships from this repo:

- files: `plugin/`, `scripts/`, `docs/`, `roadmap/`, tests and fixtures
- commit messages, branch names
- pull request and issue titles, bodies and comments, release notes

Write the generic form instead:

- Projects that run sweap are **consumer A, B and C**. A consumer's PR is "consumer A PR 403", with no `#`, because `#403` links to this repo's own PR 403.
- People are described by role ("the maintainer", "a tester"), never by name.
- Paths start at `~/`, never at a home directory such as `/Users/<name>/`.

Don't document which consumer is which, here or anywhere in the repo. That mapping stays private.

The same goes for screenshots, recordings, logs and transcripts pasted into docs or PRs: check them for names, repo slugs and paths before they go in.

### The guard

`scripts/no-private-names.sh` runs before every Bash call (see `.claude/settings.json`). It denies a `gh pr`, `gh issue`, `gh api`, `gh release` or `gh repo create|edit` call, reads included, when its command line or a file it reads (`--body-file`, `--notes-file`, `--input`, `-F k=@file`) matches a name. One of those it can't read (a `$VAR` or quoted path, a relative path, stdin with no heredoc) is denied, not skipped: pass a plain absolute path. A bare `-F file` is read when it is a plain existing file, and otherwise not checked, so use `--body-file`. One call is never checked: a lone read-only `gh api` (one command, one endpoint, only the flags `-H`, `--jq`, `-q`, `--cache`, `--hostname`, `--paginate`, `-i`, and `-X GET` / `--method GET`), because a GET publishes nothing.

Pushes are checked by git's own pre-push hook, `scripts/git-hooks/pre-push`, which scans what is pushed: every commit new to that remote (diff and message), annotated tag messages and the ref names, from any worktree and however the push is written. Install it once per clone, with the absolute path the guard prints:

```
git config core.hooksPath "<this clone>/scripts/git-hooks"
```

Run it on its own, not in the same call as a push. Until then the guard denies `git push` and `git -C <dir> push`; other spellings of a push aren't recognised, and git skips a hook that isn't installed. Never push with `--no-verify` or with `core.hooksPath` repointed: the guard denies both. Pushes to other repos from a session here are not checked.

The names live outside the repo, one extended regex per line, in `~/.config/sweap/private-names` (override with `SWEAP_PRIVATE_NAMES`). If that file is missing or empty, has a blank line or trailing whitespace, or has a pattern `grep -E` can't read, both checks deny everything they check (the lone `gh api` read aside).

When it denies, reword the text to the generic form and retry. Never bypass it, and never add the names to the repo to "fix" it. The guard only catches names on its list, so you still have to check text yourself.
