[CmdletBinding()]
param(
  [string]$RuntimeDir,
  [string]$ProfileDir,
  [string]$RunId = (Get-Date -Format "yyyyMMdd-HHmmss-fff")
)

# Windows counterpart of deepseek/setup-mac.sh. Links the deployed connector
# runtime's DeepSeek plugin into the DeepSeek Harness profile and inserts the
# matching Loader row into cordis.patch.yml. It never reads model credentials.
#
# Differences from the macOS script, all forced by Windows:
#   * a directory junction is used instead of a symlink, so no elevation and no
#     Developer Mode are required;
#   * the patch file is edited as bytes and written back as UTF-8 without BOM,
#     preserving the original line endings, because the profile patch is owned
#     by DeepSeek Harness and must not be reformatted;
#   * a CRLF profile patch is accepted (the macOS regex only matches LF).
#
# The plugin row is loaded by DeepSeek Harness at boot, so a running Harness
# must be restarted before the connector listens.

$ErrorActionPreference = "Stop"

$PackageName = "@local/wps-connector-deepseek"
$RowId = "wps-connector-deepseek"
$ShortName = "wps"
$RuntimeEnvVar = "WPS_CONNECTOR_RUNTIME_ROOT"
$DefaultRuntimeDir = Join-Path $env:LOCALAPPDATA "WPS Connector\runtime"
$AllowSourceLink = $true

