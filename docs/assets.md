# Asset Management (DVC)

Source videos and resources are tracked with [DVC](https://dvc.org/). Git holds pointer files (`.dvc`); the bytes live in the remote that `.dvc/config` names. This repo's remote is public and read-only over HTTPS (`https://media.corecursive.com`), so `dvc pull` needs no account or keys: it fetches each file by its hash.

Pushing to it needs write keys, which only the maintainer has. They live outside the repo: a second remote in the git-ignored `.dvc/config.local` (an S3-compatible bucket, with its key in an AWS profile) is made the default there. To keep your own projects' media in your own bucket, add a remote (`dvc remote add -d mine s3://<bucket>/dvc`) in the project's repo; a project outside this repo has its own DVC setup.

## Structure

One `.dvc` pointer file per tracked asset, next to the asset it represents:

```
examples/kubecon-promo/
  kubecon-promo.md       ← the script: a true input, in git directly
  media/host.mp4         ← actual video (gitignored, fetched via DVC)
  media/host.mp4.dvc     ← pointer in git (md5 + size)
  media/host.words.json  ← word timings and face positions: small, in git
```

An example's finished renders, `examples/<project>/out/<script>.mp4`, are in DVC too, so a fresh checkout can
watch every example without rendering it (renders take 15 s to 10 min each; a first compile adds minutes of proxies).
After a re-render the pointer is stale: `dvc add examples/<project>/out/<script>.mp4`, commit the `.dvc`, `dvc push`.
Render replaces the file by rename, so the cached copy (a hardlink) is never written through.

Stock background loops (`shared/`) and brand assets (logo, brand videos, fonts) are not part of an example: they come
from the project's theme or from folders outside Studio ([themes.md](themes.md)). A built-in theme's videos, if it has
any, are `.dvc` pointers in `deck/themes/<brand>/public/`; `motion data-pull <example>` fetches those too.

## Commands

```bash
# Fetch assets for one example
just motion data-pull kubecon-promo

# Fetch everything (slow — full dataset)
just motion data-pull

# Free disk space (removes local copies, keeps pointers)
just motion data-drop kubecon-promo

# Drop everything except one example + gc cache (best for switching projects)
just motion data-trim-except kubecon-promo

# Push after adding a new source video
just motion data-push my-talk
```

## Adding a new source video

```bash
# 1. Copy video into example directory
cp ~/recordings/host.mp4 examples/my-talk/media/host.mp4

# 2. Register with DVC (creates pointer file, adds to .gitignore)
dvc add examples/my-talk/media/host.mp4

# 3. Push bytes to the remote
just motion data-push my-talk

# 4. Commit the pointer
git add examples/my-talk/media/host.mp4.dvc
git commit -m "Add source video for my-talk"
```

To replace a video, repeat the same steps — `dvc add` updates the pointer in place.

## Cache locations

| Cache | Path |
|-------|------|
| Pipeline outputs | `~/.studio-cache/{example}/out/` |
| DVC content-addressed cache | `.dvc/cache/` (git-ignored), or wherever `.dvc/config.local` puts it: `dvc cache dir --local <path>` |

Pipeline outputs are outside the repo, and the DVC cache is git-ignored, so `git clean` on examples stays safe.
