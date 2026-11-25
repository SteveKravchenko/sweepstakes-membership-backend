<#
.SYNOPSIS
  Sets the LIVE server's environment variables on its own Vercel project (M4.0a, docs/20).

.DESCRIPTION
  Run it YOURSELF, in your own PowerShell window, from the repo folder:

      powershell -ExecutionPolicy Bypass -File .\scripts\vercel-production-env.ps1

  First run (before February 1, 2027): the live server with PAYMENTS OFF (D68). It runs the
  waitlist, the emails and the admin page; checkout and card changes are refused until the
  merchant account is ready. It asks (hidden input) for a Vercel token, the LIVE database URL
  and the Postmark LIVE server token. It generates the app keys and CRON_SECRET.

  Later (the merchant account is ready, April 2027):

      powershell -ExecutionPolicy Bypass -File .\scripts\vercel-production-env.ps1 -Payments

  asks for the LIVE Authorize.Net values and turns payments on. Renewal charges stay OFF until
  you add BILLING_RUN_ENABLED=true yourself on launch day (go-live checklist).

  The DATA KEYS (FIELD_ENCRYPTION_KEYS and LOOKUP_HMAC_KEY) are shown ONCE on the first run. Save
  them in the password manager before you close the window: Vercel can't show them again, and
  without them the members' stored details can't be read. Existing keys are never replaced.

  Values go only to api.vercel.com; nothing is saved on this computer.
  -DryRun: no token, no network; prints the variable names, types and value lengths only.
#>
param(
  [string]$Team = 'voayge-for-good',
  # The LIVE project (production branch: main). Never the staging project.
  [string]$Project = 'voyage-for-good-live',
  [string]$CaFile = 'prod-ca-2021.crt',
  [string]$ApiHost = 'api.voyageforgood.org',
  # D87: sign-up notices one per sign-up (each), one summary a day (daily) or none (off).
  # Not given: the current value is kept, so a later run (for example -Payments in April) never
  # switches the daily summary back to one email per sign-up; on a first run it is 'each'.
  [ValidateSet('', 'each', 'daily', 'off')][string]$WaitlistNoticeMode = '',
  # Q20: who gets the alert email, comma-separated (e.g. Elena + the developer). Empty: production
  # sends it to WAITLIST_NOTICE_TO (info@); staging only stores the alerts (admin page).
  [string]$AlertEmailTo = '',
  [switch]$Payments,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$StagingProject = 'voyage-for-good-backend'
if ($Project -eq $StagingProject) { throw "'$Project' is the STAGING project. The live server has its own project." }

$DataKeys = @('FIELD_ENCRYPTION_KEYS', 'LOOKUP_HMAC_KEY')
$KeptKeys = $DataKeys + @('SESSION_SECRET', 'CRON_SECRET')
$MustNotSet = @('STAGING_ACCESS_PASSWORD', 'PORT', 'DATABASE_CA_CERT_FILE', 'DEV_HTTPS_CERT', 'DEV_HTTPS_KEY',
  'RESET_PASSWORD_PATH', 'ACCOUNT_PATH', 'DASHBOARD_PATH')

function Read-Secret([string]$Prompt) {
  $secure = Read-Host -Prompt $Prompt -AsSecureString
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr).Trim() }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}

function New-Key {
  $bytes = New-Object byte[] 32
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  return [Convert]::ToBase64String($bytes)
}

$script:Token = $null
function Invoke-Vercel([string]$Method, [string]$Path, $Body = $null) {
  $sep = '?'
  if ($Path.Contains('?')) { $sep = '&' }
  $params = @{
    Method  = $Method
    Uri     = "https://api.vercel.com$Path${sep}slug=$Team"
    Headers = @{ Authorization = "Bearer $($script:Token)" }
  }
  if ($null -ne $Body) {
    $json = ConvertTo-Json -InputObject $Body -Depth 6 -Compress
    $params.Body = [Text.Encoding]::UTF8.GetBytes($json)
    $params.ContentType = 'application/json; charset=utf-8'
  }
  try { return Invoke-RestMethod @params }
  catch {
    $status = ''
    if ($_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode }
    throw "Vercel API $Method $($Path.Split('?')[0]) failed (HTTP $status). Check the token scope (Voyage for Good) and your role (Owner or Member)."
  }
}

