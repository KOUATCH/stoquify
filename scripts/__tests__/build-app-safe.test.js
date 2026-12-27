const fs = require("fs")
const os = require("os")
const path = require("path")

const {
  DEFAULT_BUILD_TIMEOUT_MS,
  cleanNextOutput,
  excludeStandalonePrivateFiles,
  devProcessUsesBuildOutput,
  findOrphanedBuildProcesses,
  inferDevelopmentDistDir,
  inspectNextOutput,
  isBuildProcessCommand,
  isDevProcessCommand,
  parseArgs,
  resolveNextBuildCommand,
  runSafeBuild,
} = require("../build-app-safe")

function makeTempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "build-app-safe-"))
}

function writeFile(filePath, contents = "") {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, contents, "utf8")
}

describe("safe build app wrapper", () => {
  it("removes traced development upload copies only from standalone and can run twice", () => {
    const root = makeTempRoot()
    const output = path.join(root, ".next-phase9-test")
    const runtime = path.join(output, "standalone")
    const files = ["public/uploads/org_A/a.png", "public/uploads/org_A/b.jpg", "public/uploads/org_B/b.webp"]
    for (const file of files) {
      writeFile(path.join(root, file), "synthetic")
      writeFile(path.join(runtime, file), "synthetic")
    }
    writeFile(path.join(runtime, "public/brand.png"), "logo")
    expect(excludeStandalonePrivateFiles(root, output)).toBe(3)
    expect(excludeStandalonePrivateFiles(root, output)).toBe(0)
    expect(fs.existsSync(path.join(runtime, "public/uploads"))).toBe(false)
    for (const file of files) expect(fs.readFileSync(path.join(root, file), "utf8")).toBe("synthetic")
    expect(fs.readFileSync(path.join(runtime, "public/brand.png"), "utf8")).toBe("logo")
  })

  it.each(["mismatch", "unknown", "junction", "hardlink"])("refuses %s uploads before removing any copy", mode => {
    const root = makeTempRoot()
    const output = path.join(root, ".next")
    const runtime = path.join(output, "standalone")
    const dir = "public/uploads/org_A"
    const source = path.join(root, dir, "photo.png")
    const copy = path.join(runtime, dir, "photo.png")
    writeFile(path.join(root, ".env"), "synthetic")
    writeFile(path.join(runtime, ".env"), "synthetic")
    if (mode !== "unknown") writeFile(source, "original")
    fs.mkdirSync(path.join(runtime, "public/uploads"), { recursive: true })
    if (mode === "junction") fs.symlinkSync(path.dirname(source), path.dirname(copy), "junction")
    else if (mode === "hardlink") {
      fs.mkdirSync(path.dirname(copy))
      fs.linkSync(source, copy)
    } else writeFile(copy, "different")
    expect(() => excludeStandalonePrivateFiles(root, output)).toThrow()
    expect(fs.existsSync(copy)).toBe(true)
    expect(fs.existsSync(path.join(runtime, ".env"))).toBe(true)
    if (mode !== "unknown") expect(fs.readFileSync(source, "utf8")).toBe("original")
  })

  it("removes only matching standalone environment copies and preserves source files", async () => {
    const root = makeTempRoot()
    const output = path.join(root, ".next-phase9-test")
    const names = [".env", ".env.production"]
    for (const name of names) writeFile(path.join(root, name), "fixture-" + name)
    const result = await runSafeBuild({
      root, processRows: [], env: { NEXT_DIST_DIR: ".next-phase9-test" },
      buildRunner: async () => {
        for (const name of names) writeFile(path.join(output, "standalone", name), "fixture-" + name)
        writeFile(path.join(output, "standalone/server.js"), "server")
        writeFile(path.join(output, "BUILD_ID"), "test")
        writeFile(path.join(output, "static/test/_ssgManifest.js"))
        return { exitCode: 0 }
      },
    })
    expect(result.status).toBe("passed")
    for (const name of names) {
      expect(fs.readFileSync(path.join(root, name), "utf8")).toBe("fixture-" + name)
      expect(fs.existsSync(path.join(output, "standalone", name))).toBe(false)
    }
    expect(fs.readFileSync(path.join(output, "standalone/server.js"), "utf8")).toBe("server")
  })

  it.each(["different", "junction", "hardlink"])("fails closed on a %s environment copy", async mode => {
    const root = makeTempRoot()
    const output = path.join(root, ".next", "standalone")
    const source = path.join(root, ".env")
    writeFile(source, "fixture")
    await expect(runSafeBuild({
      root, processRows: [], env: {},
      buildRunner: async () => {
        fs.mkdirSync(path.dirname(output), { recursive: true })
        if (mode === "junction") fs.symlinkSync(root, output, "junction")
        else if (mode === "hardlink") {
          fs.mkdirSync(output)
          fs.linkSync(source, path.join(output, ".env"))
        } else writeFile(path.join(output, ".env"), "foreign")
        return { exitCode: 0 }
      },
    })).rejects.toThrow(/Unsafe standalone|Unexpected environment/)
    expect(fs.readFileSync(source, "utf8")).toBe("fixture")
  })

  it("rejects an absent output below an existing link outside the workspace", () => {
    const root = makeTempRoot()
    const outside = makeTempRoot()
    fs.symlinkSync(outside, path.join(root, "linked-output"), "junction")
    expect(() => inspectNextOutput(root, { env: { NEXT_DIST_DIR: "linked-output/not-created" } }))
      .toThrow(/unsafe build output/)
  })

  it("validates isolated build output while preserving the ordinary output", async () => {
    const root = makeTempRoot()
    writeFile(path.join(root, ".next", "server", "keep.txt"), "previous output")
    const summary = await runSafeBuild({
      root, skipClean: true, processRows: [],
      env: { NEXT_DIST_DIR: ".next-gate-review" },
      buildRunner: async () => {
        writeFile(path.join(root, ".next-gate-review", "BUILD_ID"), "isolated")
        writeFile(path.join(root, ".next-gate-review", "static", "isolated", "_ssgManifest.js"))
        return { exitCode: 0 }
      },
    })
    expect(summary.status).toBe("passed")
    expect(summary.nextOutput.state).toBe("absent")
    expect(summary.postBuildNextOutput.nextDir).toBe(path.join(root, ".next-gate-review"))
    expect(fs.readFileSync(path.join(root, ".next", "server", "keep.txt"), "utf8")).toBe("previous output")
  })

  it("does not let a valid ordinary build mask incomplete isolated output", async () => {
    const root = makeTempRoot()
    writeFile(path.join(root, ".next", "BUILD_ID"), "old")
    writeFile(path.join(root, ".next", "static", "old", "_ssgManifest.js"))
    const summary = await runSafeBuild({
      root, skipClean: true, processRows: [],
      env: { NEXT_DIST_DIR: ".next-gate-review" },
      buildRunner: async () => ({ exitCode: 0 }),
    })
    expect(summary.status).toBe("failed-post-build-output")
    expect(summary.postBuildNextOutput.state).toBe("absent")
  })

  it.each(["..", "../outside", "."])("rejects unsafe build output %s", (distDir) => {
    expect(() => inspectNextOutput(makeTempRoot(), { env: { NEXT_DIST_DIR: distDir } })).toThrow(/unsafe build output/)
  })

  it("parses wrapper defaults with a bounded build timeout", () => {
    const args = parseArgs(["node", "script"], {
      env: {},
    })

    expect(args.allowOrphans).toBe(false)
    expect(args.dryRun).toBe(false)
    expect(args.skipClean).toBe(false)
    expect(args.timeoutMs).toBe(DEFAULT_BUILD_TIMEOUT_MS)
  })

  it("allows explicit zero timeout override for local diagnostics", () => {
    const envArgs = parseArgs(["node", "script"], {
      env: { BUILD_APP_TIMEOUT_MS: "0" },
    })
    const cliArgs = parseArgs(["node", "script", "--timeout-ms", "0"], {
      env: {},
    })

    expect(envArgs.timeoutMs).toBe(0)
    expect(cliArgs.timeoutMs).toBe(0)
  })

  it("accepts environment controls for npm-hostile argument forwarding", () => {
    const args = parseArgs(["node", "script"], {
      env: {
        BUILD_APP_ALLOW_ORPHANS: "1",
        BUILD_APP_DRY_RUN: "1",
        BUILD_APP_SKIP_CLEAN: "1",
        BUILD_APP_TIMEOUT_MS: "2500",
      },
    })

    expect(args.allowOrphans).toBe(true)
    expect(args.dryRun).toBe(true)
    expect(args.skipClean).toBe(true)
    expect(args.timeoutMs).toBe(2500)
  })

  it("recognizes npm and direct Next build commands", () => {
    expect(isBuildProcessCommand("npm run build:app")).toBe(true)
    expect(isBuildProcessCommand("pwsh -Command npm run build:app")).toBe(true)
    expect(isBuildProcessCommand("node node_modules/next/dist/bin/next build")).toBe(true)
    expect(isBuildProcessCommand("next build")).toBe(true)
    expect(isBuildProcessCommand("node scripts/build-app-safe.js")).toBe(false)
  })

  it("recognizes npm and direct Next dev commands as .next writers", () => {
    expect(isDevProcessCommand("npm run dev")).toBe(true)
    expect(isDevProcessCommand("pwsh -Command npm run dev")).toBe(true)
    expect(isDevProcessCommand("node node_modules/next/dist/bin/next dev -p 3000")).toBe(true)
    expect(isDevProcessCommand("next dev -p 3000")).toBe(true)
    expect(isDevProcessCommand("node scripts/build-app-safe.js")).toBe(false)
  })

  it("infers isolated development dist output from Next config", () => {
    const root = makeTempRoot()
    writeFile(
      path.join(root, "next.config.mjs"),
      "const nextDistDir = process.env.NEXT_DIST_DIR?.trim() || (process.env.NODE_ENV === 'development' ? '.next-dev' : '.next'); export default { distDir: nextDistDir, output: 'standalone' }\n",
    )

    expect(inferDevelopmentDistDir(root, { env: {} })).toBe(".next-dev")
    expect(devProcessUsesBuildOutput(root, { env: {} })).toBe(false)
    expect(inferDevelopmentDistDir(root, { env: { NEXT_DIST_DIR: ".next" } })).toBe(".next")
    expect(devProcessUsesBuildOutput(root, { env: { NEXT_DIST_DIR: ".next" } })).toBe(true)
  })

  it("ignores orphaned dev processes when development output is isolated from production build output", async () => {
    const root = makeTempRoot()
    writeFile(
      path.join(root, "next.config.mjs"),
      "const nextDistDir = process.env.NEXT_DIST_DIR?.trim() || (process.env.NODE_ENV === 'development' ? '.next-dev' : '.next'); export default { distDir: nextDistDir, output: 'standalone' }\n",
    )

    const summary = await runSafeBuild({
      root,
      currentPid: 11,
      processRowsBefore: [
        { pid: 11, ppid: 1, commandLine: "node scripts/build-app-safe.js" },
        { pid: 30, ppid: 1, commandLine: "node node_modules/next/dist/bin/next dev -p 3000" },
      ],
      processRowsAfter: [
        { pid: 11, ppid: 1, commandLine: "node scripts/build-app-safe.js" },
        { pid: 30, ppid: 1, commandLine: "node node_modules/next/dist/bin/next dev -p 3000" },
      ],
      buildRunner: async () => {
        writeFile(path.join(root, ".next", "BUILD_ID"), "build-123\n")
        writeFile(path.join(root, ".next", "static", "build-123", "_ssgManifest.js"), "self.__SSG_MANIFEST=[]\n")
        writeFile(path.join(root, ".next", "standalone", "server.js"), "require('next')\n")
        return {
          commandLine: "node node_modules/next/dist/bin/next build",
          exitCode: 0,
          signal: null,
          timedOut: false,
        }
      },
    })

    expect(summary.status).toBe("passed")
    expect(summary.devProcessesBlockBuildOutput).toBe(false)
    expect(summary.orphanedBuildProcesses).toHaveLength(0)
    expect(summary.postBuildOrphanedBuildProcesses).toHaveLength(0)
  })
  it("reports orphaned build chains while ignoring the current npm ancestry", () => {
    const rows = [
      { pid: 10, ppid: 1, commandLine: "npm run build:app" },
      { pid: 11, ppid: 10, commandLine: "node scripts/build-app-safe.js" },
      { pid: 20, ppid: 1, commandLine: "next build" },
      { pid: 21, ppid: 20, commandLine: "node node_modules/next/dist/bin/next build" },
      { pid: 30, ppid: 1, commandLine: "next dev -p 3000" },
    ]

    const orphans = findOrphanedBuildProcesses(rows, { currentPid: 11 })

    expect(orphans.map((row) => row.pid)).toEqual([20, 21, 30])
  })

  it("does not clean absent or cache-only .next output", () => {
    const root = makeTempRoot()

    expect(inspectNextOutput(root).shouldClean).toBe(false)

    fs.mkdirSync(path.join(root, ".next", "cache"), { recursive: true })
    const cacheOnly = inspectNextOutput(root)

    expect(cacheOnly.state).toBe("cache-only")
    expect(cacheOnly.shouldClean).toBe(false)
  })

  it("marks production-looking .next output without BUILD_ID as stale or corrupt", () => {
    const root = makeTempRoot()
    fs.mkdirSync(path.join(root, ".next", "server"), { recursive: true })

    const inspection = inspectNextOutput(root)

    expect(inspection.state).toBe("stale-or-corrupt")
    expect(inspection.shouldClean).toBe(true)
    expect(inspection.reasons).toContain(".next has production build markers but no BUILD_ID")
  })

  it("marks missing BUILD_ID static manifest and standalone server as stale or corrupt", () => {
    const root = makeTempRoot()
    writeFile(path.join(root, "next.config.mjs"), "export default { output: 'standalone' }\n")
    writeFile(path.join(root, ".next", "BUILD_ID"), "build-123\n")

    const inspection = inspectNextOutput(root)

    expect(inspection.state).toBe("stale-or-corrupt")
    expect(inspection.shouldClean).toBe(true)
    expect(inspection.reasons).toEqual([
      ".next/static/build-123/_ssgManifest.js is missing",
      ".next/standalone/server.js is missing for standalone output",
    ])
  })

  it("cleans only the inspected .next directory when output is stale or corrupt", () => {
    const root = makeTempRoot()
    fs.mkdirSync(path.join(root, ".next", "server"), { recursive: true })
    const inspection = inspectNextOutput(root)

    expect(cleanNextOutput(root, inspection)).toBe(true)
    expect(fs.existsSync(path.join(root, ".next"))).toBe(false)
  })

  it("blocks a build when orphaned build chains are detected", async () => {
    const root = makeTempRoot()

    const summary = await runSafeBuild({
      root,
      currentPid: 11,
      processRows: [
        { pid: 11, ppid: 1, commandLine: "node scripts/build-app-safe.js" },
        { pid: 20, ppid: 1, commandLine: "npm run build:app" },
      ],
      buildRunner: async () => {
        throw new Error("build should not run")
      },
    })

    expect(summary.status).toBe("blocked-orphaned-build")
    expect(summary.exitCode).toBe(1)
    expect(summary.orphanedBuildProcesses).toHaveLength(1)
  })

  it("dry-runs without mutating stale .next output", async () => {
    const root = makeTempRoot()
    fs.mkdirSync(path.join(root, ".next", "server"), { recursive: true })

    const summary = await runSafeBuild({
      root,
      currentPid: 11,
      processRows: [{ pid: 11, ppid: 1, commandLine: "node scripts/build-app-safe.js" }],
      dryRun: true,
    })

    expect(summary.status).toBe("dry-run")
    expect(summary.nextOutput.shouldClean).toBe(true)
    expect(summary.cleanedNext).toBe(false)
    expect(fs.existsSync(path.join(root, ".next"))).toBe(true)
  })

  it("cleans stale output before running the injected direct build", async () => {
    const root = makeTempRoot()
    fs.mkdirSync(path.join(root, ".next", "server"), { recursive: true })

    const summary = await runSafeBuild({
      root,
      currentPid: 11,
      processRowsBefore: [{ pid: 11, ppid: 1, commandLine: "node scripts/build-app-safe.js" }],
      processRowsAfter: [{ pid: 11, ppid: 1, commandLine: "node scripts/build-app-safe.js" }],
      buildRunner: async () => {
        writeFile(path.join(root, ".next", "BUILD_ID"), "build-123\n")
        writeFile(path.join(root, ".next", "static", "build-123", "_ssgManifest.js"), "self.__SSG_MANIFEST=[]\n")
        return {
          commandLine: "node node_modules/next/dist/bin/next build",
          exitCode: 0,
          signal: null,
          timedOut: false,
        }
      },
    })

    expect(summary.status).toBe("passed")
    expect(summary.cleanedNext).toBe(true)
    expect(summary.postBuildNextOutput.state).toBe("valid")
    expect(fs.existsSync(path.join(root, ".next", "BUILD_ID"))).toBe(true)
  })

  it("does not pass a zero-exit build with invalid post-build output", async () => {
    const root = makeTempRoot()

    const summary = await runSafeBuild({
      root,
      currentPid: 11,
      processRowsBefore: [{ pid: 11, ppid: 1, commandLine: "node scripts/build-app-safe.js" }],
      processRowsAfter: [{ pid: 11, ppid: 1, commandLine: "node scripts/build-app-safe.js" }],
      buildRunner: async () => ({
        commandLine: "node node_modules/next/dist/bin/next build",
        exitCode: 0,
        signal: null,
        timedOut: false,
      }),
    })

    expect(summary.status).toBe("failed-post-build-output")
    expect(summary.exitCode).toBe(1)
    expect(summary.postBuildNextOutput.state).toBe("absent")
  })

  it("resolves the normal build command to the local Next entrypoint", () => {
    const root = makeTempRoot()
    writeFile(path.join(root, "node_modules", "next", "dist", "bin", "next"), "#!/usr/bin/env node\n")

    const command = resolveNextBuildCommand(root)

    expect(command.command).toBe(process.execPath)
    expect(command.args).toEqual([
      path.join(root, "node_modules", "next", "dist", "bin", "next"),
      "build",
    ])
  })
})
