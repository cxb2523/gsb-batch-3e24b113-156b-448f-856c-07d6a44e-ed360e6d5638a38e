#!/usr/bin/env node
/**
 * Acceptance sample for the target-size two-pass compression transaction in
 * src/tools/compress.ts.
 *
 * It exercises the four consistent end states of the target-size chain and the
 * dryRun contract:
 *
 *   1. normal compression  -> two passes + size gate + atomic rename,
 *                             correct encoder/report and final-size ratio;
 *   2. cancellation         -> AbortSignal kills the running ffmpeg, a
 *                             recognizable cancellation error is thrown, and
 *                             no output/staged/passlog artifacts remain;
 *   3. over target size     -> the post-pass size gate rejects with
 *                             TargetSizeExceededError, no output is published
 *                             and staged/passlog files are cleaned up;
 *   4. dryRun               -> only the planned commands are returned and the
 *                             filesystem is not touched (not even the output
 *                             directory is created).
 *
 * The over-target scenario uses a maximally incompressible `noise` source with
 * a tight target that reliably overshoots the byte budget; a deterministic
 * direct check of the exported size-gate/atomic-commit helper supplements it.
 *
 * Run:
 *   npm run build
 *   node test-compress-target.mjs
 * (or simply: npm run test:compress-target)
 *
 * FFmpeg/ffprobe must be on PATH. If they live in a non-standard location, set
 * FFMPEG_BIN_DIR to the directory containing ffmpeg(.exe)/ffprobe(.exe).
 * The script also discovers a few common local install locations.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";

const execAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)));

// ---------------------------------------------------------------------------
// FFmpeg discovery (the library spawns bare "ffmpeg"/"ffprobe" by name).
// ---------------------------------------------------------------------------

function ffmpegWorks() {
  const r = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" });
  return !r.error && r.status === 0;
}

function findFfmpegBinDir() {
  const exeName = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  const looksLikeBin = (dir) => {
    try {
      return fs.existsSync(path.join(dir, exeName)) ? dir : null;
    } catch {
      return null;
    }
  };

  const candidates = [];
  if (process.env.FFMPEG_BIN_DIR) candidates.push(process.env.FFMPEG_BIN_DIR);
  if (process.platform === "win32") {
    candidates.push(
      "D:/tools/ffmpeg-gyan/ffmpeg-9.1-essentials_build/bin",
      "D:/tools",
      "C:/ffmpeg/bin",
      "C:/Program Files/ffmpeg/bin",
      "C:/Program Files (x86)/ffmpeg/bin"
    );
  } else {
    candidates.push("/usr/local/bin", "/usr/bin", "/opt/ffmpeg/bin", "/usr/ffmpeg/bin");
  }

  for (const candidate of candidates) {
    const direct = looksLikeBin(candidate);
    if (direct) return direct;
    // Fan out one/two levels for layouts like D:/tools/ffmpeg-gyan/<build>/bin.
    try {
      for (const sub of fs.readdirSync(candidate, { withFileTypes: true })) {
        if (!sub.isDirectory()) continue;
        const hit1 = looksLikeBin(path.join(candidate, sub.name, "bin"));
        if (hit1) return hit1;
        try {
          for (const sub2 of fs.readdirSync(path.join(candidate, sub.name), { withFileTypes: true })) {
            if (!sub2.isDirectory()) continue;
            const hit2 = looksLikeBin(path.join(candidate, sub.name, sub2.name, "bin"));
            if (hit2) return hit2;
          }
        } catch {
          // ignore unreadable subdirectories
        }
      }
    } catch {
      // candidate root does not exist / unreadable
    }
  }
  return null;
}

if (!ffmpegWorks()) {
  const binDir = findFfmpegBinDir();
  if (binDir) {
    process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH ?? ""}`;
    console.log(`[setup] Using FFmpeg from ${binDir}`);
  }
}
if (!ffmpegWorks()) {
  console.error(
    "[setup] FFmpeg/ffprobe not found on PATH. Install FFmpeg (with ffprobe) or set FFMPEG_BIN_DIR."
  );
  process.exit(2);
}

const {
  compressMedia,
  TargetSizeExceededError,
  OperationCancelledError,
  commitTargetStagedOutput,
} = await import(pathToFileURL(path.join(repoRoot, "dist/tools/compress.js")).href);

// ---------------------------------------------------------------------------
// Test harness / helpers
// ---------------------------------------------------------------------------

const results = [];
async function scenario(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - started });
    console.log(`  PASS  ${name} (${Date.now() - started}ms)`);
  } catch (err) {
    results.push({ name, ok: false, ms: Date.now() - started, error: err });
    console.error(`  FAIL  ${name}\n        ${err?.stack?.split("\n").slice(0, 4).join("\n        ")}`);
  }
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "compress-target-accept-"));
console.log(`[setup] Work directory: ${workDir}`);

function passLogSnapshot() {
  return new Set(
    fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("ffmpeg-mcp-"))
  );
}

function assertNoTransactionResidue(label, beforeTmp) {
  const stagedLeft = fs
    .readdirSync(workDir)
    .filter((f) => /^\..*ffmpeg-mcp/.test(f));
  assert.deepEqual(
    stagedLeft,
    [],
    `${label}: staged file(s) left in output directory: ${stagedLeft.join(", ")}`
  );
  const afterTmp = passLogSnapshot();
  const passLogsLeft = [...afterTmp].filter((f) => !beforeTmp.has(f));
  assert.deepEqual(
    passLogsLeft,
    [],
    `${label}: passlog artifact(s) left in temp directory: ${passLogsLeft.join(", ")}`
  );
}

async function makeClip(file, opts = {}) {
  const {
    duration = 3,
    size = "640x360",
    rate = 30,
    noise = false,
    audio = true,
  } = opts;
  const videoSource = noise
    ? `nullsrc=size=${size}:rate=${rate}:duration=${duration},noise=alls=100:allf=t+u`
    : `testsrc=duration=${duration}:size=${size}:rate=${rate}`;
  const args = ["-f", "lavfi", "-i", videoSource];
  if (audio) {
    args.push("-f", "lavfi", "-i", `sine=frequency=1000:duration=${duration}`);
  }
  args.push("-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p");
  if (audio) args.push("-c:a", "aac", "-b:a", "96k");
  args.push("-y", file);
  await execAsync("ffmpeg", args, { windowsHide: true, timeout: 120_000 });
}

function countFfmpegProcesses() {
  try {
    if (process.platform === "win32") {
      const r = spawnSync("tasklist", ["/FI", "IMAGENAME eq ffmpeg.exe", "/NH", "/FO", "CSV"], {
        encoding: "utf8",
        windowsHide: true,
      });
      return (r.stdout || "").split(/\r?\n/).filter((l) => /ffmpeg\.exe/i.test(l)).length;
    }
    const r = spawnSync("pgrep", ["-x", "ffmpeg"], { encoding: "utf8" });
    return (r.stdout || "").trim() ? r.stdout.trim().split(/\n/).length : 0;
  } catch {
    return null; // process enumeration unavailable; not a contract failure
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Scenario 1: normal target-size compression (A1 + A5)
// ---------------------------------------------------------------------------

await scenario("normal: two-pass compress, atomic rename, honest result", async () => {
  const input = path.join(workDir, "normal_testsrc.mp4");
  const output = path.join(workDir, "normal_out.mp4");
  const targetSizeMB = 0.2;
  const targetBytes = targetSizeMB * 1024 * 1024;

  await makeClip(input, { duration: 3, size: "640x360" });
  const originalSize = fs.statSync(input).size;
  const beforeTmp = passLogSnapshot();

  const result = await compressMedia(
    { inputPath: input, outputPath: output, targetSizeMB, hardwareAcceleration: false },
    { signal: new AbortController().signal }
  );

  assert.equal(result.success, true);
  assert.equal(result.dryRun, undefined);
  assert.ok(fs.existsSync(output), "outputPath must exist after success");

  const finalSize = fs.statSync(output).size;
  assert.equal(result.compressedSizeBytes, finalSize, "compressedSizeBytes must be the final file size");
  assert.equal(result.originalSizeBytes, originalSize);
  assert.ok(finalSize <= targetBytes, `final size ${finalSize} exceeds target ${targetBytes}`);

  // A5: reported encoder/hw flags must match the command actually executed.
  assert.equal(result.encoderUsed, "libx264");
  assert.equal(result.hardwareAccelerated, false);
  const cmdEncoder = /-c:v\s+([^\s]+)/.exec(result.commandExecuted)?.[1];
  assert.ok(cmdEncoder, "commandExecuted should contain -c:v");
  assert.equal(cmdEncoder, result.encoderUsed, "encoderUsed must match the executed -c:v encoder");
  assert.ok(result.commandExecuted.includes("-pass 2"), "success command is the second pass");

  // Compression ratio is derived from the FINAL file size.
  const expectedRatio = `${((1 - finalSize / originalSize) * 100).toFixed(1)}%`;
  assert.equal(result.compressionRatio, expectedRatio, "compressionRatio must use final size");

  assert.ok(result.verified?.verified === true, "output should pass post-flight verification");
  assert.ok(result.verified?.fileSizeBytes === finalSize);

  assertNoTransactionResidue("normal", beforeTmp);
});

// ---------------------------------------------------------------------------
// Scenario 2: dryRun plans only and writes nothing (A4)
// ---------------------------------------------------------------------------

await scenario("dryRun: returns two-pass plan and writes no files", async () => {
  const input = path.join(workDir, "normal_testsrc.mp4");
  const dryDir = path.join(workDir, "dryrun-subdir"); // intentionally absent
  const output = path.join(dryDir, "dry_out.mp4");
  const beforeWork = new Set(fs.readdirSync(workDir));
  const beforeTmp = passLogSnapshot();

  const plan = await compressMedia({
    inputPath: input,
    outputPath: output,
    targetSizeMB: 0.2,
    dryRun: true,
  });

  assert.equal(plan.dryRun, true);
  assert.equal(plan.success, true);
  assert.ok(plan.commandExecuted.includes("[pass 1]"), "plan should describe pass 1");
  assert.ok(plan.commandExecuted.includes("[pass 2]"), "plan should describe pass 2");
  assert.ok(plan.commandExecuted.includes("-pass 1"), "plan must include pass-1 flag");
  assert.ok(plan.commandExecuted.includes("-pass 2"), "plan must include pass-2 flag");
  assert.ok(plan.commandExecuted.includes("-c:v libx264"), "plan must name the real encoder");
  assert.equal(plan.encoderUsed, "libx264");
  assert.equal(plan.hardwareAccelerated, false);

  assert.ok(!fs.existsSync(dryDir), "dryRun must not create the output parent directory");
  assert.ok(!fs.existsSync(output), "dryRun must not write the output file");
  const afterWork = new Set(fs.readdirSync(workDir));
  const newWorkEntries = [...afterWork].filter((f) => !beforeWork.has(f));
  assert.deepEqual(newWorkEntries, [], `dryRun created work-dir entries: ${newWorkEntries.join(", ")}`);
  const afterTmp = passLogSnapshot();
  assert.deepEqual(
    [...afterTmp].filter((f) => !beforeTmp.has(f)),
    [],
    "dryRun must not create passlog files"
  );
});

// ---------------------------------------------------------------------------
// Scenario 3: over-target size -> typed failure + full cleanup (A3)
// ---------------------------------------------------------------------------

await scenario("oversize: rejects with TargetSizeExceededError and cleans up", async () => {
  // Max-complexity noise at 640x360/3s plus audio: with a 0.08 MB target the
  // two-pass render reliably lands above the byte gate on this FFmpeg build.
  const input = path.join(workDir, "oversize_noise.mp4");
  const output = path.join(workDir, "oversize_out.mp4");
  await makeClip(input, { duration: 3, size: "640x360", noise: true });

  const targetSizeMB = 0.08;
  const beforeTmp = passLogSnapshot();

  let error;
  try {
    await compressMedia(
      { inputPath: input, outputPath: output, targetSizeMB, hardwareAcceleration: false },
      { signal: new AbortController().signal }
    );
  } catch (err) {
    error = err;
  }

  assert.ok(error, "expected compressMedia to reject for an over-target render");
  assert.ok(
    error instanceof TargetSizeExceededError ||
      error?.code === "TARGET_SIZE_EXCEEDED" ||
      /exceeding.*target/i.test(error.message),
    `expected a recognizable TargetSizeExceededError, got: ${error?.name}: ${error?.message}`
  );
  if (error instanceof TargetSizeExceededError) {
    assert.ok(error.stagedSizeBytes > error.targetBytes);
  }

  assert.ok(!fs.existsSync(output), "oversize: outputPath must not be published");
  assertNoTransactionResidue("oversize", beforeTmp);
});

// Deterministic unit check of the exact size-gate + atomic-commit helper used
// by the transaction (does not depend on encoder rate-control luck).
await scenario("guard helper: oversized staged file is never renamed", async () => {
  const guardDir = fs.mkdtempSync(path.join(os.tmpdir(), "compress-guard-"));
  try {
    const targetBytes = 1024;
    const oversizedStaged = path.join(guardDir, "oversized-staged.mp4");
    const oversizedOutput = path.join(guardDir, "oversized-output.mp4");
    fs.writeFileSync(oversizedStaged, Buffer.alloc(targetBytes + 42, 0x78));

    assert.throws(
      () => commitTargetStagedOutput(oversizedStaged, oversizedOutput, targetBytes),
      (err) =>
        err instanceof TargetSizeExceededError &&
        err.code === "TARGET_SIZE_EXCEEDED" &&
        err.stagedSizeBytes === targetBytes + 42 &&
        err.targetBytes === targetBytes
    );
    assert.ok(fs.existsSync(oversizedStaged), "guard must leave the staged file for transaction cleanup");
    assert.ok(!fs.existsSync(oversizedOutput), "guard must not publish over-target output");

    const smallStaged = path.join(guardDir, "small-staged.mp4");
    const smallOutput = path.join(guardDir, "small-output.mp4");
    fs.writeFileSync(smallStaged, Buffer.alloc(100, 0x78));
    const publishedSize = commitTargetStagedOutput(smallStaged, smallOutput, targetBytes);
    assert.equal(publishedSize, 100);
    assert.ok(fs.existsSync(smallOutput), "in-target staged file must be published");
    assert.ok(!fs.existsSync(smallStaged), "atomic rename must move the staged file away");
  } finally {
    fs.rmSync(guardDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Scenario 4: cancellation via AbortSignal (A2)
// ---------------------------------------------------------------------------

await scenario("cancel: AbortSignal kills ffmpeg, typed error, no residue", async () => {
  // A long, heavy 720p noise clip keeps the two passes running long enough for
  // the first progress event (forwarded to pass 1) to abort an active child.
  const input = path.join(workDir, "cancel_noise_720p.mp4");
  const output = path.join(workDir, "cancel_out.mp4");
  await makeClip(input, { duration: 15, size: "1280x720", noise: true });

  const beforeTmp = passLogSnapshot();
  const controller = new AbortController();
  const fallbackTimer = setTimeout(() => {
    try {
      controller.abort();
    } catch {
      // already aborted
    }
  }, 20_000);
  fallbackTimer.unref?.();

  const startedAt = Date.now();
  let error;
  try {
    await compressMedia(
      { inputPath: input, outputPath: output, targetSizeMB: 2, hardwareAcceleration: false },
      {
        signal: controller.signal,
        // Abort as soon as ffmpeg reports progress (pass 1 in this chain).
        onProgress: () => controller.abort(),
      }
    );
    throw new Error("cancel scenario: compressMedia resolved successfully instead of aborting");
  } catch (err) {
    error = err;
  } finally {
    clearTimeout(fallbackTimer);
  }
  const elapsedMs = Date.now() - startedAt;

  assert.ok(error, "expected compressMedia to reject after abort");
  assert.ok(
    error instanceof OperationCancelledError ||
      error?.code === "OPERATION_CANCELLED" ||
      error?.name === "AbortError" ||
      /cancelled|aborted/i.test(error.message),
    `expected a recognizable cancellation error, got: ${error?.name}: ${error?.message}`
  );
  assert.ok(elapsedMs < 30_000, `cancellation should be prompt, took ${elapsedMs}ms`);

  assert.ok(!fs.existsSync(output), "cancel: outputPath must not exist");
  assertNoTransactionResidue("cancel", beforeTmp);

  // The child ffmpeg process must be gone shortly after the abort.
  let remaining = countFfmpegProcesses();
  for (let i = 0; i < 6 && remaining !== 0 && remaining !== null; i += 1) {
    await sleep(500);
    remaining = countFfmpegProcesses();
  }
  if (remaining === null) {
    console.log("  [info] process enumeration unavailable; skipped ffmpeg linger check");
  } else {
    assert.equal(remaining, 0, `expected no lingering ffmpeg.exe processes, found ${remaining}`);
  }
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;
console.log(`\n=== Acceptance sample: ${passed}/${results.length} scenarios passed ===`);

if (failed > 0) {
  console.error(`\nWork directory kept for inspection: ${workDir}`);
  for (const r of results.filter((r) => !r.ok)) {
    console.error(`- FAILED: ${r.name}\n  ${r.error?.message ?? r.error}`);
  }
  process.exitCode = 1;
} else {
  fs.rmSync(workDir, { recursive: true, force: true });
  console.log("All target-size compression acceptance scenarios passed.");
}
