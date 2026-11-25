<#
.SYNOPSIS
  Sets the staging environment variables of the Vercel project in one go (docs/17 section 4).

.DESCRIPTION
  Run it YOURSELF, in your own PowerShell window, from the repo folder:

      powershell -ExecutionPolicy Bypass -File .\scripts\vercel-staging-env.ps1

  It asks (hidden input) for a Vercel token, the staging DATABASE_URL, the three
  Authorize.Net SANDBOX values and the sandbox Signature Key (webhooks, M2). It generates the
  app keys and CRON_SECRET itself and reads the database CA certificate from prod-ca-2021.crt. Values go only to api.vercel.com; nothing is saved and no
  secret is printed, except the test-page password, shown once for you to keep.

  Target: the "Production" environment of the STAGING project (its production branch is
  develop, D54). Preview and Development are not touched.

  Safe to run again: keys that already exist (FIELD_ENCRYPTION_KEYS, LOOKUP_HMAC_KEY,
  SESSION_SECRET, STAGING_ACCESS_PASSWORD, CRON_SECRET) are kept, because new ones would make
  the data already stored in the staging database unreadable. For the values you type, Enter
  keeps the current value.

  -DryRun: no token, no network; prints the variable names, types and value lengths only.

  Testing the Framer pages on the real website (M3.4): add the website and Kirill's hidden test
  page paths. The website may then call the staging API, and every staging email opens the
  TEST pages (a live page talks to the live API, so a staging link there would fail):

      powershell -ExecutionPolicy Bypass -File .\scripts\vercel-staging-env.ps1 `
        -Website https://voyageforgood.org `
        -ResetPasswordPath /reset-password-test -AccountPath /account-test -DashboardPath /dashboard-test

  Several websites: -Website https://voyageforgood.org,https://www.voyageforgood.org (the first
  one is used in the emails). Run it again WITHOUT -Website to go back to the test page on the
  staging address only.
