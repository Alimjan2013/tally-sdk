# Releasing

A release is a version in `package.json`, a section in `CHANGELOG.md`, a git tag and a GitHub release. Apps install the tag. Nothing goes to npm.

## Add a changeset

A pull request that changes `src/` adds one, and CI fails without it:

```bash
bunx changeset
```

Pick the bump and write **one line, at most 120 characters** (a test checks): what changed for someone who uses the SDK. Why, how and the edge cases go in the pull request, which the changelog links. Two changes are two changesets.

- Good: `Breaking: people.create throws when the name is empty.`
- Too much: which methods, what happened before, and how to catch the error.

It lands as a Markdown file in `.changeset/`. For a change nobody outside notices, `bunx changeset --empty`.

| Bump | When |
|---|---|
| patch | A fix. No app has to change anything. |
| minor | Something new. What was there works as before. |
| major | An app may have to change something. The line starts with "Breaking:", and [upgrading](upgrading.md) says what to do. |

What counts as breaking: a name, an option or a route from the README or `docs/` that is gone or works differently; a table changed other than by adding to it; an answer that means something else under the same name. Files not named in `package.json`'s `exports` are internal.

Two things always get a line: a change to the database (a step runs when the app opens it, and going back to an older version doesn't undo it), and totals that change for data that is already there.

The text is public, so no real names, amounts or accounts (`test/no-real-data.test.ts` reads it too).

## Release

`.github/workflows/release.yml` runs on every push to main:

1. With changesets on main, it opens or updates the **Release** pull request, which raises the version, writes `CHANGELOG.md` and removes the changesets.
2. When the version in `package.json` has no tag yet, which is after that pull request merges, it runs the checks, then makes the tag and the GitHub release with that version's section of the changelog.

There is no calendar: merge the Release pull request when an app needs what is in it. The app then moves to the new tag in a pull request of its own, with a link to the release.

The workflow can open the pull request only when "Allow GitHub Actions to create and approve pull requests" is on (Settings, Actions, General). Without it, `bunx changeset version` in an ordinary pull request does the same.

A released version is never changed or moved. A mistake gets a new patch.

## A version to try first

For a big change, `bunx changeset pre enter next` makes the Release pull request count `X.0.0-next.0`, `-next.1` and so on. GitHub marks those as pre-releases, and an app gets one only by naming its tag. When it has proved itself, `bunx changeset pre exit` makes the next one `X.0.0`, with every line since the last full version.
