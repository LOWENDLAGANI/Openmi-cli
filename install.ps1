param(
    [string]$Version = $env:OPENMI_VERSION,
    [string]$Binary,
    [switch]$NoModifyPath
)

$ErrorActionPreference = "Stop"
$App = "openmi"
$Repo = "LOWENDLAGANI/Openmi-cli"
$InstallDir = Join-Path $HOME ".openmi\bin"

function Resolve-LatestVersion {
    try {
        $tags = Invoke-RestMethod -Uri "https://registry.npmjs.org/-/package/@minetallestmc%2fopenmi/dist-tags" -TimeoutSec 20
        if ($tags.latest) { return [string]$tags.latest }
    } catch {}
    try {
        $release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers @{ "User-Agent" = "openmi-installer" } -TimeoutSec 20
        if ($release.tag_name) { return ([string]$release.tag_name).TrimStart("v") }
    } catch {}
    throw "Could not determine the latest Openmi version. Pass -Version explicitly."
}

function Add-ToUserPath([string]$Dir) {
    $current = [Environment]::GetEnvironmentVariable("Path", "User")
    $parts = @()
    if ($current) { $parts = $current.Split(";") | Where-Object { $_ -ne "" } }
    if ($parts -contains $Dir) { return }
    $next = (@($parts) + $Dir) -join ";"
    [Environment]::SetEnvironmentVariable("Path", $next, "User")
    $env:Path = "$Dir;$env:Path"
    Write-Host "Added $Dir to your user PATH. Restart your terminal to pick it up."
}

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$destination = Join-Path $InstallDir "$App.exe"

if ($Binary) {
    if (-not (Test-Path $Binary)) { throw "Binary not found at $Binary" }
    Copy-Item -Force $Binary $destination
} else {
    if (-not $Version) { $Version = Resolve-LatestVersion }
    $Version = $Version.TrimStart("v")
    $archRaw = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
    $arch = if ($archRaw -eq "Arm64") { "arm64" } elseif ($archRaw -eq "X64") { "x64" } else { throw "Unsupported CPU architecture: $archRaw" }
    $target = "windows-$arch"
    $url = "https://github.com/$Repo/releases/download/v$Version/$App-$target.zip"
    $temp = Join-Path ([System.IO.Path]::GetTempPath()) ("openmi-install-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Force -Path $temp | Out-Null
    try {
        $archive = Join-Path $temp "$App-$target.zip"
        Write-Host "Downloading Openmi v$Version for $target..."
        try {
            Invoke-WebRequest -Uri $url -OutFile $archive -UseBasicParsing -TimeoutSec 60
        } catch {
            if ($arch -eq "x64") {
                $target = "windows-x64-baseline"
                $url = "https://github.com/$Repo/releases/download/v$Version/$App-$target.zip"
                Write-Host "Retrying with baseline build for older CPUs..."
                Invoke-WebRequest -Uri $url -OutFile $archive -UseBasicParsing -TimeoutSec 60
            } else { throw }
        }
        Expand-Archive -Path $archive -DestinationPath (Join-Path $temp "extracted") -Force
        $exe = Join-Path $temp "extracted\$App.exe"
        if (-not (Test-Path $exe)) { throw "The downloaded archive did not contain $App.exe" }
        Copy-Item -Force $exe $destination
    } finally {
        Remove-Item -Recurse -Force $temp -ErrorAction SilentlyContinue
    }
}

if (-not $NoModifyPath) { Add-ToUserPath $InstallDir } else { Write-Host "Add $InstallDir to your PATH to run openmi from any shell." }

Write-Host "Openmi was installed to $destination"
try { & $destination --version } catch {}
Write-Host "Next: openmi login; openmi"
