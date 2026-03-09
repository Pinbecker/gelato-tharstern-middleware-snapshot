<#  Connect-Tharstern.ps1
    Minimal connection bootstrap for Tharstern API.
    Loads .env (same folder) if present, reads required vars, gets token, builds headers,
    sets $global:Tharstern for this terminal session.

    Required env vars:
      THARSTERN_BASEURL
      THARSTERN_EMAIL
      THARSTERN_PASSWORD
      THARSTERN_APPID

    Usage:
      . .\Connect-Tharstern.ps1   # dot-source
#>

# ---- load .env if present (same directory as this script) ----
$envPath = Join-Path $PSScriptRoot ".env"
if (Test-Path $envPath) {
  Get-Content $envPath | ForEach-Object {
    $line = $_.Trim()
    if ($line -and -not $line.StartsWith('#') -and $line.Contains('=')) {
      $name, $value = $line.Split('=', 2)
      $name  = $name.Trim()
      $value = $value.Trim()

      # remove surrounding quotes if you used them
      if (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'"))) {
        $value = $value.Substring(1, $value.Length - 2)
      }

      [Environment]::SetEnvironmentVariable($name, $value, "Process")
    }
  }
}

function Get-RequiredEnv([string]$name) {
  $v = [Environment]::GetEnvironmentVariable($name, "Process")
  if (-not $v) { $v = [Environment]::GetEnvironmentVariable($name, "User") }
  if (-not $v) { $v = [Environment]::GetEnvironmentVariable($name, "Machine") }
  if (-not $v) { throw "Missing environment variable: $name" }
  return $v
}

$baseUrl = (Get-RequiredEnv "THARSTERN_BASEURL").TrimEnd('/')
$email   = Get-RequiredEnv "THARSTERN_EMAIL"
$pass    = Get-RequiredEnv "THARSTERN_PASSWORD"
$appId   = Get-RequiredEnv "THARSTERN_APPID"

$tokenUrl = "{0}/api/authentication/GenerateAPIToken?email={1}&password={2}&applicationId={3}" -f `
  $baseUrl,
  [uri]::EscapeDataString($email),
  [uri]::EscapeDataString($pass),
  [uri]::EscapeDataString($appId)

try {
  $r = Invoke-RestMethod -Method GET -Uri $tokenUrl -ErrorAction Stop
} catch {
  throw "Token request failed: $($_.Exception.Message)"
}

# Basic sanity checks
if (-not $r.Status -or $r.Status.Success -ne $true) {
  $raw = $r | ConvertTo-Json -Depth 6
  throw "Token request did not return Success=True. Response: $raw"
}

$token = $null
if ($r.Details -and $r.Details.PSObject.Properties.Name -contains "Token") {
  $token = $r.Details.Token
}

if (-not $token -or $token -eq "00000000-0000-0000-0000-000000000000") {
  throw "Invalid token returned (check credentials/appId and API access)."
}

$tokenBase64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($token))
$headers = @{
  Authorization = "Basic $tokenBase64"
  Accept        = "application/json"
  "Content-Type"= "application/json"
}

# TokenInfo is optional depending on response shape
$tokenInfo = $null
if ($r.Details -and $r.Details.PSObject.Properties.Name -contains "TokenInfo") {
  $tokenInfo = $r.Details.TokenInfo
}

$apiVersion = $null
if ($r.Status -and $r.Status.PSObject.Properties.Name -contains "APIVersion") {
  $apiVersion = $r.Status.APIVersion
}

# Store in session-global context
$global:Tharstern = [ordered]@{
  BaseUrl    = $baseUrl
  Headers    = $headers
  ApiVersion = $apiVersion
  TokenInfo  = $tokenInfo
}

# quick sanity check
$null = Invoke-RestMethod -Method GET -Uri "$baseUrl/api/enums" -Headers $headers -ErrorAction Stop

"Connected to Tharstern"
"BaseUrl:    $($global:Tharstern.BaseUrl)"
if ($global:Tharstern.ApiVersion) { "ApiVersion: $($global:Tharstern.ApiVersion)" }

if ($global:Tharstern.TokenInfo) {
  if ($global:Tharstern.TokenInfo.PSObject.Properties.Name -contains "UserID") {
    "UserId:     $($global:Tharstern.TokenInfo.UserID)"
  }
  if ($global:Tharstern.TokenInfo.PSObject.Properties.Name -contains "ExpiresDateTime") {
    "Expires:    $($global:Tharstern.TokenInfo.ExpiresDateTime)"
  }
}
