import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { runFfmpeg, ensureFileExists, ensureOutputDir, FfmpegProgress } from "../utils/exec.js";
import { OperationCancelledError } from "../utils/errors.js";
import { detectHwAccel } from "../utils/hwaccel.js";
import { verifyMediaOutput, VerifiedMediaOutput } from "../utils/verification.js";
import { probeMedia } from "./probe.js";

export { OperationCancelledError } from "../utils/errors.js";

export const compressMediaSchema = z.object({
  inputPath: z.string().describe("Path to the source video file (e.g. './recordings/demo.mov')"),
  outputPath: z.string().describe("Destination path for the compressed MP4 file (e.g. './recordings/demo_compressed.mp4')"),
  targetSizeMB: z.number().positive().optional().describe("Target output size in megabytes, such as 9.5 for GitHub or 24 for Discord. Computes bitrates from duration."),
  preset: z.enum(["github_pr", "discord", "email", "balanced", "high_quality"]).optional().default("balanced").describe("Preset when targetSizeMB is not set: 'github_pr', 'discord', 'email', 'balanced', or 'high_quality'. Default: 'balanced'."),
  crf: z.number().int().min(18).max(45).optional().describe("Quality value between 18 (higher quality) and 45 (smaller file). Overrides preset."),
  maxWidth: z.number().int().positive().optional().describe("Maximum video width in pixels, such as 1280 for 720p. Keeps aspect ratio."),
  hardwareAcceleration: z.boolean().optional().describe("Use hardware-accelerated video encoding (VideoToolbox, NVENC, QSV, etc.) when available. Default: true."),
  dryRun: z.boolean().optional().describe("Plan-before-encode: returns planned FFmpeg command, parameters, and target output without writing files."),
});

export type CompressMediaParams = z.infer<typeof compressMediaSchema>;

export interface CompressMediaResult {
  success: boolean;
  outputPath: string;
  originalSizeBytes: number;
  compressedSizeBytes: number;
  compressionRatio: string;
  hardwareAccelerated: boolean;
  encoderUsed: string;
  commandExecuted: string;
  durationSeconds: number;
  dryRun?: boolean;
  verified?: VerifiedMediaOutput;
}

/**
 * Thrown when a completed two-pass target-size encode renders a staged file
 * larger than `targetSizeMB`. The transaction never renames the staged file
 * onto `outputPath`; the caller's cleanup removes the staged render and all
 * pass logs. Callers can branch on `name`/`code` or `instanceof`.
 */
export class TargetSizeExceededError extends Error {
  readonly name = "TargetSizeExceededError";
  readonly code = "TARGET_SIZE_EXCEEDED";
  readonly stagedSizeBytes: number;
  readonly targetBytes: number;

  constructor(message: string, stagedSizeBytes: number, targetBytes: number) {
    super(message);
    Object.setPrototypeOf(this, TargetSizeExceededError.prototype);
    this.stagedSizeBytes = stagedSizeBytes;
    this.targetBytes = targetBytes;
  }
}

/**
 * Paths owned by one target-size compression run. The staged render lives in
 * the same directory as `outputPath` so the final publish is a same-volume
 * atomic rename; `passLogPrefix` is the absolute `-passlogfile` prefix whose
 * sibling log/mbtree files all carry the unique `passId`.
 */
interface TargetTransactionPaths {
  passId: string;
  passLogPrefix: string;
  stagedOutput: string;
  outputPath: string;
}

