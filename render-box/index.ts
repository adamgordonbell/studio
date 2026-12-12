import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as aws from "@pulumi/aws";
import * as pulumi from "@pulumi/pulumi";

// One box for studio renders (bin/render-box drives it), in whichever AWS account and region the stack
// points at. SSH is open to one address range only. The box powers itself off after `idleHours` with no
// render or upload, so a forgotten box can't run up a bill: on-demand, that's a stop (the disk stays
// and is billed); spot, a terminate. `render-box down` (pulumi destroy) removes everything.
//
// Stack config, all optional (Pulumi.example.yaml documents each):
//   aws:region, aws:profile       the AWS provider's own; default: AWS_REGION / AWS_PROFILE / the credential chain
//   render-box:instanceType       default c7i.24xlarge (96 vCPU, 192 GB)
//   render-box:spot               default false (on-demand)
//   render-box:idleHours          default 4
//   render-box:sshCidr            default: this machine's public address, /32
//   render-box:sshPublicKeyPath   default ~/.ssh/id_ed25519.pub
//   render-box:tags               default {}; a JSON object of extra tags
//   render-box:dvcRemotes         default []; s3:// DVC remotes the box may read, e.g. '["s3://my-bucket/dvc"]',
//                                 so it fetches tracked media from them itself (bin/dvc-plan) instead of the laptop
//                                 uploading it. Read-only, through an instance role: no keys on the box.
//   render-box:outbox             default none; an s3:// prefix the box may write to (and nothing else), e.g.
//                                 s3://my-bucket/render-box-outbox. Renders come home through it, and media made on the
//                                 box goes into DVC from it without a download (bin/render-box outbox).
const cfg = new pulumi.Config();
const instanceType = cfg.get("instanceType") ?? "c7i.24xlarge";
const idleHours = cfg.getNumber("idleHours") ?? 4;
// Spot is about a fifth of the price, but AWS can reclaim it mid-render (it has, 80% into a 4k
// render), and a spot box can't be stopped, only terminated. On-demand when a render has to land.
const spot = cfg.getBoolean("spot") ?? false;

// The public address of the machine running the program, as a /32.
async function callerCidr(): Promise<string> {
  const res = await fetch("https://checkip.amazonaws.com");
  const ip = res.ok ? (await res.text()).trim() : "";
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip))
    throw new Error("could not look up this machine's public address; set it: pulumi config set sshCidr <cidr>");
  return `${ip}/32`;
}
const sshCidr: pulumi.Input<string> = cfg.get("sshCidr") ?? callerCidr();

const sshPublicKeyPath = (cfg.get("sshPublicKeyPath") ?? "~/.ssh/id_ed25519.pub").replace(/^~(?=\/|$)/, os.homedir());
if (!fs.existsSync(sshPublicKeyPath))
  throw new Error(
    `no SSH public key at ${sshPublicKeyPath}: make one (ssh-keygen -t ed25519) or name yours: pulumi config set sshPublicKeyPath <path>`,
  );

// Every resource carries these. render-box:tags adds to them, for cost allocation or an account's
// tag policy: pulumi config set tags '{"owner":"your-name"}'
const extraTags = cfg.getObject<Record<string, unknown>>("tags") ?? {};
if (
  typeof extraTags !== "object" ||
  Array.isArray(extraTags) ||
  Object.values(extraTags).some((v) => typeof v !== "string")
)
  throw new Error(`render-box:tags must be a JSON object of string values, e.g. '{"owner":"your-name"}'`);
const tags: Record<string, string> = {
  Name: "render-box",
  purpose: "studio-render",
  ...(extraTags as Record<string, string>),
};

const ami = aws.ec2.getAmiOutput({
  owners: ["099720109477"], // Canonical
  mostRecent: true,
  filters: [{ name: "name", values: ["ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*"] }],
});

const vpc = aws.ec2.getVpcOutput({ default: true });

const sg = new aws.ec2.SecurityGroup("render-box", {
  vpcId: vpc.id,
  ingress: [{ protocol: "tcp", fromPort: 22, toPort: 22, cidrBlocks: [sshCidr] }],
  egress: [{ protocol: "-1", fromPort: 0, toPort: 0, cidrBlocks: ["0.0.0.0/0"] }],
  tags,
});

const key = new aws.ec2.KeyPair("render-box", {
  publicKey: fs.readFileSync(sshPublicKeyPath, "utf8").trim(),
  tags,
});

const userData = `#!/bin/bash
set -e
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -yq ffmpeg rsync curl ca-certificates fonts-liberation fonts-noto-color-emoji \\
  libnss3 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libdrm2 libxkbcommon0 libxcomposite1 \\
  libxdamage1 libxfixes3 libxrandr2 libgbm1 libpango-1.0-0 libcairo2 libasound2t64 python3-venv
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -yq nodejs
snap install aws-cli --classic   # bin/render-box's DVC fetch (render-box:dvcRemotes)
npm i -g npm@11
# studio needs ffmpeg 7+ (-/filter_complex); Ubuntu 24.04 ships 6.1
curl -fsSL https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz | tar xJ -C /tmp && cp /tmp/ffmpeg-*-static/ff{mpeg,probe} /usr/local/bin/
# power off after ${idleHours} h with nothing running: box/busy says what counts, box/idle-watch is the watch
# (bin/render-box up installs the same two files on a box made before a change to them)
cat > /usr/local/bin/render-box-busy <<'BUSY'
${fs.readFileSync(path.join(__dirname, "box", "busy"), "utf8")}BUSY
cat > /usr/local/bin/idle-watch <<'IDLE'
${fs.readFileSync(path.join(__dirname, "box", "idle-watch"), "utf8").replace("__IDLE_HOURS__", String(idleHours))}IDLE
chmod +x /usr/local/bin/render-box-busy /usr/local/bin/idle-watch
printf "*/10 * * * * root /usr/local/bin/idle-watch\n@reboot root touch /var/lib/render-box-active\n" > /etc/cron.d/idle-watch
touch /var/lib/render-box-active /var/lib/render-box-ready
`;

