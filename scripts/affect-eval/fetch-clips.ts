import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  AffectClipsManifestSchema,
  SequenceLabelFileSchema,
  type AffectClipsManifest,
  type AffectEvalSource,
  type SequenceLabelFile,
  type SequenceSpec,
} from "./sequence-schema.ts";

export const DEFAULT_USER_AGENT =
  "OverseerAffectEval/1.0 (+https://github.com/becksclair/overseer)";

export type ChecksumDecision =
  | { status: "match" }
  | { status: "mismatch-warn"; message: string }
  | { status: "mismatch-error"; message: string };

export interface ChecksumDecisionInput {
  itemId: string;
  expectedSha256: string;
  actualSha256: string;
  expectedFfmpegVersion: string;
  currentFfmpegVersion: string;
}

export interface FetchCliOptions {
  manifestPath: string;
  dataDir: string;
  sequenceFilter?: string;
}

export function resolveEvalDataDir(env: Record<string, string | undefined> = process.env): string {
  const configured = env.OVERSEER_AFFECT_EVAL_DIR?.trim();
  return configured && configured.length > 0
    ? resolve(configured)
    : join(homedir(), ".local/share/overseer-affect-eval");
}

export function parseAffectManifest(raw: unknown): AffectClipsManifest {
  return AffectClipsManifestSchema.parse(raw);
}

export function parseSequenceLabelFile(raw: unknown): SequenceLabelFile {
  return SequenceLabelFileSchema.parse(raw);
}

export function parseFfmpegVersion(versionOutput: string): string {
  const firstLine = versionOutput.split(/\r?\n/u, 1)[0] ?? "";
  const match = /^ffmpeg version (\S+)/u.exec(firstLine.trim());
  if (!match?.[1]) throw new Error(`Could not parse ffmpeg version from: ${firstLine}`);
  return match[1];
}

export function decideChecksumOutcome(input: ChecksumDecisionInput): ChecksumDecision {
  if (input.actualSha256 === input.expectedSha256) return { status: "match" };

  const details =
    `Checksum mismatch for ${input.itemId}: expected ${input.expectedSha256}, ` +
    `got ${input.actualSha256}`;

  if (input.currentFfmpegVersion === input.expectedFfmpegVersion) {
    return {
      status: "mismatch-error",
      message: `${details} (same ffmpeg version ${input.currentFfmpegVersion})`,
    };
  }

  return {
    status: "mismatch-warn",
    message:
      `${details} (manifest used ffmpeg ${input.expectedFfmpegVersion}, ` +
      `current ffmpeg is ${input.currentFfmpegVersion})`,
  };
}

export function parseCliArgs(
  argv: readonly string[],
  defaults: { manifestPath: string; dataDir: string },
): FetchCliOptions {
  let manifestPath = defaults.manifestPath;
  let dataDir = defaults.dataDir;
  let sequenceFilter: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--manifest") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error("Missing path after --manifest");
      manifestPath = resolve(value);
      i += 1;
      continue;
    }
    if (arg?.startsWith("--manifest=")) {
      const value = arg.slice("--manifest=".length);
      if (!value) throw new Error("Missing path after --manifest=");
      manifestPath = resolve(value);
      continue;
    }
    if (arg === "--data-dir") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error("Missing path after --data-dir");
      dataDir = resolve(value);
      i += 1;
      continue;
    }
    if (arg?.startsWith("--data-dir=")) {
      const value = arg.slice("--data-dir=".length);
      if (!value) throw new Error("Missing path after --data-dir=");
      dataDir = resolve(value);
      continue;
    }
    if (arg === "--sequence") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error("Missing id after --sequence");
      sequenceFilter = value;
      i += 1;
      continue;
    }
    if (arg?.startsWith("--sequence=")) {
      const value = arg.slice("--sequence=".length);
      if (!value) throw new Error("Missing id after --sequence=");
      sequenceFilter = value;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  return { manifestPath, dataDir, sequenceFilter };
}

export function buildSpliceFilterComplex(sequence: SequenceSpec): {
  filterComplex: string;
  segmentCount: number;
} {
  const parts: string[] = [];
  const concatInputs: string[] = [];

  for (const [index, segment] of sequence.segments.entries()) {
    const videoFilter =
      `[${index}:v]` +
      `trim=start=${segment.trimStartS}:duration=${segment.durationS},` +
      `setpts=PTS-STARTPTS,` +
      `scale=${sequence.width}:${sequence.height}:force_original_aspect_ratio=decrease,` +
      `pad=${sequence.width}:${sequence.height}:(ow-iw)/2:(oh-ih)/2:color=black,` +
      `setsar=1,fps=${sequence.fps},format=yuv420p` +
      `[v${index}]`;
    parts.push(videoFilter);

    const audioFilter = segment.hasAudio
      ? `[${index}:a]` +
        `atrim=start=${segment.trimStartS}:duration=${segment.durationS},` +
        `asetpts=PTS-STARTPTS,` +
        `aresample=${sequence.audioSampleRate},` +
        `aformat=sample_rates=${sequence.audioSampleRate}:channel_layouts=stereo` +
        `[a${index}]`
      : `anullsrc=r=${sequence.audioSampleRate}:cl=stereo,` +
        `atrim=duration=${segment.durationS},` +
        `asetpts=PTS-STARTPTS` +
        `[a${index}]`;
    parts.push(audioFilter);

    concatInputs.push(`[v${index}][a${index}]`);
  }

  parts.push(`${concatInputs.join("")}concat=n=${sequence.segments.length}:v=1:a=1[vout][aout]`);

  return {
    filterComplex: parts.join(";"),
    segmentCount: sequence.segments.length,
  };
}

