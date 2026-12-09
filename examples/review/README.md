# Review: read-only project, results on the Mac

pi reviews a project it must not change, and writes its results to a folder on the Mac.

```sh
cd examples/review
applebox -p "Review ../.. for bugs. Write review.md and a todo.json of fixes to the outputs folder."
```

- **The project** (`../..`, this repo) is mounted read-only at its own path, so pi can't change it.
- **`./out`** is mounted read-write. Whatever pi saves there is on the Mac at once, and the run ends with a list of
  it. pi is told about both folders, and `$APPLEBOX_OUTPUTS` holds the outputs path for scripts.
- **The image:** [Dockerfile](Dockerfile) adds tools for reviewing: shellcheck, jq, tree.