// Read access to the DVC remotes, as an instance role (the box's AWS CLI picks it up from the instance
// metadata). Only when dvcRemotes names some; without it bin/render-box uploads tracked media as before.
const dvcRemotes = (cfg.getObject<string[]>("dvcRemotes") ?? []).map((u) => {
  const m = /^s3:\/\/([^/]+)\/?(.*?)\/?$/.exec(u);
  if (!m) throw new Error(`render-box:dvcRemotes: not an s3:// URL: ${u}`);
  return { bucket: m[1], prefix: m[2] };
});
const outboxUrl = cfg.get("outbox")?.replace(/\/+$/, "");
const outboxTarget = outboxUrl
  ? (() => {
      const m = /^s3:\/\/([^/]+)\/(.+)$/.exec(outboxUrl);
      if (!m) throw new Error(`render-box:outbox: not an s3://bucket/prefix URL: ${outboxUrl}`);
      return { bucket: m[1], prefix: m[2] };
    })()
  : undefined;
// the outbox is the box's only write: one inside a DVC remote would let the box write into the store
for (const r of dvcRemotes)
  if (
    outboxTarget &&
    outboxTarget.bucket === r.bucket &&
    (!r.prefix || `${outboxTarget.prefix}/`.startsWith(`${r.prefix}/`))
  )
    throw new Error(
      `render-box:outbox ${outboxUrl} is inside the DVC remote s3://${r.bucket}/${r.prefix}: give it a prefix of its own`,
    );
let instanceProfile: aws.iam.InstanceProfile | undefined;
if (dvcRemotes.length || outboxTarget) {
  const role = new aws.iam.Role("render-box", {
    assumeRolePolicy: JSON.stringify({
      Version: "2012-10-17",
      Statement: [{ Effect: "Allow", Principal: { Service: "ec2.amazonaws.com" }, Action: "sts:AssumeRole" }],
    }),
    tags,
  });
  new aws.iam.RolePolicy("render-box-s3", {
    role: role.id,
    policy: JSON.stringify({
      Version: "2012-10-17",
      Statement: [
        // the box writes into the outbox and nothing else; the laptop collects and deletes
        ...(outboxTarget
          ? [
              {
                Effect: "Allow",
                Action: ["s3:PutObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"],
                Resource: `arn:aws:s3:::${outboxTarget.bucket}/${outboxTarget.prefix}/*`,
              },
            ]
          : []),
        ...(dvcRemotes.length
          ? [
              {
                Effect: "Allow",
                Action: ["s3:GetObject"],
                Resource: dvcRemotes.map((r) => `arn:aws:s3:::${r.bucket}/${r.prefix ? `${r.prefix}/` : ""}*`),
              },
            ]
          : []),
        // ListBucket lets a missing object answer 404 rather than 403; only under each remote's prefix
        ...dvcRemotes.map((r) => ({
          Effect: "Allow",
          Action: ["s3:ListBucket"],
          Resource: `arn:aws:s3:::${r.bucket}`,
          ...(r.prefix ? { Condition: { StringLike: { "s3:prefix": [`${r.prefix}/*`] } } } : {}),
        })),
      ],
    }),
  });
  instanceProfile = new aws.iam.InstanceProfile("render-box", { role: role.name, tags });
}

const box = new aws.ec2.Instance(
  "render-box",
  {
    ami: ami.id,
    instanceType,
    keyName: key.keyName,
    vpcSecurityGroupIds: [sg.id],
    associatePublicIpAddress: true,
    // on-demand: a power-off (render-box stop, or the idle watch) stops the box and keeps its disk —
    // caches, packages — for a fast next render. Spot can only terminate, and EC2 refuses to have the attribute
    // set on a spot instance at all (UnsupportedOperation), so it is left out there.
    instanceInitiatedShutdownBehavior: spot ? undefined : "stop",
    instanceMarketOptions: spot
      ? { marketType: "spot", spotOptions: { spotInstanceType: "one-time", instanceInterruptionBehavior: "terminate" } }
      : undefined,
    rootBlockDevice: { volumeSize: 200, volumeType: "gp3", deleteOnTermination: true, tags },
    userData,
    iamInstanceProfile: instanceProfile?.name,
    // the role's credentials only to a request with a session token (IMDSv2), and only from the box itself (one
    // hop): a page Chrome renders can't fetch them through a redirect
    metadataOptions: { httpTokens: "required", httpPutResponseHopLimit: 1, httpEndpoint: "enabled" },
    tags,
  },
  {
    // userData runs once, at first boot, and changing it needs a stop/start a one-time spot box can't
    // do: edits to it take effect on the next box. (The root volume resizes in place.)
    // ami: the lookup is mostRecent, so a new Ubuntu release would otherwise replace the box (and its
    // cached disk) on the next `up` — it did once. A fresh box picks up the new image.
    ignoreChanges: ["userData", "ami"],
  },
);

export const publicIp = box.publicIp;
export const ssh = pulumi.interpolate`ssh ubuntu@${box.publicIp}`;
export const instanceId = box.id;
// bin/render-box makes its AWS CLI calls (start, stop, describe) in the region the box is in
export const region = aws.getRegionOutput().region;
// bin/render-box: where the box drops renders and media for the laptop to collect (none: rsync, as before)
export const outbox = outboxUrl ?? "";