export function buildSpliceFfmpegCommand(
  sequence: SequenceSpec,
  segmentInputPaths: readonly string[],
  outputPath: string,
): string[] {
  if (segmentInputPaths.length !== sequence.segments.length) {
    throw new Error(
      `Expected ${sequence.segments.length} input paths for ${sequence.sequenceId}, got ${segmentInputPaths.length}`,
    );
  }

  const { filterComplex } = buildSpliceFilterComplex(sequence);
  const command: string[] = ["ffmpeg", "-y", "-nostdin", "-loglevel", "error"];

  for (const inputPath of segmentInputPaths) {
    command.push("-i", inputPath);
  }

  command.push(
    "-filter_complex",
    filterComplex,
    "-map",
    "[vout]",
    "-map",
    "[aout]",
    ...sequence.ffmpegEncodeArgs,
    outputPath,
  );

  return command;
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

function detectFfmpegVersion(): string {
  const result = Bun.spawnSync(["ffmpeg", "-version"], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString("utf8").trim();
    throw new Error(`ffmpeg -version failed (exit ${result.exitCode}): ${stderr}`);
  }
  return parseFfmpegVersion(result.stdout.toString("utf8"));
}

async function ensureSourceDownloaded(
  source: AffectEvalSource,
  sourcesDir: string,
): Promise<string> {
  const destination = join(sourcesDir, source.filename);
  mkdirSync(dirname(destination), { recursive: true });

  if (existsSync(destination)) {
    const existingSha = await sha256File(destination);
    if (existingSha === source.sha256) {
      console.log(`source ok (cached) ${source.sourceId}: ${source.sha256.slice(0, 12)}`);
      return destination;
    }
    console.log(
      `re-downloading ${source.sourceId}: existing digest ${existingSha.slice(0, 12)} differs from ${source.sha256.slice(0, 12)}`,
    );
  }

  const tempPath = join(dirname(destination), `.${source.sourceId}.${process.pid}.tmp`);
  try {
    console.log(`downloading ${source.sourceId} from ${source.url}`);
    const proc = Bun.spawn(["curl", "-fSL", "-A", DEFAULT_USER_AGENT, source.url, "-o", tempPath], {
      stdout: "inherit",
      stderr: "inherit",
    });
    const exitCode = await proc.exited;
    if (exitCode !== 0) {
      throw new Error(`curl failed for ${source.sourceId} with exit code ${exitCode}`);
    }

    const actualSha = await sha256File(tempPath);
    if (actualSha !== source.sha256) {
      throw new Error(
        `Source SHA-256 mismatch for ${source.sourceId}: expected ${source.sha256}, got ${actualSha}`,
      );
    }

    renameSync(tempPath, destination);
    console.log(`source ok ${source.sourceId} -> ${destination} (${actualSha.slice(0, 12)})`);
    return destination;
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
}

function ensureArchiveMembersExtracted(
  source: AffectEvalSource,
  archivePath: string,
  members: ReadonlySet<string>,
  extractedDir: string,
): void {
  const targetDir = join(extractedDir, source.sourceId);
  mkdirSync(targetDir, { recursive: true });

  const missing: string[] = [];
  for (const member of members) {
    const memberPath = join(targetDir, member);
    if (!existsSync(memberPath)) missing.push(member);
  }
  if (missing.length === 0) return;

  console.log(`extracting ${missing.length} member(s) from ${source.sourceId}`);
  const result = Bun.spawnSync(["unzip", "-o", "-q", archivePath, ...missing, "-d", targetDir], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString("utf8").trim();
    throw new Error(`unzip failed for ${source.sourceId} (exit ${result.exitCode}): ${stderr}`);
  }
}

async function spliceSequence(
  sequence: SequenceSpec,
  sourcesById: ReadonlyMap<string, AffectEvalSource>,
  sourcePathsById: ReadonlyMap<string, string>,
  extractedDir: string,
  sequencesDir: string,
  currentFfmpegVersion: string,
): Promise<void> {
  const destination = join(sequencesDir, `${sequence.sequenceId}.mp4`);
  mkdirSync(dirname(destination), { recursive: true });

  if (existsSync(destination)) {
    const existingSha = await sha256File(destination);
    if (existingSha === sequence.sha256) {
      console.log(`skip ${sequence.sequenceId}: already matches ${sequence.sha256.slice(0, 12)}`);
      return;
    }
    console.log(
      `re-splicing ${sequence.sequenceId}: existing digest ${existingSha.slice(0, 12)} differs`,
    );
  }

  const inputPaths: string[] = [];
  for (const segment of sequence.segments) {
    const source = sourcesById.get(segment.sourceId);
    const sourcePath = sourcePathsById.get(segment.sourceId);
    if (!source || !sourcePath) {
      throw new Error(`Missing resolved source ${segment.sourceId} for ${sequence.sequenceId}`);
    }
    if (source.kind === "zip-archive") {
      if (!segment.archiveMember) {
        throw new Error(`Missing archiveMember on segment ${segment.segmentId}`);
      }
      const memberPath = join(extractedDir, source.sourceId, segment.archiveMember);
      if (!existsSync(memberPath)) {
        throw new Error(`Extracted archive member not found: ${memberPath}`);
      }
      inputPaths.push(memberPath);
    } else {
      inputPaths.push(sourcePath);
    }
  }

  const tempPath = join(sequencesDir, `.${sequence.sequenceId}.${process.pid}.tmp.mp4`);
  const command = buildSpliceFfmpegCommand(sequence, inputPaths, tempPath);

  try {
    console.log(
      `splice ${sequence.sequenceId} (${sequence.segments.length} segments, ~${sequence.expectedDurationS}s)`,
    );
    const proc = Bun.spawn(command, { stdout: "inherit", stderr: "inherit" });
    const exitCode = await proc.exited;
    if (exitCode !== 0) {
      throw new Error(`ffmpeg splice failed for ${sequence.sequenceId} with exit code ${exitCode}`);
    }

    const actualSha256 = await sha256File(tempPath);
    const decision = decideChecksumOutcome({
      itemId: sequence.sequenceId,
      expectedSha256: sequence.sha256,
      actualSha256,
      expectedFfmpegVersion: sequence.ffmpegVersion,
      currentFfmpegVersion,
    });

    if (decision.status === "mismatch-error") throw new Error(decision.message);
    if (decision.status === "mismatch-warn") console.warn(`warning: ${decision.message}`);

    renameSync(tempPath, destination);
    console.log(`ok ${sequence.sequenceId} -> ${destination} (${actualSha256.slice(0, 12)})`);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
}

export async function runFetchClips(options: FetchCliOptions): Promise<void> {
  const raw: unknown = JSON.parse(readFileSync(options.manifestPath, "utf8"));
  const manifest = parseAffectManifest(raw);
  const currentFfmpegVersion = detectFfmpegVersion();

  const sequences = options.sequenceFilter
    ? manifest.sequences.filter((seq) => seq.sequenceId === options.sequenceFilter)
    : manifest.sequences;

  if (sequences.length === 0) {
    throw new Error(`No sequence matched filter: ${options.sequenceFilter ?? "(none)"}`);
  }

  const sourcesById = new Map(manifest.sources.map((s) => [s.sourceId, s]));
  const neededSourceIds = new Set<string>();
  const archiveMembersBySource = new Map<string, Set<string>>();

  for (const sequence of sequences) {
    for (const segment of sequence.segments) {
      neededSourceIds.add(segment.sourceId);
      if (segment.archiveMember) {
        let members = archiveMembersBySource.get(segment.sourceId);
        if (!members) {
          members = new Set<string>();
          archiveMembersBySource.set(segment.sourceId, members);
        }
        members.add(segment.archiveMember);
      }
    }
  }

  const sourcesDir = join(options.dataDir, "sources");
  const extractedDir = join(options.dataDir, "extracted");
  const sequencesDir = join(options.dataDir, "sequences");

  const sourcePathsById = new Map<string, string>();
  for (const sourceId of neededSourceIds) {
    const source = sourcesById.get(sourceId);
    if (!source) throw new Error(`Unknown sourceId: ${sourceId}`);
    const localPath = await ensureSourceDownloaded(source, sourcesDir);
    sourcePathsById.set(sourceId, localPath);

    if (source.kind === "zip-archive") {
      const members = archiveMembersBySource.get(sourceId);
      if (members && members.size > 0) {
        ensureArchiveMembersExtracted(source, localPath, members, extractedDir);
      }
    }
  }

  for (const sequence of sequences) {
    await spliceSequence(
      sequence,
      sourcesById,
      sourcePathsById,
      extractedDir,
      sequencesDir,
      currentFfmpegVersion,
    );
  }
}

if (import.meta.main) {
  const defaultManifestPath = join(import.meta.dir, "clips.json");
  const options = parseCliArgs(process.argv.slice(2), {
    manifestPath: defaultManifestPath,
    dataDir: resolveEvalDataDir(),
  });
  await runFetchClips(options);
}