function Get-ProductionKeys {
  $list = Invoke-Vercel GET "/v10/projects/$Project/env"
  if ($list.PSObject.Properties.Name -contains 'hiddenProductionEnvCount' -and $list.hiddenProductionEnvCount -gt 0) {
    throw 'Some Production variables are hidden from this token. Use a token of a team Owner.'
  }
  $keys = @{}
  foreach ($e in @($list.envs)) {
    if (@($e.target) -contains 'production') { $keys[$e.key] = $true }
  }
  return $keys
}

Write-Host ''
Write-Host "Vercel project '$Project' (team '$Team') = the LIVE server (APP_ENV=production)." -ForegroundColor Cyan
if ($Payments) { Write-Host 'Mode: turning PAYMENTS ON with the LIVE Authorize.Net account.' -ForegroundColor Yellow }
else { Write-Host 'Mode: payments OFF (waitlist, emails, admin page only).' }
if (-not (Test-Path $CaFile)) { throw "Run this from the repo folder ($CaFile not found)." }
$ca = (Get-Content -Raw -Path $CaFile).Trim()
if (-not $ca.StartsWith('-----BEGIN CERTIFICATE-----')) { throw "$CaFile is not a PEM certificate." }

$existing = @{}
if ($DryRun) { $script:Token = 'dry-run' }
else {
  Write-Host 'Token: Vercel > Account Settings > Tokens > Create (scope: Voyage for Good, expiration: 1 day).'
  $script:Token = Read-Secret 'Vercel token (hidden)'
  if (-not $script:Token) { throw 'No token given.' }
  $existing = Get-ProductionKeys
  $answer = Read-Host "Type the project name '$Project' to confirm this is the LIVE project"
  if ($answer.Trim() -ne $Project) { throw 'Not confirmed: nothing sent.' }
}

$vars = New-Object System.Collections.ArrayList
function Add-Var([string]$Key, [string]$Value, [string]$Type) {
  [void]$vars.Add([ordered]@{ key = $Key; value = $Value; type = $Type; target = @('production') })
}
function Ask([string]$Key, [string]$Prompt, [scriptblock]$Check) {
  if ($DryRun) { return "dry-run-value-for-$Key" }
  $keep = $existing.ContainsKey($Key)
  while ($true) {
    $hint = ''
    if ($keep) { $hint = ' (Enter = keep the current value)' }
    $value = Read-Secret "$Prompt$hint"
    if ($value) {
      $value = $value.Trim()
      if ($value.StartsWith("$Key=")) { $value = $value.Substring($Key.Length + 1).Trim() }
      $value = $value.Trim('"').Trim("'").Trim()
    }
    if (-not $value -and $keep) { return $null }
    $problem = & $Check $value
    if (-not $problem) { return $value }
    Write-Host "  $problem Try again." -ForegroundColor Yellow
  }
}
$noSpace = { param($v) if (-not $v) { 'Empty.' } elseif ($v -match '\s') { 'No spaces allowed.' } }