#>
param(
  [string]$Team = 'voayge-for-good',
  [string]$Project = 'voyage-for-good-backend',
  [string]$CaFile = 'prod-ca-2021.crt',
  # D87: sign-up notices one per sign-up (each), one summary a day (daily) or none (off).
  # Not given: the current value is kept, so a later run (for example -Payments in April) never
  # switches the daily summary back to one email per sign-up; on a first run it is 'each'.
  [ValidateSet('', 'each', 'daily', 'off')][string]$WaitlistNoticeMode = '',
  # Q20: who gets the alert email, comma-separated (e.g. Elena + the developer). Empty: production
  # sends it to WAITLIST_NOTICE_TO (info@); staging only stores the alerts (admin page).
  [string]$AlertEmailTo = '',
  [switch]$DryRun,
  # Replaces only STAGING_ACCESS_PASSWORD (e.g. after it was shown to someone). The data keys
  # are never replaced by this script.
  [switch]$NewTestPagePassword,
  # M3.4: the website with Kirill's hidden test pages, and their paths (all three, or none).
  [string[]]$Website = @(),
  [string]$ResetPasswordPath = '',
  [string]$AccountPath = '',
  [string]$DashboardPath = ''
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# CRON_SECRET (M2): Vercel Cron sends it to the scheduled jobs by itself; nobody needs to see it.
$KeptKeys = @('FIELD_ENCRYPTION_KEYS', 'LOOKUP_HMAC_KEY', 'SESSION_SECRET', 'STAGING_ACCESS_PASSWORD',
  'CRON_SECRET')
$MustNotSet = @('PORT', 'DATABASE_CA_CERT_FILE', 'DEV_HTTPS_CERT', 'DEV_HTTPS_KEY')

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
function Invoke-Vercel([string]$Method, [string]$Path, $Body = $null, [switch]$NoTeam) {
  $sep = '?'
  if ($Path.Contains('?')) { $sep = '&' }
  $uri = "https://api.vercel.com$Path${sep}slug=$Team"
  if ($NoTeam) { $uri = "https://api.vercel.com$Path" }
  $params = @{
    Method  = $Method
    Uri     = $uri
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
    $detail = ''
    if ($_.ErrorDetails -and $_.ErrorDetails.Message) {
      try {
        $e = ($_.ErrorDetails.Message | ConvertFrom-Json).error
        $detail = "$($e.code): $($e.message)"
      } catch { $detail = '(unreadable error)' }
    }
    throw "Vercel API $Method $($Path.Split('?')[0]) failed (HTTP $status) $detail"
  }
}

# After a 403: what this token can see (team names and your role only), and what to do.
function Show-AccessHelp {
  Write-Host ''
  Write-Host 'Vercel refused access. What this token can see:' -ForegroundColor Yellow
  try { $found = Invoke-Vercel GET '/v2/teams?limit=50' -NoTeam }
  catch { Write-Host "  Could not list teams either: $_"; return }
  $teams = @($found.teams | Where-Object { $_ })
  if ($teams.Count -eq 0) {
    Write-Host '  No team. Create the token again with Scope = "Voyage for Good".' -ForegroundColor Yellow
    return
  }
  $mine = $null
  foreach ($t in $teams) {
    $role = '?'
    if ($t.membership -and $t.membership.role) { $role = $t.membership.role }
    $limited = ''
    if ($t.limited) { $limited = ' (limited access)' }
    Write-Host "  team '$($t.slug)' ($($t.name)): your role $role$limited"
    if ($t.slug -eq $Team) { $mine = $t; $mine | Add-Member -NotePropertyName role -NotePropertyValue $role -Force }
  }
  Write-Host ''
  if (-not $mine) {
    Write-Host "  Team '$Team' is not in this list: create the token with Scope = Voyage for Good," -ForegroundColor Yellow
    Write-Host '  or, if the team slug is different, run again with -Team <slug from the list>.' -ForegroundColor Yellow
  } elseif (@('OWNER', 'MEMBER') -notcontains "$($mine.role)".ToUpper()) {
    Write-Host "  Your role is $($mine.role). Vercel lets only Owner and Member change Production variables" -ForegroundColor Yellow
    Write-Host '  (the dashboard refuses it too). Ask Elena (Owner): Team Settings > Members > your account >' -ForegroundColor Yellow
    Write-Host '  role "Member". Then run this script again with a new token.' -ForegroundColor Yellow
  } elseif ($mine.limited) {
    Write-Host '  The token has limited access to the team: log in to Vercel again and create a new token.' -ForegroundColor Yellow
  } else {
    Write-Host '  Team and role look right: create a new token with Scope = Voyage for Good and no project limit.' -ForegroundColor Yellow
  }
}

# Names (never values) of the variables set for Production.
function Get-ProductionKeys {
  $list = Invoke-Vercel GET "/v10/projects/$Project/env"
  if (-not ($list.PSObject.Properties.Name -contains 'envs')) { throw 'Unexpected answer from Vercel (no envs list).' }
  if ($list.PSObject.Properties.Name -contains 'hiddenProductionEnvCount' -and $list.hiddenProductionEnvCount -gt 0) {
    throw 'Some Production variables are hidden from this token. Use a token of a team Owner.'
  }
  $keys = @{}
  foreach ($e in @($list.envs)) {
    if (@($e.target) -contains 'production') { $keys[$e.key] = @($e.target) -join '+' }
  }
  return $keys
}

Write-Host ''
Write-Host "Vercel project '$Project' (team '$Team') = our STAGING server (APP_ENV=staging, sandbox payments)."
Write-Host "Vercel calls this project's live deployment 'Production' (its develop branch). The real"
Write-Host 'production server will be a separate Vercel project later (main branch, own database and keys).'
if (-not (Test-Path $CaFile)) { throw "Run this from the repo folder ($CaFile not found)." }
$ca = (Get-Content -Raw -Path $CaFile).Trim()
if (-not $ca.StartsWith('-----BEGIN CERTIFICATE-----')) { throw "$CaFile is not a PEM certificate." }

$existing = @{}
if ($DryRun) {
  $script:Token = 'dry-run'
  $domain = "$Project.vercel.app"
} else {
  Write-Host 'Token: Vercel > Account Settings > Tokens > Create (scope: Voyage for Good, expiration: 1 day).'
  $script:Token = Read-Secret 'Vercel token (hidden)'
  if (-not $script:Token) { throw 'No token given.' }
  try { $existing = Get-ProductionKeys }
  catch {
    Write-Host "$_" -ForegroundColor Red
    if ("$_" -match 'HTTP 40[13]') { Show-AccessHelp }
    exit 1
  }

  $found = Invoke-Vercel GET "/v9/projects/$Project/domains?production=true&redirects=false"
  $candidates = @($found.domains | Where-Object { $_.name -like '*.vercel.app' -and -not $_.gitBranch } |
      Sort-Object { $_.name.Length })
  $domain = $null
  if ($candidates.Count -gt 0) { $domain = $candidates[0].name }
  $answer = Read-Host "Staging address https://$domain  (Enter = right; otherwise type the domain from Settings > Domains)"
  if ($answer) { $domain = ($answer.Trim() -replace '^https?://', '') -replace '/+$', '' }
  if (-not $domain) { throw 'No staging address.' }
}
$origin = "https://$domain"

# M3.4: the website (Kirill's hidden test pages) and where the emails link to.
$websiteOrigins = @()
foreach ($w in $Website) {
  foreach ($part in ($w -split ',')) {
    $o = $part.Trim().TrimEnd('/')
    if (-not $o) { continue }
    if ($o -notmatch '^https://[A-Za-z0-9.-]+$') { throw "-Website: '$o' must be an https address like https://voyageforgood.org (no path)." }
    $websiteOrigins += $o.ToLower()
  }
}
$pagePaths = [ordered]@{ RESET_PASSWORD_PATH = $ResetPasswordPath; ACCOUNT_PATH = $AccountPath; DASHBOARD_PATH = $DashboardPath }
if ($websiteOrigins.Count -gt 0) {
  foreach ($k in @($pagePaths.Keys)) {
    $p = "$($pagePaths[$k])".Trim()
    if (-not $p) { throw 'Testing on the website needs all three test page paths: -ResetPasswordPath, -AccountPath, -DashboardPath (Kirill''s hidden copies).' }
    if ($p -notmatch '^/(?!/)[\w\-/]{0,99}$') { throw "$k '$p' must be a page path like /reset-password-test." }
    $pagePaths[$k] = $p
  }
  $siteUrl = $websiteOrigins[0]
} else {
  if ($ResetPasswordPath -or $AccountPath -or $DashboardPath) { throw 'The test page paths go with -Website (the website where the test pages are).' }
  # The test page on the staging address (its own /reset-password stand-in page).
  $pagePaths = [ordered]@{ RESET_PASSWORD_PATH = '/reset-password'; ACCOUNT_PATH = '/account'; DASHBOARD_PATH = '/dashboard' }
  $siteUrl = $origin
}
$allowedOrigins = (@($origin) + $websiteOrigins | Select-Object -Unique) -join ','

$vars = New-Object System.Collections.ArrayList
function Add-Var([string]$Key, [string]$Value, [string]$Type) {
  [void]$vars.Add([ordered]@{ key = $Key; value = $Value; type = $Type; target = @('production') })
}

# Asks for one of your values (hidden). Returns $null for "keep the current value".
function Ask([string]$Key, [string]$Prompt, [scriptblock]$Check) {
  if ($DryRun) { return "dry-run-value-for-$Key" }
  $keep = $existing.ContainsKey($Key)
  while ($true) {
    $hint = ''
    if ($keep) { $hint = ' (Enter = keep the current value)' }
    $value = Read-Secret "$Prompt$hint"
    # Forgive what copying from a dashboard adds: spaces, quotes, a "NAME=" prefix (.env style).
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

# Not secret.
Add-Var 'ENABLE_EXPERIMENTAL_COREPACK' '1' 'encrypted'
Add-Var 'APP_ENV' 'staging' 'encrypted'
Add-Var 'ANET_ENV' 'sandbox' 'encrypted'
Add-Var 'ENROLLMENT_FORCE_OPEN' 'true' 'encrypted'
Add-Var 'ALLOWED_ORIGINS' $allowedOrigins 'encrypted'
Add-Var 'SITE_URL' $siteUrl 'encrypted'
# The website pages the emails link to (M3.3): the test pages while testing on the website.
foreach ($k in @($pagePaths.Keys)) { Add-Var $k $pagePaths[$k] 'encrypted' }
# This environment's webhook address (D64): the nightly check expects exactly this endpoint,
# registered and active at Authorize.Net (runbook section 2).
Add-Var 'ANET_WEBHOOK_URL' "$origin/v1/webhooks/authorize-net" 'encrypted'
Add-Var 'DATABASE_CA_CERT' $ca 'encrypted'

# Yours (hidden input).
# D73: the SESSION pooler (port 5432). The transaction pooler (6543) hangs with our driver.
$db = Ask 'DATABASE_URL' 'DATABASE_URL: the Supabase SESSION pooler URL (Connect > Session pooler), port 5432, with your password (hidden)' {
  param($v)
  if ($v -notmatch '^postgres(ql)?://') { 'It must start with postgresql://.' }
  elseif ($v -match ':6543/') { 'Port 6543 is the transaction pooler, which hangs with our driver (D73). In Supabase > Connect, copy the Session pooler address (port 5432).' }
  elseif ($v -notmatch ':5432/') { 'Use the session pooler address (port 5432).' }
  elseif ($v -match 'sslmode') { 'Remove the ?sslmode=... part.' }
}
if ($null -ne $db) { Add-Var 'DATABASE_URL' $db 'sensitive' }
$noSpace = { param($v) if (-not $v) { 'Empty.' } elseif ($v -match '\s') { 'No spaces allowed.' } }
$login = Ask 'ANET_API_LOGIN_ID' 'Authorize.Net SANDBOX API Login ID (hidden)' $noSpace
if ($null -ne $login) { Add-Var 'ANET_API_LOGIN_ID' $login 'sensitive' }
$txKey = Ask 'ANET_TRANSACTION_KEY' 'Authorize.Net SANDBOX Transaction Key (hidden)' $noSpace
if ($null -ne $txKey) { Add-Var 'ANET_TRANSACTION_KEY' $txKey 'sensitive' }
$clientKey = Ask 'ANET_PUBLIC_CLIENT_KEY' 'Authorize.Net SANDBOX Public Client Key (hidden)' $noSpace
if ($null -ne $clientKey) { Add-Var 'ANET_PUBLIC_CLIENT_KEY' $clientKey 'encrypted' }
# Webhooks (M2): Merchant Interface > Account > (Account and) API Settings > API Credentials &
# Keys > New Signature Key. Not the Transaction Key.
$signatureKey = Ask 'ANET_SIGNATURE_KEY' 'Authorize.Net SANDBOX Signature Key, 128 characters (hidden)' {
  param($v)
  if ($v -notmatch '^[0-9A-Fa-f]{128}$') { 'It must be the 128-character Signature Key (0-9, A-F).' }
}
if ($null -ne $signatureKey) { Add-Var 'ANET_SIGNATURE_KEY' $signatureKey 'sensitive' }

# Emails (M3.2): the Postmark STAGING server is a Sandbox server: it delivers nothing, every
# email shows in its Activity tab. Postmark > Servers > Voyage for Good-Staging > API Tokens.
# Optional: Enter keeps the current token, or skips (emails then stay in the test mailbox only).
Add-Var 'POSTMARK_FROM' 'Voyage for Good <support@voyageforgood.org>' 'encrypted'
# The email per waitlist sign-up (Elena, 2026-10-26, D69). On staging it lands in the test
# mailbox and Postmark's Sandbox Activity; nothing is delivered.
Add-Var 'WAITLIST_NOTICE_TO' 'info@voyageforgood.org' 'encrypted'
if ($WaitlistNoticeMode) { Add-Var 'WAITLIST_NOTICE_MODE' $WaitlistNoticeMode.ToLowerInvariant() 'encrypted' }
elseif (-not $existing.ContainsKey('WAITLIST_NOTICE_MODE')) { Add-Var 'WAITLIST_NOTICE_MODE' 'each' 'encrypted' }
else { Write-Host '  WAITLIST_NOTICE_MODE is already set: kept.' }
if ($AlertEmailTo.Trim()) { Add-Var 'ALERT_EMAIL_TO' $AlertEmailTo.Trim() 'encrypted' }
# The admin page (M4.2) answers only on the staging API address, not on the vercel.app URLs (M4.4).
Add-Var 'ADMIN_HOST' 'api-staging.voyageforgood.org' 'encrypted'
$postmarkToken = $null
if ($DryRun) { $postmarkToken = 'dry-run-value-for-POSTMARK_SERVER_TOKEN' }
else {
  $hint = '(Enter = skip)'
  if ($existing.ContainsKey('POSTMARK_SERVER_TOKEN')) { $hint = '(Enter = keep the current token)' }
  while ($true) {
    $postmarkToken = Read-Secret "Postmark STAGING (Sandbox) server token, hidden $hint"
    if (-not $postmarkToken -or $postmarkToken -notmatch '\s') { break }
    Write-Host '  No spaces allowed. Try again.' -ForegroundColor Yellow
  }
}
if ($postmarkToken) { Add-Var 'POSTMARK_SERVER_TOKEN' $postmarkToken 'sensitive' }

# Generated here; existing ones are kept.
$generated = @{}
foreach ($k in $KeptKeys) {
  $replace = $NewTestPagePassword -and $k -eq 'STAGING_ACCESS_PASSWORD'
  if ($existing.ContainsKey($k) -and -not $replace) {
    Write-Host "  $k is already set: kept."
    continue
  }
  $value = New-Key
  if ($k -eq 'FIELD_ENCRYPTION_KEYS') { $value = "1:$value" }
  $generated[$k] = $value
  Add-Var $k $value 'sensitive'
}

if ($DryRun) {
  Write-Host ''
  foreach ($v in $vars) { Write-Host ('  {0,-30} {1,-10} {2} characters' -f $v.key, $v.type, $v.value.Length) }
  Write-Host "Dry run: nothing sent. Address used: $origin"
  Write-Host "Allowed websites: $allowedOrigins  Emails open: $siteUrl$($pagePaths['RESET_PASSWORD_PATH']) (and the account/dashboard paths)"
  return
}

Write-Host ''
Write-Host "Sending $($vars.Count) variables..."
$result = Invoke-Vercel POST "/v10/projects/$Project/env?upsert=true" $vars.ToArray()
foreach ($f in @($result.failed)) {
  if ($f -and $f.error) {
    Write-Host "  FAILED $($f.error.envVarKey)$($f.error.key): $($f.error.code) $($f.error.message)" -ForegroundColor Red
  }
}

# Check by name what Vercel now has for Production.
$after = Get-ProductionKeys
$wanted = @('ENABLE_EXPERIMENTAL_COREPACK', 'APP_ENV', 'ANET_ENV', 'ENROLLMENT_FORCE_OPEN', 'ALLOWED_ORIGINS',
  'SITE_URL', 'ANET_WEBHOOK_URL', 'DATABASE_CA_CERT', 'DATABASE_URL', 'ANET_API_LOGIN_ID', 'ANET_TRANSACTION_KEY',
  'ANET_PUBLIC_CLIENT_KEY', 'ANET_SIGNATURE_KEY', 'POSTMARK_FROM', 'RESET_PASSWORD_PATH', 'ACCOUNT_PATH',
  'DASHBOARD_PATH') + $KeptKeys
$missing = 0
Write-Host ''
foreach ($k in $wanted) {
  if ($after.ContainsKey($k)) { Write-Host "  ok       $k ($($after[$k]))" -ForegroundColor Green }
  else { Write-Host "  MISSING  $k" -ForegroundColor Red; $missing++ }
}
foreach ($k in $MustNotSet) {
  if ($after.ContainsKey($k)) { Write-Host "  REMOVE   $k (must not be set on staging; delete it in Settings > Environment Variables)" -ForegroundColor Yellow }
}
if ($after.ContainsKey('BILLING_RUN_ENABLED')) {
  Write-Host '  NOTE     BILLING_RUN_ENABLED is set: renewal charges are ON (only for the renewal tests).' -ForegroundColor Yellow
}

if ($generated.ContainsKey('STAGING_ACCESS_PASSWORD')) {
  Write-Host ''
  Write-Host 'Test-page login: user name "staging". Save this password in your password manager NOW; it is not shown again:' -ForegroundColor Cyan
  Write-Host "  $($generated['STAGING_ACCESS_PASSWORD'])"
}

$script:Token = $null
$db = $null; $login = $null; $txKey = $null; $clientKey = $null; $signatureKey = $null; $postmarkToken = $null
$generated = $null; $vars = $null

Write-Host ''
if ($missing -gt 0) {
  Write-Host "$missing variable(s) missing: see the lines above, fix them, then run the script again." -ForegroundColor Red
  exit 1
}
Write-Host 'All set. Next:' -ForegroundColor Green
Write-Host '  1. Variables apply to NEW deployments: merge the waiting pull request, or Vercel > Deployments > latest > ... > Redeploy.'
Write-Host '  2. Delete the token: Account Settings > Tokens.'
Write-Host "  3. Send the address to the developer: $origin"
if ($websiteOrigins.Count -gt 0) {
  Write-Host "  Website testing is ON: $($websiteOrigins -join ', ') may call staging; emails open $siteUrl$($pagePaths['RESET_PASSWORD_PATH'])."
}
