import childProcess from 'node:child_process'

/**
 * This preload runs only in ReleaseProof's npm process. Older pacote versions
 * dispatch prepare despite --ignore-scripts. Give npm a sentinel script shell
 * and translate dispatch of that shell into a trusted no-op on every OS.
 */
const shell = process.argv
  .find((arg) => arg.startsWith('--script-shell='))
  ?.slice('--script-shell='.length)
if (!shell) throw new Error('ReleaseProof npm guard requires a disabled script shell.')

function denied(): never {
  throw Object.assign(
    new Error(
      'ReleaseProof disabled subprocess execution inside npm. Use registry dependencies for isolated verification.',
    ),
    {
      code: 'RELEASE_PROOF_NPM_SUBPROCESS_DISABLED',
    },
  )
}

interface SpawnOptions {
  file: string
  args: string[]
  windowsVerbatimArguments?: boolean
}
const prototype = childProcess.ChildProcess.prototype as unknown as {
  spawn(options: SpawnOptions): unknown
}
const spawn = prototype.spawn
prototype.spawn = function (this: childProcess.ChildProcess, options: SpawnOptions) {
  if (options.file !== shell) denied()
  return spawn.call(this, {
    ...options,
    file: process.execPath,
    args: [process.execPath, '-e', ''],
    windowsVerbatimArguments: false,
  })
}
Object.assign(childProcess, {
  spawnSync: denied,
  execFileSync: denied,
  execSync: denied,
})
