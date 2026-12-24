# render-box: recommended render infrastructure

A 4K or long Studio render pins a laptop for a long time. This is the setup we recommend instead: one big EC2 box in your own AWS account, a Pulumi program that creates it (`index.ts`), and a driver script (`bin/render-box`) that uploads what changed, renders there and copies the mp4 back. The laptop only reads files; everything that costs CPU (compile, graphics, decks, Remotion) runs on the box.

Nothing here is tied to one account. Region, size, pricing model, SSH range and tags are stack config, and the settings that make Remotion fast on a many-core box are [written down with the reason for each](#why-the-settings-are-what-they-are), so they carry over if you build the box some other way.

```
render-box up                                    # create/refresh the box, open SSH to this machine (~3 min first time)
render-box render <project>/<script>.md --4k     # → <project>/out/<script>-4k.mp4
render-box render <project>/<script>.md --changed --4k   # re-render only what changed, spliced in
render-box run <project>/<script>.md -- <cmd…>   # any job, in Studio's folder on the box, with the render's environment
render-box status                                # the box, how long it has been up, idle power-off, jobs, disk, outbox
render-box attach <name>                         # follow a job again after a dropped connection
render-box get <project>/<script>.md --4k        # fetch the box's last render again
render-box ip | ssh [cmd…]                       # its address; a shell on it
render-box outbox [ls|put|get|dvc]               # files the box made, home or into DVC (§ The outbox)
render-box stop [--force]                        # power off, disk + caches kept; `up` resumes in ~1 min
render-box down [--force]                        # destroy the box and its disk
```

`just box …` from the Studio checkout runs it. To have `render-box` itself on PATH, symlink `bin/render-box` into a directory that is (the script follows the link back). Flags other than `--4k` pass through to `motion render`; `--4k` can go anywhere. Without it the render uses the script's own `OUTPUT`.

Jobs run detached from the SSH session (`box/run`): a dropped connection leaves the render going, and `render-box attach <script>` picks its output up again. `stop` and `down` refuse while a job is running (`--force` to insist). The scripts that run on the box are in `box/`, each saying what it does; `up` copies them over.

## Use your own AWS account

You need the [Pulumi CLI](https://www.pulumi.com/docs/install/), the AWS CLI, Node, `rsync`, `ffprobe`, and AWS credentials that can create EC2 instances, security groups and key pairs (and, with `dvcRemotes` or `outbox`, an IAM role and instance profile, and S3 access to those buckets from the laptop). The account needs a default VPC in the region you pick.

```bash
cd render-box
npm ci

# 1. State: any Pulumi backend works.
pulumi login                      # Pulumi Cloud; or `pulumi login --local`, or `pulumi login s3://<bucket>`
pulumi stack init dev             # any name; its config lands in Pulumi.dev.yaml, which is git-ignored

# 2. Credentials: the standard AWS chain. Nothing here names a profile.
export AWS_PROFILE=<your-profile>            # or SSO, or environment keys
pulumi config set aws:region <your-region>   # or leave it to AWS_REGION / the profile's region

# 3. Optional: everything below has a default.
pulumi config set instanceType c7i.24xlarge             # the default
pulumi config set spot false                            # the default: on-demand
pulumi config set idleHours 4                           # the default
pulumi config set sshCidr 203.0.113.0/24                # default: this machine's public address, /32
pulumi config set sshPublicKeyPath ~/.ssh/id_ed25519.pub   # the default
pulumi config set tags '{"owner":"your-name","team":"video"}'   # default: none

# 4. The box.
./bin/render-box up
```

[`Pulumi.example.yaml`](Pulumi.example.yaml) has the same keys as a file, with a note on each.

| Config key | Default | What it sets |
|---|---|---|
| `aws:region` | `AWS_REGION`, or your profile's region | Where the box runs. Pick one near you: the upload is the slow part of a first render. |
| `aws:profile` | unset (`AWS_PROFILE` and the standard chain) | A named profile for this stack. `bin/render-box` uses the same one for its AWS CLI calls. |
| `render-box:instanceType` | `c7i.24xlarge` | The box's size; see [Sizing and cost](#sizing-and-cost). Changing it replaces the box. |
| `render-box:spot` | `false` | `true` for a spot instance. |
| `render-box:idleHours` | `4` | Hours with nothing running (`box/busy`) before the box powers itself off. |
| `render-box:sshCidr` | this machine's public address, `/32` | The only range allowed in, on port 22. Unset, it is looked up on every `render-box up`, so a changed address is fixed by running `up` again. |
| `render-box:sshPublicKeyPath` | `~/.ssh/id_ed25519.pub` | The public key installed on the box. |
| `render-box:dvcRemotes` | `[]` | S3 DVC remotes the box may read ([§ DVC media](#dvc-media)). |
| `render-box:outbox` | unset | An S3 prefix the box may write to, and nothing else ([§ The outbox](#the-outbox)). |
| `render-box:tags` | `{}` | A JSON object of extra tags for every resource, for cost allocation or an account's tag policy. They are added to `Name: render-box` and `purpose: studio-render`. |

**SSH key.** The box accepts one key. If you have none, `ssh-keygen -t ed25519` makes the default one. `bin/render-box` connects with the private key beside the configured public key (`RENDER_BOX_SSH_KEY=<path>` overrides it). A key that lives only in an agent or a hardware token works too, as long as `sshPublicKeyPath` names its public half.

**Start, stop and status** go through the AWS CLI, since they are runtime state and not config. The box's address is read from AWS each time, because it changes on every start.

## Sizing and cost

Prices below are approximate on-demand rates at the time of writing and differ by region; check the EC2 pricing page for yours.

- **Instance family.** Rendering is CPU-bound and there is no GPU, so use a compute-optimised (`c7i`) or general-purpose (`m7i`) family. Memory matters as much as cores at 4K: the default sharded render (8 processes × 8 tabs) was tuned on 192 GB, and a 96 GB box once ran out of memory at 6 × 8.
- **Size.** The default, `c7i.24xlarge` (96 vCPU, 192 GB, about $4.30/h), is what the settings below were measured on. One render uses well under half of its cores, so a 48-vCPU box with the same memory (`m7i.12xlarge`, about $2.40/h) is the size to try if the default is more than you need. A 48-vCPU, 96 GB box (`c7i.12xlarge`) is cheaper still but may need fewer shards (`STUDIO_RENDER_SHARDS`). Neither smaller size has been timed against the default.
- **On-demand or spot.** Spot is roughly a fifth of the price, but AWS can reclaim the box at any moment (it has, 80% into a 4K render), and a spot box cannot be stopped, only terminated, so its caches go every time. On-demand is the default: use it when a render has to land, and `pulumi config set spot true` when losing one is fine.
- **Stop or destroy.** `render-box stop` powers an on-demand box off and keeps its 200 GB disk with every cache, so `render-box up` has it rendering again in about a minute and only what changed is rebuilt. The stopped disk still bills, about $16/month. `render-box down` destroys everything and costs nothing afterwards; the next `up` starts from an empty box. (Hibernation is not an option at this size: AWS caps it at 150 GB of RAM.)
- **Idle power-off.** A cron job on the box (`/usr/local/bin/idle-watch`, every 10 minutes) powers it off after `idleHours` with nothing running: `box/busy` says what counts (a job `render-box` started, Remotion, rsync, npm, ffmpeg, Studio's Python, an S3 copy), and a boot counts as activity. On-demand that is a stop, as `render-box stop`; spot, a terminate. A forgotten box costs a few hours, then the disk.
- **First render of a project** uploads the sources and installs packages. A 5.5 GB recording took about 4 minutes at 230 Mbit/s up. A full render reads the recordings themselves and builds no proxies ([architecture § Proxies](../docs/architecture.md#proxies)).
- **After that,** rsync sends only changes (seconds), the box keeps its own caches, and only changed pieces rebuild.

One measured data point: on a 2-minute 4K render (about 3,550 frames) the Remotion step ran at about 18 frames/s on the default box with the settings below.

## How sync works

The box mirrors the laptop's paths: your `$HOME` on the laptop exists on the box as a link to `/home/ubuntu`, worked out at run time. So the absolute symlinks in a project (`.studio`, `shared/`) resolve, and every Studio cache key (pre-cut sound by mtime+size, face bounds by picture hash) matches. Everything a render needs therefore has to live under your home directory. What goes up:

- Studio's `src/` and scripts (not `descript/`, `.venv`, `node_modules`)
- themes and stock clips kept outside Studio: the folders `STUDIO_THEMES_DIR` and `STUDIO_SHARED_DIR` name, and a `theme_dir:` in `studio.yaml` that points outside the project. They go up at the same paths and the box renders with the same two variables set. A theme inside the project goes up with it
- the graphics kit named by the script's `KIT` line, and its Slidev deck. There is no default kit: a script with no `KIT` line sends none, and a `KIT` line naming a folder that isn't there stops the render before anything is uploaded
- the project (a folder with `studio.yaml`), with its own `.studio` cache for slow-to-remake things (face bounds, graphics, built decks), minus takes, graded intermediates, `out/`, other scripts' caches, proxies (a full render reads the recordings), `.env` files, and raw heads that can't need a regrade. DVC-tracked media the box can fetch itself doesn't go up ([§ DVC media](#dvc-media))
- `lightgrade`, for a regrade on the box: Studio's own `src/tools/helpers/lightgrade`, on the box's PATH

Themes are found as Studio finds them: `STUDIO_THEMES_DIR` and `STUDIO_SHARED_DIR` from the environment, then `$STUDIO_ENV_FILE` or `~/.config/studio/.env`, then the project's `.env`. A `brand:` with no theme folder anywhere stops the render before anything goes up, rather than rendering in the default theme.

### DVC media

A project whose media is tracked with [DVC](https://dvc.org) on an S3 remote can have the box fetch it from the remote itself instead of the laptop uploading it: a recording of tens of gigabytes comes in over the box's own link, in the remote's region, rather than up a home connection. Give the box read access to the remote in the stack config, then `render-box up`:

```bash
pulumi config set --path 'dvcRemotes[0]' s3://my-bucket/dvc
```

That adds an instance role allowed to read objects (and list keys) under that prefix only; the box's AWS CLI picks it up, so no keys go on the box. On each render, `bin/dvc-plan` reads the project's `.dvc` pointers and the repo's default remote, and for each tracked file checks that it matches its pointer (`dvc status`) and that its object is on the remote (`files/md5/<xx>/<rest>`, DVC 3's layout; a directory pointer is read through its manifest). The box fetches those, eight at a time, skips any it already has at the right size, and sets the laptop's mtime on each so Studio's cache keys still match; the rsync leaves them out. Anything else (changed since `dvc add`, not pushed, or a box without the role) goes up with the rsync as before, and render-box says which and why: `dvc push` and the next render fetches it. `RENDER_BOX_NO_DVC=1` turns the fetch off for one render.

### The outbox

An S3 prefix the box can write to, and nothing else: it can't read the prefix back or write anywhere else (`index.ts` refuses an outbox inside a DVC remote).

```bash
pulumi config set outbox s3://my-bucket/render-box-outbox   # then: render-box up
```

With it, a render comes home through S3: the box uploads inside AWS, and the laptop downloads in parallel parts and deletes the copy. If that fails, the result comes back over rsync as before. It also takes anything else the box makes:

```bash
render-box outbox put /home/ubuntu/…/head-whitened.mp4 head-whitened.mp4   # the box uploads it (md5 + size as metadata)
render-box outbox ls
render-box outbox get head-whitened.mp4 ./head-whitened.mp4                # download here, remove from the outbox
render-box outbox dvc head-whitened.mp4 media/take/head.mp4                # into this repo's DVC remote, no download
```

`outbox dvc` copies the object to the repo's default DVC remote at its md5 address (an S3-side copy; the laptop's credentials do it, never the box's), unless an object is already there. The md5 is the one the box computed: the box refuses to put a file written to in the last 30 seconds, and the laptop refuses an object whose size isn't what the box recorded, but the md5 itself is taken on trust. It then writes `media/take/head.mp4.dvc` as `dvc add` would and git-ignores the file. The workspace gets the pointer, not the file: `dvc pull` fetches it, and a render on the box fetches it itself (§ DVC media). That is how media made on the box, a whitened or regraded recording, gets kept without a download.

Descript isn't re-synced on the box; it renders the cut on disk (the laptop's compile/preview already syncs). `--4k` sets `STUDIO_OUTPUT=4k`, which overrides the script's `OUTPUT` without editing it.

## Why the settings are what they are

Found the hard way; each one cost a failed or slow render.

| Setting | Why |
|---|---|
| `STUDIO_ENGINE=remotion` | Studio's default engine is the native renderer, but the box has no Rust toolchain and is set up and measured for Remotion. Every setting below is Remotion's. |
| `TMPDIR=/dev/shm/tmp` | Remotion writes every frame to its temp dir. At 4k that pinned the gp3 volume at its 125 MB/s cap (41% iowait, disk 98% busy): **315 s → 70 s** for a 20 s slice once moved to RAM. |
| 8 processes × 8 tabs (`STUDIO_RENDER_SHARDS`, `STUDIO_RENDER_CONCURRENCY`; override per render) | One Remotion process caps at one thread (Chrome IO, then the encoder) while the box sits ~88% idle. 8 × 8 rendered a 60 s 4K slice in 74 s against 155 s for 1 × 32, at 74% box CPU; more processes didn't help ([render-performance](../docs/render-performance.md#the-render-box)). The box-only `remotion.config.ts` concurrency (32) applies only when not sharded. |
| `REMOTION_OFFTHREAD_VIDEO=1` | The renderer plays video with `@remotion/media`'s `<Video>`, which decodes in every tab, in software on a box with no GPU: 8× slower here ([render-performance](../docs/render-performance.md#the-render-box)). This plays it with `<OffthreadVideo>` instead (`src/renderer/SrcVideo.tsx`); the two show the same frames. |
| `ulimit -n 65536` | 96 tabs hit Chrome's `ERR_INSUFFICIENT_RESOURCES` at the default 1024. |
| 120 s frame timeout, 16 GB frame cache (`box/setup` writes them into `remotion.config.ts`) | 4k frame extraction under load. The cache applies only unsharded: sharded renders split 40% of RAM across their processes, since 8 × 16 GB nearly filled the box on a 39-minute render. |
| `RENDER_BOX_TMPDIR=/home/ubuntu/tmp` for a long 4K render | `/dev/shm` is half the RAM (93 GB on 192 GB), and an 8-minute 4K render from a raw recording at 8 processes filled it (ENOSPC). On disk is slower, so only when RAM runs out. |
| ffmpeg 7 static in `/usr/local/bin` | studio uses `-/filter_complex`; Ubuntu 24.04 ships 6.1. |
| npm 11, `npm ci --legacy-peer-deps` | the lockfile's peer resolution (zod / anthropic sdk). |
| 200 GB root | Chrome refuses large media fetches when disk runs low; 4K recordings are big. |
| `--dns-result-order=ipv4first` | the box has no IPv6. |
| empty graphics deleted before a render | a failed kit render leaves a 0-byte file that later runs treat as built. |

## Known gaps

- **Render speed reading the recordings: unknown.** A full render reads each recording as it is ([architecture § Proxies](../docs/architecture.md#proxies)); the 18 frames/s figure above was taken reading 1080p and 2160p proxies with a keyframe every 6 frames. The box plays video with `<OffthreadVideo>` (`REMOTION_OFFTHREAD_VIDEO=1`), and `<OffthreadVideo>` on a raw 4K recording with keyframes seconds apart is the slow case that proxies were first made for. Not measured on the box yet; time the next 4K box render against that figure before concluding anything.
- **A regrade on the box needs `uv`,** which the box's first-boot script does not install (`lightgrade` is a uv script); it falls back to Studio's venv, untested on the box. Teeth whitening without the grade (`grade-whiten.py --no-grade --x264`) runs on the box through `render-box run`.
- **The default VPC is assumed.** `index.ts` puts the box in the region's default VPC with a public address. An account without one needs the VPC and subnet added to the program.
- **One box per stack, one user per box.** Paths are mirrored for one laptop home directory, and SSH is open to one range.
- **Slides captured on the box use Linux fonts.** A deck that asks for a system font (`ui-monospace`, `system-ui`) or shows emoji gets DejaVu and Noto there, not SF Mono and Apple's emoji, so a deck captured on the box does not match one captured on a Mac. To match, capture on the Mac first (`STUDIO_OUTPUT=4k studio compile <script>` writes `.studio/<script>/out/deck-<name>@2x/`); the upload carries it and the box reuses it. A deck that loads its fonts as web fonts is the same on both.
- **Long 4K recordings and many processes** stalled until Remotion's per-process copy of each recording was patched out ([render-performance § One copy of each recording per process](../docs/render-performance.md#one-copy-of-each-recording-per-process-patched-out)). With the patch, 8 × 8 renders a 46-minute 4K recording. Without it (a Remotion upgrade the patch no longer applies to), use `STUDIO_RENDER_SHARDS=2 STUDIO_RENDER_CONCURRENCY=16`.
- A Slidev deck capture failed once while two other 4K renders loaded the box (`reading 'meta'` in the page, probably the app not booting in the renderer's few seconds). Render deck videos on a quiet box.
- Several renders at once share the box fine, but start them one after another (each upload syncs the whole project).
- Changing `userData` in `index.ts` only affects the next box (`ignoreChanges`): `render-box down && render-box up` to pick it up. The idle watch is the exception: `up` reinstalls it from `box/`.