function Get-ConnectorFullPath([string]$Path) {
  if ([string]::IsNullOrWhiteSpace($Path)) { throw "Path is empty." }
  $full = [System.IO.Path]::GetFullPath($Path)
  if ($full.Length -gt 3) { $full = $full.TrimEnd('\', '/') }
  return $full
}

function Test-ConnectorSamePath([string]$Left, [string]$Right) {
  return [string]::Equals((Get-ConnectorFullPath $Left), (Get-ConnectorFullPath $Right), [System.StringComparison]::OrdinalIgnoreCase)
}

function Test-ConnectorSameBytes([byte[]]$Left, [byte[]]$Right) {
  if ($null -eq $Left -or $null -eq $Right) { return $false }
  if ($Left.Length -ne $Right.Length) { return $false }
  for ($index = 0; $index -lt $Left.Length; $index++) {
    if ($Left[$index] -ne $Right[$index]) { return $false }
  }
  return $true
}

function Write-ConnectorResult([object]$Value) {
  $plain = [ordered]@{}
  foreach ($property in @($Value.Keys)) { $plain[[string]$property] = $Value[$property] }
  Write-Output ($plain | ConvertTo-Json -Depth 10 -Compress)
}

$runtime = if ($RuntimeDir) { $RuntimeDir } elseif ([Environment]::GetEnvironmentVariable($RuntimeEnvVar)) { [Environment]::GetEnvironmentVariable($RuntimeEnvVar) } else { $DefaultRuntimeDir }
$runtime = Get-ConnectorFullPath $runtime
$pluginDir = Join-Path $runtime "deepseek"
$pluginIndex = Join-Path $pluginDir "index.js"
$toolSchemas = Join-Path $runtime "apps\shared\toolSchemas.js"
if (-not (Test-Path -LiteralPath $pluginIndex -PathType Leaf) -or -not (Test-Path -LiteralPath $toolSchemas -PathType Leaf)) {
  throw "WPS Connector runtime is missing; install or deploy it first. Expected $pluginIndex and $toolSchemas."
}

$profile = if ($ProfileDir) { $ProfileDir } elseif ($env:DSH_PROFILE_DIR) { $env:DSH_PROFILE_DIR } else { Join-Path $env:USERPROFILE ".dsh\profiles\desktop" }
$profile = Get-ConnectorFullPath $profile
$patchPath = Join-Path $profile "cordis.patch.yml"
if (-not (Test-Path -LiteralPath $patchPath -PathType Leaf)) {
  throw "DeepSeek Desktop profile is missing; start DeepSeek Harness once first. Expected $patchPath."
}

$packageLeaf = $PackageName.Split('/')[1]
$localDir = Join-Path $profile "node_modules\@local"
$linkPath = Join-Path $localDir $packageLeaf
[System.IO.Directory]::CreateDirectory($localDir) | Out-Null

$linkAction = "retained"
$allowedTargets = @(Get-ConnectorFullPath $pluginDir)
if ($AllowSourceLink) { $allowedTargets += (Get-ConnectorFullPath (Join-Path (Split-Path -Parent $runtime) "source\deepseek")) }

$existing = Get-Item -LiteralPath $linkPath -Force -ErrorAction SilentlyContinue
if ($null -ne $existing) {
  $isLink = $existing.LinkType -in @("Junction", "SymbolicLink")
  if (-not $isLink) {
    throw "A different DeepSeek connector already occupies the target path: $linkPath"
  }
  $target = @($existing.Target)[0]
  $targetMatches = $false
  foreach ($allowed in $allowedTargets) { if (Test-ConnectorSamePath $target $allowed) { $targetMatches = $true; break } }
  if (-not $targetMatches -or -not (Test-Path -LiteralPath (Join-Path $linkPath "index.js") -PathType Leaf)) {
    throw "Existing WPS connector link points elsewhere; repair it manually: $linkPath -> $target"
  }
} else {
  New-Item -ItemType Junction -Path $linkPath -Target $pluginDir | Out-Null
  if (-not (Test-Path -LiteralPath (Join-Path $linkPath "index.js") -PathType Leaf)) {
    throw "WPS connector link was created but does not resolve to the plugin: $linkPath"
  }
  $linkAction = "created"
}

$original = [System.IO.File]::ReadAllBytes($patchPath)
$originalText = (New-Object System.Text.UTF8Encoding($false, $true)).GetString($original)
$newline = if ($originalText.Contains("`r`n")) { "`r`n" } else { "`n" }
$idPattern = "(?m)^[ \t]*- id:[ \t]*" + [regex]::Escape($RowId) + "[ \t]*\r?$"
$namePattern = "^[ \t]*name:[ \t]*[`"']?" + [regex]::Escape($PackageName) + "[`"']?[ \t]*\r?$"
$idMatches = [regex]::Matches($originalText, $idPattern)
if ($idMatches.Count -gt 1) {
  throw "Multiple WPS connector entries exist; repair the profile manually."
}

$entryLines = @(
  "- insert:",
  "    - id: $RowId",
  "      name: `"$PackageName`"",
  "      config: {}"
)
$entry = ($entryLines -join $newline) + $newline

$patchAction = "retained"
$backupPath = $null
if ($idMatches.Count -eq 1) {
  $tail = $originalText.Substring($idMatches[0].Index + $idMatches[0].Length)
  $tailLines = $tail -split "`n"
  $nextLine = if ($tailLines.Count -gt 1) { $tailLines[1] } else { "" }
  if ($nextLine -notmatch $namePattern) {
    throw "Existing WPS connector entry has a different package; repair it manually."
  }
} else {
  $timestamp = Get-Date -Format "yyyyMMdd-HHmmss"
  $backupPath = Join-Path $profile ("cordis.patch.yml.backup-" + $ShortName + "-" + $timestamp)
  if (Test-Path -LiteralPath $backupPath) {
    throw "A backup with this timestamp exists; retry later: $backupPath"
  }
  Copy-Item -LiteralPath $patchPath -Destination $backupPath -Force
  $newText = if ($originalText.Trim() -eq "[]") { $entry } else { $originalText + $newline + $entry }
  $encoding = New-Object System.Text.UTF8Encoding($false)
  $temporary = Join-Path $profile ("." + $ShortName + "-patch-" + [guid]::NewGuid().ToString("N"))
  try {
    [System.IO.File]::WriteAllBytes($temporary, $encoding.GetBytes($newText))
    if (-not (Test-ConnectorSameBytes ([System.IO.File]::ReadAllBytes($patchPath)) $original)) {
      throw "DeepSeek profile changed concurrently; retry setup."
    }
    Move-Item -LiteralPath $temporary -Destination $patchPath -Force
  } finally {
    if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue }
  }
  $patchAction = "inserted"
}

Write-ConnectorResult ([ordered]@{
  ok = $true
  runId = $RunId
  package = $PackageName
  rowId = $RowId
  runtimeDir = $runtime
  profileDir = $profile
  linkPath = $linkPath
  linkAction = $linkAction
  patchPath = $patchPath
  patchAction = $patchAction
  backupPath = $backupPath
  restartRequired = $true
})
