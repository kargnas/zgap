# Usage: irm https://raw.githubusercontent.com/kargnas/zgap/main/install.ps1 | iex
# The script block keeps these settings out of the PowerShell session that runs `iex`.
& {
  $ErrorActionPreference = 'Stop'
  $registry = 'https://registry.npmjs.org'
  $bunInstallDir = if ($env:BUN_INSTALL) { $env:BUN_INSTALL } else { Join-Path $HOME '.bun' }
  $zgapBinDir = Join-Path $bunInstallDir 'bin'
  $originalPath = $env:Path

  function Find-Bun {
    (Get-Command bun -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  }
  function Invoke-Bun {
    & $bun @args
    if ($LASTEXITCODE -ne 0) { throw "bun $($args -join ' ') failed with exit code $LASTEXITCODE." }
  }

  $bun = Find-Bun
  if (-not $bun) {
    if (-not (Test-Path (Join-Path $zgapBinDir 'bun.exe'))) {
      Invoke-RestMethod https://bun.com/install.ps1 | Invoke-Expression
    }
    $env:Path = "$zgapBinDir;$originalPath"
    $bun = Find-Bun
    if (-not $bun) { throw 'Bun installation failed. Install it from https://bun.com and run this again.' }
  }

  # Remove a prior path or linked install first; otherwise Bun can keep two `zgap`
  # entries in the global manifest and make the lockfile invalid.
  $globalPackage = Join-Path $bunInstallDir 'install\global\package.json'
  if ((Test-Path $globalPackage) -and (Get-Content $globalPackage -Raw).Contains('"zgap"')) {
    Invoke-Bun remove -g zgap
  }
  # Pin the registry: some machines set the default registry to npm.pkg.github.com
  # for private GitHub Packages, which 404s public tarballs like path-to-regexp.
  Invoke-Bun add -g github:kargnas/zgap#main --force --no-cache --registry $registry
  # `bun add` keeps the lockfile's previously pinned commit even with --force --no-cache,
  # so reruns of this installer need `bun update` to re-resolve #main to the latest commit.
  Invoke-Bun update -g zgap --force --no-cache --registry $registry

  Write-Output "Installed zgap to $(Join-Path $zgapBinDir 'zgap.exe')."
  $savedPath = 'User', 'Machine' | ForEach-Object { [Environment]::GetEnvironmentVariable('Path', $_) -split ';' }
  if ($savedPath -contains $zgapBinDir) {
    Write-Output 'Run `zgap` to get started.'
  } else {
    Write-Output "$zgapBinDir is not on your PATH yet, so ``zgap`` will not be found in a new terminal."
    Write-Output 'Run this line once, then open a new terminal and run `zgap`:'
    Write-Output "  [Environment]::SetEnvironmentVariable('Path', [Environment]::GetEnvironmentVariable('Path', 'User') + ';$zgapBinDir', 'User')"
  }
}
