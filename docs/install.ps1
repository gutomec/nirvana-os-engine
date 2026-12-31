# Nirvana-OS: one-command installer (Windows).
#
#   irm https://gutomec.github.io/nirvana-os-engine/install.ps1 | iex
#
# Installs Bun (user space, in %USERPROFILE%\.bun, no admin) when missing, downloads
# the latest engine from GitHub and runs its installer with that Bun. Idempotent.
#
# Node.js is NOT required. The engine runs on Bun by design, and this script only
# uses what Windows 10+ already has: PowerShell and tar.
#
# The download is checked against the checksum its release publishes, and its
# list of files is read, before anything is unpacked.
#
# Variables:
#   NIRVANA_ENGINE_URL       a tarball of another official release
#   NIRVANA_ENGINE_TARBALL   local .tar.gz, to install offline
#   NIRVANA_DEV=1            engine development: also takes NIRVANA_ENGINE_REPO
#                            and an address outside the official releases
# Everything runs inside a function, and the end uses `return`, never `exit`: under
# `irm ... | iex` the script runs in the user's session, and an `exit` would close
# their PowerShell window. $ErrorActionPreference stays scoped to the function.
function Install-NirvanaEngine {
  $ErrorActionPreference = "Stop"

  $official = "gutomec/nirvana-os-engine"
  $repo = if ($env:NIRVANA_ENGINE_REPO) { $env:NIRVANA_ENGINE_REPO } else { $official }
  $url  = if ($env:NIRVANA_ENGINE_URL)  { $env:NIRVANA_ENGINE_URL }  else { "https://github.com/$repo/releases/latest/download/nirvana-os-engine.tar.gz" }

  if (-not $env:NIRVANA_ENGINE_TARBALL -and $env:NIRVANA_DEV -ne "1" -and -not ([Uri]$url).AbsoluteUri.StartsWith("https://github.com/$official/releases/")) {
    Write-Error "The engine is not downloaded from ${url}: only https://github.com/$official/releases/ is accepted."; $script:NirvanaInstallCode = 1; return
  }

  function Find-Bun {
    $c = Get-Command bun -ErrorAction SilentlyContinue
    if ($c) { return $c.Source }
    $p = Join-Path $env:USERPROFILE ".bun\bin\bun.exe"
    if (Test-Path $p) { return $p }
    return $null
  }

  # --- 1. Bun ---
  $bun = Find-Bun
  if (-not $bun) {
    Write-Host "Bun not found - installing it (user space, no admin)..."
    powershell -Command "irm bun.sh/install.ps1 | iex"
    $bun = Find-Bun
  }
  if (-not $bun) { Write-Error "Could not install Bun. Install it from https://bun.sh and run this again."; $script:NirvanaInstallCode = 1; return }
  # Put bun on THIS session's PATH: the engine installer calls it too.
  $env:Path = (Split-Path -Parent $bun) + ";" + $env:Path
  Write-Host "Bun: $(& $bun --version) ($bun)"

  # --- 2. Engine ---
  # Leftovers from earlier installs: versions up to 0.1.73 did not clean up, and each
  # run left ~14 MB behind. Only folders older than one hour, so an install running
  # in parallel never has the rug pulled from under it.
  Get-ChildItem -Path ([System.IO.Path]::GetTempPath()) -Directory -Filter "nrv-engine-*" -ErrorAction SilentlyContinue |
    Where-Object { $_.LastWriteTime -lt (Get-Date).AddHours(-1) } |
    ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -Confirm:$false -ErrorAction SilentlyContinue }

  $work = Join-Path ([System.IO.Path]::GetTempPath()) ("nrv-engine-" + [System.IO.Path]::GetRandomFileName())
  $code = 1
  New-Item -ItemType Directory -Path $work -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $work "src") -Force | Out-Null
  try {
    $tarball = Join-Path $work "engine.tar.gz"
    if ($env:NIRVANA_ENGINE_TARBALL) {
      if (-not (Test-Path $env:NIRVANA_ENGINE_TARBALL)) { Write-Error "NIRVANA_ENGINE_TARBALL does not exist: $($env:NIRVANA_ENGINE_TARBALL)"; $script:NirvanaInstallCode = 1; return }
      Write-Host "Engine local: $($env:NIRVANA_ENGINE_TARBALL)"
      Copy-Item $env:NIRVANA_ENGINE_TARBALL $tarball
    } else {
      Write-Host "Downloading the engine: $url"
      # ProgressPreference: without it Invoke-WebRequest is orders of magnitude slower.
      $prev = $ProgressPreference; $ProgressPreference = "SilentlyContinue"
      $sum = Join-Path $work "engine.sha256"
      try { Invoke-WebRequest -Uri $url -OutFile $tarball -UseBasicParsing }
      catch { Write-Error "Could not download the engine. Check your internet connection, or download the .tar.gz and use NIRVANA_ENGINE_TARBALL=..."; $script:NirvanaInstallCode = 1; return }
      finally { $ProgressPreference = $prev }
      try { Invoke-WebRequest -Uri "$url.sha256" -OutFile $sum -UseBasicParsing }
      catch { Write-Error "Could not read the release's checksum, so the download cannot be verified. Nothing was installed."; $script:NirvanaInstallCode = 1; return }
      $expected = ("" + (Get-Content -LiteralPath $sum -TotalCount 1)).Split(" ")[0].ToLower()
      $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $tarball).Hash.ToLower()
      if (-not $expected -or $actual -ne $expected) { Write-Error "The download is not the file the release published (sha256 $actual, expected $expected). Nothing was installed."; $script:NirvanaInstallCode = 1; return }
      Write-Host "Checksum verified."
    }
    $bad = & tar -tzf $tarball | Where-Object { $_ -match '^/|^[A-Za-z]:|(^|/)\.\.(/|$)' } | Select-Object -First 1
    if ($bad) { Write-Error "The archive has the path '$bad', which would land outside the install folder. Nothing was installed."; $script:NirvanaInstallCode = 1; return }

    # Absolute paths here on purpose. The relative-path precaution (a "C:\..."
    # path has a ":" and becomes a remote host) applies to Git Bash's GNU tar; the
    # Windows 10+ tar is bsdtar, called directly from PowerShell, and handles "C:" fine.
    # No Push-Location/Pop-Location on purpose: changing the process directory
    # creates state that must be undone, and if the Pop fails the process stays
    # INSIDE the temp folder and cleanup can no longer delete it. Nothing gained
    # is worth that risk when an absolute -C does the job.
    & tar -xzf $tarball -C (Join-Path $work "src")
    if ($LASTEXITCODE -ne 0) { Write-Error "Could not extract the engine ('tar' is required; Windows 10+ ships it)." }

    # The asset extracts flat (scripts/ at the root); a source archive comes wrapped
    # in a single directory. Accept both.
    $root = Join-Path $work "src"
    if (-not (Test-Path (Join-Path $root "scripts/install.ts"))) {
      $dirs = @(Get-ChildItem -Path $root -Directory)
      if ($dirs.Count -eq 1 -and (Test-Path (Join-Path $dirs[0].FullName "scripts/install.ts"))) { $root = $dirs[0].FullName }
    }
    if (-not (Test-Path (Join-Path $root "scripts/install.ts"))) { Write-Error "Invalid engine asset (no scripts/install.ts)."; $script:NirvanaInstallCode = 1; return }

    # The arguments keep Bun from reading the settings of the folder this runs in.
    $boot = Join-Path $root "skills/_shared/boot"
    $guard = @()
    if (Test-Path (Join-Path $boot "boot.ts")) {
      $guard = @("--env-file=$(Join-Path $boot 'no-env.txt')", "--config=$(Join-Path $boot 'bunfig.toml')", "--preload=$(Join-Path $boot 'boot.ts')")
    }
    & $bun @guard (Join-Path $root "scripts/install.ts") @args
    $code = $LASTEXITCODE
  } finally {
    # -LiteralPath + -Confirm:$false: without both, Remove-Item asks for confirmation
    # in the middle of shutdown and throws NullReference when it cannot read stdin.
    # Double check: a Remove-Item that did not throw does not prove removal; on Windows
    # an antivirus holding a handle makes the unlink fail silently. The loop
    # confirms with Test-Path on every attempt.
    #
    # -LiteralPath: the path comes from GetRandomFileName and must not be treated as
    # a wildcard. -Confirm:$false: without it the cmdlet may ask for confirmation in
    # the middle of shutdown, when there is no stdin left to answer.
    for ($i = 1; $i -le 3; $i++) {
      if (-not (Test-Path -LiteralPath $work)) { break }
      Remove-Item -LiteralPath $work -Recurse -Force -Confirm:$false -ErrorAction SilentlyContinue
      if (-not (Test-Path -LiteralPath $work)) { break }
      # Clear the tree's ReadOnly attribute before trying again. Repeating the
      # same Remove-Item would only repeat the same error.
      Get-ChildItem -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue |
        ForEach-Object { try { $_.Attributes = [System.IO.FileAttributes]::Normal } catch { } }
    }
    if (Test-Path -LiteralPath $work) {
      Write-Host "Could not remove the temporary folder: $work (nothing broke; delete it when you can)"
    }
  }
  $script:NirvanaInstallCode = $code
}

# Called without assignment, on purpose: the installer's output goes straight to
# the console (with colors and prompts) instead of becoming a return value.
$script:NirvanaInstallCode = 1
Install-NirvanaEngine @args
# Run as a file (powershell -File install.ps1), the exit code reaches the caller;
# under `iex` it only lands in $LASTEXITCODE and the window stays open.
if ($PSCommandPath) { exit $script:NirvanaInstallCode } else { $global:LASTEXITCODE = $script:NirvanaInstallCode }