# Not secret.
Add-Var 'ENABLE_EXPERIMENTAL_COREPACK' '1' 'encrypted'
Add-Var 'APP_ENV' 'production' 'encrypted'
Add-Var 'ANET_ENV' 'production' 'encrypted'
Add-Var 'ENROLLMENT_FORCE_OPEN' 'false' 'encrypted'
Add-Var 'ALLOWED_ORIGINS' 'https://voyageforgood.org,https://www.voyageforgood.org' 'encrypted'
Add-Var 'SITE_URL' 'https://voyageforgood.org' 'encrypted'
Add-Var 'DATABASE_CA_CERT' $ca 'encrypted'
Add-Var 'POSTMARK_FROM' 'Voyage for Good <support@voyageforgood.org>' 'encrypted'
Add-Var 'WAITLIST_NOTICE_TO' 'info@voyageforgood.org' 'encrypted'
if ($WaitlistNoticeMode) { Add-Var 'WAITLIST_NOTICE_MODE' $WaitlistNoticeMode.ToLowerInvariant() 'encrypted' }
elseif (-not $existing.ContainsKey('WAITLIST_NOTICE_MODE')) { Add-Var 'WAITLIST_NOTICE_MODE' 'each' 'encrypted' }
else { Write-Host '  WAITLIST_NOTICE_MODE is already set: kept.' }
if ($AlertEmailTo.Trim()) { Add-Var 'ALERT_EMAIL_TO' $AlertEmailTo.Trim() 'encrypted' }
# The admin page answers only on the API's own address, not on old deployment URLs (M4.4).
Add-Var 'ADMIN_HOST' $ApiHost 'encrypted'
if ($Payments) { Add-Var 'PAYMENTS_ENABLED' 'true' 'encrypted' } else { Add-Var 'PAYMENTS_ENABLED' 'false' 'encrypted' }

# Yours (hidden input). D73: the SESSION pooler (port 5432) of the LIVE Supabase project.
$db = Ask 'DATABASE_URL' 'DATABASE_URL: the LIVE Supabase SESSION pooler URL (Connect > Session pooler), port 5432 (hidden)' {
  param($v)
  if ($v -notmatch '^postgres(ql)?://') { 'It must start with postgresql://.' }
  elseif ($v -match ':6543/') { 'Port 6543 is the transaction pooler, which hangs with our driver (D73). Use the Session pooler (5432).' }
  elseif ($v -notmatch ':5432/') { 'Use the session pooler address (port 5432).' }
  elseif ($v -match 'sslmode') { 'Remove the ?sslmode=... part.' }
}
if ($null -ne $db) { Add-Var 'DATABASE_URL' $db 'sensitive' }
$postmark = Ask 'POSTMARK_SERVER_TOKEN' 'Postmark LIVE server token (Servers > Voyage for Good-Live > API Tokens; hidden)' $noSpace
if ($null -ne $postmark) { Add-Var 'POSTMARK_SERVER_TOKEN' $postmark 'sensitive' }

if ($Payments) {
  Write-Host 'Authorize.Net LIVE account: Account > Settings > API Credentials & Keys.' -ForegroundColor Yellow
  $login = Ask 'ANET_API_LOGIN_ID' 'Authorize.Net LIVE API Login ID (hidden)' $noSpace
  if ($null -ne $login) { Add-Var 'ANET_API_LOGIN_ID' $login 'sensitive' }
  $txKey = Ask 'ANET_TRANSACTION_KEY' 'Authorize.Net LIVE Transaction Key (hidden)' $noSpace
  if ($null -ne $txKey) { Add-Var 'ANET_TRANSACTION_KEY' $txKey 'sensitive' }
  $clientKey = Ask 'ANET_PUBLIC_CLIENT_KEY' 'Authorize.Net LIVE Public Client Key (hidden)' $noSpace
  if ($null -ne $clientKey) { Add-Var 'ANET_PUBLIC_CLIENT_KEY' $clientKey 'encrypted' }
  $signatureKey = Ask 'ANET_SIGNATURE_KEY' 'Authorize.Net LIVE Signature Key, 128 characters (hidden)' {
    param($v)
    if ($v -notmatch '^[0-9A-Fa-f]{128}$') { 'It must be the 128-character Signature Key (0-9, A-F).' }
  }
  if ($null -ne $signatureKey) { Add-Var 'ANET_SIGNATURE_KEY' $signatureKey 'sensitive' }
  Add-Var 'ANET_WEBHOOK_URL' "https://$ApiHost/v1/webhooks/authorize-net" 'encrypted'
}

