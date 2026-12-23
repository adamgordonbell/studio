/**
 * Audit every .debackup under one or more parent folders: for each `<parent>/<project>/*.debackup`,
 * report the source media the backup references that is not on disk in that project folder.
 *
 * Usage: npx tsx scripts/audit-all-backups.ts <parent-dir> [<parent-dir> ...]
 */
import fs from "node:fs";
import path from "node:path";
import JSZip from "jszip";

const DIRS = process.argv.slice(2).map((d) => path.resolve(d));
if (DIRS.length === 0) {
  console.error("Usage: npx tsx scripts/audit-all-backups.ts <parent-dir> [<parent-dir> ...]");
  process.exit(1);
}

const AUDIO_EXTS = new Set([".wav", ".mp3", ".m4a", ".flac", ".mp4", ".mov", ".mkv", ".aac", ".ogg"]);

function scanDir(dir: string): Set<string> {
  const files = new Set<string>();
  function walk(d: string) {
    try {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        if (entry.name.startsWith(".")) continue;
        const full = path.join(d, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (AUDIO_EXTS.has(path.extname(entry.name).toLowerCase())) {
          files.add(entry.name);
          files.add(path.basename(entry.name, path.extname(entry.name)));
        }
      }
    } catch {}
  }
  walk(dir);
  return files;
}

interface MissingFile { name: string; duration: number; assetGuid?: string }

async function auditBackup(backupPath: string, folderPath: string): Promise<{ label: string; matched: number; missing: MissingFile[] }> {
  const buf = fs.readFileSync(backupPath);
  const zip = await JSZip.loadAsync(buf);
  const docFile = zip.file("document.json");
  if (!docFile) return { label: path.basename(backupPath), matched: 0, missing: [] };
  const doc = JSON.parse(await docFile.async("string"));

  const refs = doc.mediaLibrary?.mediaRefs || {};
  const diskFiles = scanDir(folderPath);

  let matched = 0;
  const missing: MissingFile[] = [];

  for (const [id, ref] of Object.entries(refs)) {
    const r = ref as Record<string, unknown>;
    const audio = r.audio as Record<string, unknown> | undefined;
    const trackSceneIds = audio?.trackSceneIds as string[] | undefined;
    if ((trackSceneIds?.length ?? 0) > 0) continue; // skip sequences

    const name = ((r.source || r.name || r.displayName || id.substring(0, 8)) as string);
    const duration = (audio?.duration as number) ?? 0;

    // Skip overdubs and very short clips (<10s)
    if (name.startsWith("overdub-")) continue;
    if (duration < 10) continue;

    const baseName = path.basename(name, path.extname(name));
    if (diskFiles.has(name) || diskFiles.has(baseName)) {
      matched++;
    } else {
      const assetGuid = (r.assetGuid || r.guid || (r.asset as Record<string, unknown>)?.guid) as string | undefined;
      missing.push({ name, duration, assetGuid });
    }
  }

  return { label: path.basename(backupPath, ".debackup"), matched, missing };
}

async function main() {
  const backups: { backup: string; folder: string }[] = [];

  for (const dir of DIRS) {
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const folder = path.join(dir, entry.name);
        try {
          for (const f of fs.readdirSync(folder)) {
            if (f.endsWith(".debackup")) {
              backups.push({ backup: path.join(folder, f), folder });
            }
          }
        } catch {}
      }
    } catch {}
  }

  backups.sort((a, b) => a.backup.localeCompare(b.backup));

  let allGood = 0;
  let withMissing = 0;

  for (const { backup, folder } of backups) {
    const result = await auditBackup(backup, folder);
    if (result.missing.length === 0) {
      allGood++;
    } else {
      withMissing++;
      // Filter: only show files >60s as significant
      const significant = result.missing.filter(m => m.duration > 60);
      const trivial = result.missing.length - significant.length;
      if (significant.length > 0) {
        const trivialNote = trivial > 0 ? ` (+${trivial} short clips)` : "";
        console.log(`${result.label}: ${result.matched} found, ${significant.length} MISSING${trivialNote}`);
        for (const m of significant) {
          const guidNote = m.assetGuid ? `  guid:${m.assetGuid}` : "  (no guid)";
          console.log(`  ✗ ${m.name} (${Math.round(m.duration / 60)}m)${guidNote}`);
        }
      } else {
        console.log(`${result.label}: ${result.matched} found, ${trivial} short clips missing (ok)`);
      }
    }
  }
  console.log(`\n--- ${allGood} backups fully matched, ${withMissing} with missing files ---`);
}
void main();
