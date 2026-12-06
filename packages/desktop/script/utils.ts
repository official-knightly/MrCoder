import { chmod, copyFile, cp, mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { Option, Schema } from "effect"

const CLI_VERSION = "dev"

const Manifest = Schema.fromJsonString(Schema.Struct({ version: Schema.NonEmptyString }))

export type Channel = "dev" | "beta" | "prod"

export function resolveChannel(): Channel {
  const raw = process.env.OPENCODE_CHANNEL

  if (raw === "dev" || raw === "beta" || raw === "prod") return raw

  if (raw === "latest") return "prod"

  return "dev"
}

export const CLI_BINARIES: Array<{ target: string; package: string; os: string; cpu: string }> = [
  {
    target: "darwin-arm64",
    package: "@opencode/cli-darwin-arm64",
    os: "darwin",
    cpu: "arm64",
  },
  {
    target: "darwin-x64",
    package: "@opencode/cli-darwin-x64-baseline",
    os: "darwin",
    cpu: "x64",
  },
  {
    target: "windows-arm64",
    package: "@opencode/cli-windows-arm64",
    os: "win32",
    cpu: "arm64",
  },
  {
    target: "windows-x64",
    package: "@opencode/cli-windows-x64-baseline",
    os: "win32",
    cpu: "x64",
  },
  {
    target: "linux-x64",
    package: "@opencode/cli-linux-x64-baseline",
    os: "linux",
    cpu: "x64",
  },
  {
    target: "linux-arm64",
    package: "@opencode/cli-linux-arm64",
    os: "linux",
    cpu: "arm64",
  },
]

function nativeTarget() {
  const { platform, arch } = process

  if (platform === "darwin") return arch === "arm64" ? "darwin-arm64" : "darwin-x64"

  if (platform === "win32") return arch === "arm64" ? "windows-arm64" : "windows-x64"

  if (platform === "linux") return arch === "arm64" ? "linux-arm64" : "linux-x64"
  throw new Error(`Unsupported platform: ${platform}/${arch}`)
}

export function getCurrentCli(target = process.env.OPENCODE_TARGET ?? nativeTarget()) {
  const normalizedTarget = target.replace(/-baseline$/, "")
  const binaryConfig = CLI_BINARIES.find((item) => item.target === normalizedTarget)

  if (!binaryConfig) throw new Error(`CLI configuration not available for target '${target}'`)

  return binaryConfig
}

export function nodePtyPackage(target?: string) {
  const cli = getCurrentCli(target)

  return `@lydell/node-pty-${cli.os}-${cli.cpu}`
}

export async function downloadCliToResources(version = CLI_VERSION, dest = windowsify("resources/mrcoder-cli")) {
  const { $ } = await import("bun")
  const cli = getCurrentCli()
  const directory = await mkdtemp(join(tmpdir(), "mrcoder-cli-"))

  try {
    await $`bun install --no-save --cwd ${directory} ${`${cli.package}@${version}`} ${`--os=${cli.os}`} ${`--cpu=${cli.cpu}`}`
    await copyCliToResources(join(directory, "node_modules", cli.package), dest)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }

  console.log(`Copied ${cli.package}@${version} to ${dest}`)
}

export async function copyBuiltCliToResources(root: string, dest = windowsify("resources/mrcoder-cli")) {
  const cli = getCurrentCli()
  const directory = cli.package.replace("@opencode/", "")
  await copyCliToResources(join(root, directory), dest)
}

// The package directory is an npm package: its package.json version is the string the executable
// prints for --version. Writing it next to the executable spares the desktop a ~400 ms spawn of the
// 200 MB binary on first launch.
async function copyCliToResources(pkg: string, dest: string) {
  const cli = getCurrentCli()
  await copyFile(join(pkg, "bin", cli.os === "win32" ? "opencode.exe" : "opencode"), dest)
  await prepareCli(dest)

  const base = cli.os === "linux"
    ? `linux-${cli.cpu}`
    : cli.os === "darwin"
      ? cli.cpu === "arm64" ? "mac-arm64-metal" : "mac-x64"
      : `win-${cli.cpu}`

  // Bun's isolated workspace linker stores node-llama-cpp and its optional native
  // packages inside node_modules/.bun/<package>/node_modules. Do not assume the
  // native packages are hoisted into the repository's top-level node_modules.
  const corePackage = join(dirname(fileURLToPath(import.meta.url)), "../../core/package.json")
  const coreRequire = createRequire(corePackage)
  const llamaEntry = coreRequire.resolve("node-llama-cpp")
  const searchRoots: string[] = []
  let current = dirname(llamaEntry)
  while (current !== dirname(current)) {
    if (basename(current) === "node-llama-cpp") searchRoots.push(join(dirname(current), "@node-llama-cpp"))
    current = dirname(current)
  }
  searchRoots.push(join(dirname(fileURLToPath(import.meta.url)), "../../../node_modules/@node-llama-cpp"))

  let rootModules = ""
  let nativePackages: string[] = []
  for (const candidate of [...new Set(searchRoots)]) {
    const available = await readdir(candidate).catch(() => [])
    const matching = available.filter((name) => name === base || name.startsWith(`${base}-`))
    if (!matching.includes(base)) continue
    rootModules = candidate
    nativePackages = matching
    break
  }

  if (!rootModules) {
    throw new Error(
      `Missing node-llama-cpp native runtime @node-llama-cpp/${base}; resolved node-llama-cpp at ${llamaEntry}; searched ${searchRoots.join(", ")}`,
    )
  }

  const nativeDestination = join(dirname(dest), "node_modules", "@node-llama-cpp")
  await mkdir(nativeDestination, { recursive: true })
  await Promise.all(nativePackages.map((name) =>
    cp(join(rootModules, name), join(nativeDestination, name), { recursive: true, dereference: true }),
  ))

  const manifest = Option.getOrUndefined(
    Schema.decodeUnknownOption(Manifest)(await Bun.file(join(pkg, "package.json")).text()),
  )

  if (!manifest) throw new Error(`Bundled CLI package has no version: ${pkg}`)
  await Bun.write(versionFile(dest), manifest.version)
}

export function versionFile(cli: string) {
  return join(dirname(cli), "mrcoder-cli.version")
}

async function prepareCli(dest: string) {
  const { $ } = await import("bun")

  if (process.platform !== "win32") await chmod(dest, 0o755)

  if (process.platform === "darwin") await $`codesign --force --sign - ${dest}`
}

export function windowsify(path: string) {
  if (path.endsWith(".exe")) return path

  return `${path}${process.platform === "win32" ? ".exe" : ""}`
}