function createTargetTransactionPaths(outputPath: string): TargetTransactionPaths {
  const passId = `ffmpeg-mcp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const extension = path.extname(outputPath);
  const stagedOutput = path.join(
    path.dirname(outputPath),
    `.${path.basename(outputPath, extension)}-${passId}${extension}`
  );
  return {
    passId,
    passLogPrefix: path.join(os.tmpdir(), passId),
    stagedOutput,
    outputPath,
  };
}

/**
 * Size gate plus atomic publish for the target-size chain.
 *
 * The two passes always render into `stagedOutput`. This checks the FINAL
 * staged size against the byte target and only then renames the staged file
 * onto `outputPath` (same directory/volume -> atomic on POSIX `rename(2)` and
 * Windows `MoveFileEx(REPLACE_EXISTING)`). Returns the staged (== final) size.
 *
 * Throws {@link TargetSizeExceededError} when the render is over target; in
 * that case no rename is attempted and `outputPath` is never created by this
 * transaction.
 */
export function commitTargetStagedOutput(
  stagedOutput: string,
  outputPath: string,
  targetBytes: number
): number {
  const stagedStats = fs.statSync(stagedOutput);
  if (stagedStats.size > targetBytes) {
    throw new TargetSizeExceededError(
      `Compressed output is ${(stagedStats.size / (1024 * 1024)).toFixed(2)} MB, exceeding the ${(
        targetBytes /
        (1024 * 1024)
      ).toFixed(2)} MB target`,
      stagedStats.size,
      targetBytes
    );
  }
  fs.renameSync(stagedOutput, outputPath);
  return stagedStats.size;
}

/**
 * Removes every artifact owned by one target-size run: the staged render and
 * every pass-log / mbtree file in the temp directory carrying the unique
 * `passId` prefix (ffmpeg/libx264 append suffixes such as `-0.log`).
 *
 * Best-effort by contract: individual failures are swallowed so cleanup can
 * never mask the original success/failure/cancellation outcome.
 */
export function cleanupTargetTransaction(paths: TargetTransactionPaths): void {
  try {
    if (fs.existsSync(paths.stagedOutput)) {
      fs.unlinkSync(paths.stagedOutput);
    }
  } catch {
    // The staged file may already be gone (successful rename) or locked; never
    // let cleanup throw over the real result.
  }

  const tmpDir = os.tmpdir();
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(tmpDir);
  } catch {
    return;
  }
  for (const file of entries) {
    if (!file.startsWith(paths.passId)) continue;
    try {
      fs.unlinkSync(path.join(tmpDir, file));
    } catch {
      // Ignore per-file cleanup errors; the passId prefix is unique per run.
    }
  }
}

export async function compressMedia(
  params: CompressMediaParams,
  options?: { signal?: AbortSignal; onProgress?: (p: FfmpegProgress) => void }
): Promise<CompressMediaResult> {
  const { inputPath, outputPath, targetSizeMB, preset = "balanced", crf, maxWidth, hardwareAcceleration, dryRun } = params;
  const input = await ensureFileExists(inputPath);
  // dryRun is plan-only and must not write to disk at all, so resolve the
  // destination without creating its parent directory. Real runs ensure it.
  const output = dryRun ? path.resolve(outputPath) : await ensureOutputDir(outputPath);

  const hwInfo = await detectHwAccel();
  // Explicit CRF requests software rate control unless hardwareAcceleration was explicitly forced
  const useHw =
    crf !== undefined && hardwareAcceleration !== true
      ? false
      : (hardwareAcceleration ?? hwInfo.isAvailable);

  const statsBefore = fs.statSync(input);
  const probe = await probeMedia(input, { signal: options?.signal });
  const duration = probe.format.durationSeconds || 10;
  const hasAudio = probe.audioStreams.length > 0;

  const args: string[] = ["-i", input];

  let scaleFilter = "";
  if (maxWidth) {
    scaleFilter = `scale='min(${maxWidth},iw)':-2`;
  } else if (preset === "github_pr") {
    scaleFilter = "scale='min(1280,iw)':-2";
  } else if (preset === "email") {
    scaleFilter = "scale='min(854,iw)':-2";
  }

  if (scaleFilter) {
    args.push("-vf", scaleFilter);
  }

  let videoEncoder = "libx264";
  let isHwUsed = false;

  if (targetSizeMB) {
    const targetBytes = targetSizeMB * 1024 * 1024;
    const totalBits = targetBytes * 8 * 0.95;
    const audioBitrateK = hasAudio ? 96 : 0;
    const totalBitrateK = Math.floor(totalBits / duration / 1000);
    const minimumVideoBitrateK = 100;

    if (totalBitrateK < audioBitrateK + minimumVideoBitrateK) {
      const minimumSizeMB = (
        ((audioBitrateK + minimumVideoBitrateK) * 1000 * duration) /
        (8 * 0.95 * 1024 * 1024)
      ).toFixed(2);
      throw new Error(
        `Target size ${targetSizeMB} MB is too small for this duration; minimum is approximately ${minimumSizeMB} MB`
      );
    }

    const videoBitrateK = totalBitrateK - audioBitrateK;

    // Target-size mode is driven by libx264's pass-log two-pass ABR
    // (-pass 1/2 with -passlogfile), which is what makes the bitrate plan
    // converge on the requested byte budget. Hardware encoders do not consume
    // these pass logs, so this chain always runs (and reports) libx264 as a
    // software encoder. The returned fields are derived from the exact args
    // below, never from a stale/assumed selection.
    const encoderUsed = "libx264";
    const hardwareAccelerated = false;

    const videoArgs = [
      "-c:v", encoderUsed,
      "-b:v", `${videoBitrateK}k`,
      "-maxrate", `${Math.floor(videoBitrateK * 1.4)}k`,
      "-bufsize", `${Math.floor(videoBitrateK * 2)}k`,
      "-pix_fmt", "yuv420p",
    ];

    if (dryRun) {
      const vfPart = scaleFilter ? `-vf "${scaleFilter}" ` : "";
      const audioPart = hasAudio ? `-c:a aac -b:a ${audioBitrateK}k ` : "";
      return {
        success: true,
        outputPath: output,
        originalSizeBytes: statsBefore.size,
        compressedSizeBytes: Math.round(targetBytes),
        compressionRatio: `~${((1 - (targetBytes / statsBefore.size)) * 100).toFixed(1)}% (projected)`,
        hardwareAccelerated,
        encoderUsed,
        commandExecuted: [
          `[pass 1] ffmpeg -i ${input} ${vfPart}${videoArgs.join(" ")} -pass 1 -passlogfile <passlog-prefix> -an -f null -`,
          `[pass 2] ffmpeg -i ${input} ${vfPart}${videoArgs.join(" ")} -pass 2 -passlogfile <passlog-prefix> ${audioPart}-movflags +faststart -y ${output}`,
        ].join("\n"),
        durationSeconds: duration,
        dryRun: true,
      };
    }

    const paths = createTargetTransactionPaths(output);
    let result: { command: string; durationSeconds: number } = { command: "", durationSeconds: 0 };

    try {
      // Pass 1: analyse the clip and write the pass logs (null muxer, no audio).
      // Progress is forwarded here too so an AbortSignal can terminate the
      // first pass immediately rather than waiting for pass 2.
      await runFfmpeg(
        [...args, ...videoArgs, "-pass", "1", "-passlogfile", paths.passLogPrefix, "-an", "-f", "null", "-"],
        { signal: options?.signal, onProgress: options?.onProgress, expectedDurationSeconds: duration }
      );

      // Pass 2: render the real artifact into the staged path (never directly
      // at outputPath), with audio and faststart.
      const secondPassArgs = [
        ...args,
        ...videoArgs,
        "-pass", "2",
        "-passlogfile", paths.passLogPrefix,
      ];
      if (hasAudio) {
        secondPassArgs.push("-c:a", "aac", "-b:a", `${audioBitrateK}k`);
      }
      secondPassArgs.push("-movflags", "+faststart", "-y", paths.stagedOutput);

      result = await runFfmpeg(secondPassArgs, {
        signal: options?.signal,
        onProgress: options?.onProgress,
        expectedDurationSeconds: duration,
      });

      // Gate on the FINAL staged size; atomically publish only when within
      // target. Over-target throws TargetSizeExceededError before any rename.
      commitTargetStagedOutput(paths.stagedOutput, paths.outputPath, targetBytes);
    } catch (err) {
      // Guarantee a recognizable cancellation error leaves compressMedia when
      // the signal was aborted. runCommand already rejects with
      // OperationCancelledError for abort-driven termination (and rethrows it
      // unchanged here); this normalization covers any abort-style rejection.
      // We key off the signal state/typed error rather than message text so an
      // ordinary FFmpeg failure whose output mentions "aborted" is not misread
      // as cancellation. The child has already been signalled/killed by
      // runCommand's AbortSignal handling; the finally block cleans artifacts.
      if (options?.signal?.aborted && !(err instanceof OperationCancelledError)) {
        throw new OperationCancelledError(err instanceof Error ? err.message : undefined);
      }
      throw err;
    } finally {
      // Single cleanup point for every exit of the transaction:
      //  - success: staged was renamed away; remove pass logs;
      //  - cancellation / pass failure: remove the partial staged render and
      //    any pass logs; outputPath was never published;
      //  - over-target: remove the oversized staged render and pass logs.
      cleanupTargetTransaction(paths);
    }

    const statsAfter = fs.statSync(output);
    const verified = await verifyMediaOutput(output, { signal: options?.signal });
    return {
      success: true,
      outputPath: output,
      originalSizeBytes: statsBefore.size,
      compressedSizeBytes: statsAfter.size,
      compressionRatio: `${((1 - (statsAfter.size / statsBefore.size)) * 100).toFixed(1)}%`,
      hardwareAccelerated,
      encoderUsed,
      commandExecuted: result.command,
      durationSeconds: result.durationSeconds,
      verified,
    };
  } else {
    let chosenCrf = 26;
    if (crf !== undefined) {
      chosenCrf = crf;
    } else {
      switch (preset) {
        case "github_pr": chosenCrf = 28; break;
        case "discord": chosenCrf = 26; break;
        case "email": chosenCrf = 32; break;
        case "balanced": chosenCrf = 26; break;
        case "high_quality": chosenCrf = 21; break;
      }
    }

    if (useHw && hwInfo.isAvailable) {
      videoEncoder = hwInfo.h264Encoder;
      isHwUsed = true;
      const bitrateMap: Record<string, string> = {
        github_pr: "1500k",
        discord: "2000k",
        email: "800k",
        balanced: "2200k",
        high_quality: "4000k",
      };
      args.push("-c:v", videoEncoder, "-b:v", bitrateMap[preset] || "2200k");
    } else {
      args.push(
        "-c:v", "libx264",
        "-crf", chosenCrf.toString(),
        "-preset", "medium"
      );
    }

    args.push("-pix_fmt", "yuv420p");
    if (hasAudio) {
      args.push("-c:a", "aac", "-b:a", "128k");
    }
    args.push("-movflags", "+faststart");
    args.push("-y", output);

    if (dryRun) {
      return {
        success: true,
        outputPath: output,
        originalSizeBytes: statsBefore.size,
        compressedSizeBytes: 0,
        compressionRatio: "unknown (dry run)",
        hardwareAccelerated: isHwUsed,
        encoderUsed: videoEncoder,
        commandExecuted: `ffmpeg ${args.join(" ")}`,
        durationSeconds: duration,
        dryRun: true,
      };
    }

    const result = await runFfmpeg(args, {
      signal: options?.signal,
      onProgress: options?.onProgress,
      expectedDurationSeconds: duration,
    });
    const statsAfter = fs.statSync(output);
    const verified = await verifyMediaOutput(output, { signal: options?.signal });

    return {
      success: true,
      outputPath: output,
      originalSizeBytes: statsBefore.size,
      compressedSizeBytes: statsAfter.size,
      compressionRatio: `${((1 - (statsAfter.size / statsBefore.size)) * 100).toFixed(1)}%`,
      hardwareAccelerated: isHwUsed,
      encoderUsed: videoEncoder,
      commandExecuted: result.command,
      durationSeconds: result.durationSeconds,
      verified,
    };
  }
}