# Generated here; existing ones are kept (new data keys would make stored data unreadable).
$generated = [ordered]@{}
foreach ($k in $KeptKeys) {
  if ($existing.ContainsKey($k)) { Write-Host "  $k is already set: kept."; continue }
  $value = New-Key
  if ($k -eq 'FIELD_ENCRYPTION_KEYS') { $value = "1:$value" }
  $generated[$k] = $value
  Add-Var $k $value 'sensitive'
}

if ($DryRun) {
  Write-Host ''
  foreach ($v in $vars) { Write-Host ('  {0,-30} {1,-10} {2} characters' -f $v.key, $v.type, $v.value.Length) }
  Write-Host 'Dry run: nothing sent.'
  return
}

Write-Host ''
Write-Host "Sending $($vars.Count) variables..."
$result = Invoke-Vercel POST "/v10/projects/$Project/env?upsert=true" $vars.ToArray()
foreach ($f in @($result.failed)) {
  if ($f -and $f.error) { Write-Host "  FAILED $($f.error.key): $($f.error.code) $($f.error.message)" -ForegroundColor Red }
}

$after = Get-ProductionKeys
$wanted = @('APP_ENV', 'ANET_ENV', 'ENROLLMENT_FORCE_OPEN', 'ALLOWED_ORIGINS', 'SITE_URL', 'DATABASE_CA_CERT', 'ADMIN_HOST',
  'DATABASE_URL', 'POSTMARK_SERVER_TOKEN', 'POSTMARK_FROM', 'WAITLIST_NOTICE_TO', 'WAITLIST_NOTICE_MODE', 'PAYMENTS_ENABLED') + $KeptKeys
if ($Payments) { $wanted += @('ANET_API_LOGIN_ID', 'ANET_TRANSACTION_KEY', 'ANET_PUBLIC_CLIENT_KEY', 'ANET_SIGNATURE_KEY', 'ANET_WEBHOOK_URL') }
$missing = 0
Write-Host ''
foreach ($k in $wanted) {
  if ($after.ContainsKey($k)) { Write-Host "  ok       $k" -ForegroundColor Green }
  else { Write-Host "  MISSING  $k" -ForegroundColor Red; $missing++ }
}
foreach ($k in $MustNotSet) {
  if ($after.ContainsKey($k)) { Write-Host "  REMOVE   $k (must not be set on the live server)" -ForegroundColor Yellow }
}
if ($after.ContainsKey('BILLING_RUN_ENABLED')) {
  Write-Host '  NOTE     BILLING_RUN_ENABLED is set: renewal charges are ON.' -ForegroundColor Yellow
}

$shownKeys = @($DataKeys | Where-Object { $generated.Contains($_) })
if ($shownKeys.Count -gt 0) {
  Write-Host ''
  Write-Host 'SAVE THESE DATA KEYS IN THE PASSWORD MANAGER NOW (entry: "Voyage for Good live data keys").' -ForegroundColor Cyan
  Write-Host 'They are not shown again, Vercel cannot show them, and without them the stored members'' details' -ForegroundColor Cyan
  Write-Host 'cannot be read. Never send them by email or chat.' -ForegroundColor Cyan
  foreach ($k in $shownKeys) { Write-Host "  $k = $($generated[$k])" }
  $null = Read-Host 'Press Enter once both are saved'
}

$script:Token = $null
$db = $null; $postmark = $null; $login = $null; $txKey = $null; $clientKey = $null; $signatureKey = $null
$generated = $null; $vars = $null

Write-Host ''
if ($missing -gt 0) {
  Write-Host "$missing variable(s) missing: see above, fix them, then run the script again." -ForegroundColor Red
  exit 1
}
Write-Host 'All set. Next:' -ForegroundColor Green
Write-Host '  1. Variables apply to NEW deployments: Vercel > Deployments > latest > ... > Redeploy.'
Write-Host '  2. Delete the token: Account Settings > Tokens.'
Write-Host "  3. Tell the developer it is done (no values): they check https://$ApiHost/health read-only."
