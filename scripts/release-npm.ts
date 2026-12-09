/**
 * Publishing to npm from CI, through trusted publishing (OIDC).
 *
 * The release workflow runs this once release-please has created a release. No
 * token is stored anywhere: npm trades the workflow's OIDC identity for a
 * short-lived credential, and attaches a provenance attestation that ties each
 * tarball to this repository and this commit.
 *
 * Bun packs and npm publishes. Bun is what replaces `workspace:*` with the
 * exact version when packing (see scripts/publish-manual.ts). `bun publish` does not
 * support trusted publishing; `npm publish` does, from 11.5.1 on.
 *
 * Safe to re-run: a version already on the registry is skipped, so a run that
 * failed halfway can be retried and only publishes what is missing.
 *
 *   bun run scripts/release-npm.ts             publish
 *   bun run scripts/release-npm.ts --dry-run   pack, and `npm publish --dry-run`
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

/** Dependency order: a package never goes out before what it depends on. */
const PACKAGES = ['core', 'sidecar', 'node', 'bun'] as const
const ROOT = path.resolve(import.meta.dir, '..')
const dry = process.argv.includes('--dry-run')

const fail = (msg: string): never => {
  console.error(`\n  ${msg}\n`)
  process.exit(1)
}

const version: string = (await Bun.file(`${ROOT}/package.json`).json()).version
// '0.2.0-alpha.3' goes to the 'alpha' dist-tag; a stable version goes to 'latest'.
const distTag = version.includes('-') ? version.split('-')[1]!.split('.')[0]! : 'latest'

// release-please bumps every package together. If one was left behind, the
// release is broken and nothing should go out.
for (const pkg of PACKAGES) {
  const v: string = (await Bun.file(`${ROOT}/packages/${pkg}/package.json`).json()).version
  if (v !== version) fail(`packages/${pkg} is at ${v}, the release is ${version}. Nothing was published.`)
}

const npmVersion = (await Bun.$`npm --version`.nothrow().quiet().text()).trim()
const [major = 0, minor = 0, patch = 0] = npmVersion.split('.').map(Number)
if (major < 11 || (major === 11 && (minor < 5 || (minor === 5 && patch < 1)))) {
  fail(`npm ${npmVersion || '(not found)'} cannot do trusted publishing: it needs 11.5.1 or newer.`)
}

console.log(`\n  ${dry ? 'DRY RUN' : 'PUBLISHING'} ${version} with dist-tag "${distTag}" (npm ${npmVersion})\n`)

const out = mkdtempSync(path.join(tmpdir(), 'moelog-pack-'))
const published: string[] = []

try {
  for (const pkg of PACKAGES) {
    const dir = `${ROOT}/packages/${pkg}`
    const name: string = (await Bun.file(`${dir}/package.json`).json()).name
    const spec = `${name}@${version}`

    const onRegistry = await Bun.$`npm view ${spec} version`.nothrow().quiet()
    if (onRegistry.exitCode === 0 && onRegistry.text().trim() === version) {
      console.log(`  = ${spec} is already on npm, skipped`)
      continue
    }

    const pack = await Bun.$`bun pm pack --quiet --destination ${out}`.cwd(dir).nothrow().quiet()
    if (pack.exitCode !== 0) fail(`packing ${spec} failed:\n${pack.stderr.toString()}`)
    const tarball = path.join(out, path.basename(pack.text().trim()))

    const args = dry
      ? ['publish', tarball, '--dry-run', '--access', 'public', '--tag', distTag]
      : ['publish', tarball, '--provenance', '--access', 'public', '--tag', distTag]
    const r = await Bun.$`npm ${args}`.nothrow()

    if (r.exitCode !== 0) {
      // Say exactly what did and did not go out: a published version cannot be
      // replaced. A re-run picks up from here.
      console.error(`\n  FAILED on ${spec}`)
      fail(
        published.length > 0
          ? `Already published and NOT reversible: ${published.join(', ')}. Re-run to publish the rest.`
          : 'Nothing was published in this run.',
      )
    }
    published.push(spec)
    console.log(`  + ${spec}`)
  }
} finally {
  rmSync(out, { recursive: true, force: true })
}

console.log(dry ? '\n  Dry run complete.\n' : `\n  Done. Check with: npm view @moecorp/moelog-node dist-tags\n`)
