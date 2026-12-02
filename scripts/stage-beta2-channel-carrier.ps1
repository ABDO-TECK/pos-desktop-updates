[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

if (-not $IsWindows -or $env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or
    $env:GITHUB_REPOSITORY -cne 'ABDO-TECK/pos-desktop-updates' -or
    $env:GITHUB_REF -cne 'refs/heads/codex/beta-0.0.15-beta.2-release' -or
    $env:GITHUB_ACTOR_ID -cne '201360260' -or (git rev-parse HEAD) -cne $env:SOURCE_SHA -or
    -not $env:UPDATE_PRIVATE_KEY) {
    throw 'Use the guarded GitHub-hosted Windows beta.2 stage.'
}

$setup = Join-Path $env:RUNNER_TEMP 'setup14-shell'
$stableShell = Join-Path $setup 'source'
$build = Join-Path $env:RUNNER_TEMP 'shell-release-a44773e9675841a3be53781c0c4d2ffb'
$betaShell = Join-Path $build 'target/win-unpacked'
$stableApp = Join-Path $stableShell 'resources/app.asar.unpacked'
$betaApp = Join-Path $betaShell 'resources/app.asar.unpacked'
$stableInventory = Join-Path $setup 'deployment-inventory.json'
$assets = (Resolve-Path -LiteralPath 'release-assets').Path
$betaInventory = Join-Path $assets 'deployment-inventory.json'
$contract = Join-Path $build 'target-contract.json'
$common = @("--contract=$contract", '--carrier-tag=v0.0.15-beta.2', "--output=$assets")
$intoBeta = @("--source-root=$stableApp", "--source-inventory=$stableInventory", "--target-root=$betaApp", "--target-inventory=$betaInventory",
    '--target-repo=pos-desktop-updates', '--target-tag=v0.0.15-beta.2')
$intoStable = @("--source-root=$betaApp", "--source-inventory=$betaInventory", "--target-root=$stableApp", "--target-inventory=$stableInventory",
    '--target-repo=pos-desktop', '--target-tag=v0.0.14')

php scripts/build-channel-transition.php @common @intoBeta "--shell-root=$stableShell"
php scripts/build-channel-transition.php @common @intoStable "--shell-root=$stableShell" --append

@"
# POS Desktop 0.0.15-beta.2

Windows x64 beta update for POS Desktop.

- Existing 0.0.15-beta.1 installations based on Setup 0.0.14 can apply the signed Format 2 update through Admin Update Center.
- The updater can download a smaller signed binary transport and retains a signed ZIP fallback.
- Setup 0.0.14 users can select Beta in Admin Update Center to install the beta application while retaining their installed shell. Selecting Stable restores the stable application while retaining the current shell.

Source commit $env:SOURCE_SHA
"@ | Set-Content -LiteralPath (Join-Path $assets 'release-notes.md') -Encoding utf8NoBOM
